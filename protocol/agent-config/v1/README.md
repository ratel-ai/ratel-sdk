# Ratel agent-config contract: agent-config/v1

> **Experimental preview.** agent-config/v1 may change before it is stable.

How an agent reads the **prompts** and **models** that its project keeps in the Catalog of the
Ratel Platform. People edit and publish them in the console; the SDK fetches the published ones
at start, reads them locally on each request, and checks for a change on a timer. The platform
design is ADR-0019 in [ratel-ai/ratel](https://github.com/ratel-ai/ratel).

## Files

- [`schema/agent-config-response.schema.json`](schema/agent-config-response.schema.json): the
  200 body.
- [`schema/error.schema.json`](schema/error.schema.json): the body of each refusal.
- [`conformance/agent-config-vectors.json`](conformance/agent-config-vectors.json): the variable
  rule and the bodies an SDK parses. The platform's tests read the same file: change it in both
  repositories at once.
- [`conformance/verify.mjs`](conformance/verify.mjs): the reference implementation of the
  variable rule and the vector runner (`node conformance/verify.mjs`, Node built-ins only).

## `GET /v1/agent-config`

On the platform API root, beside `/v1/runtime-catalog/overrides` (`RATEL_BASE_URL` already ends
with `/api/v1`, so the SDK requests `${baseUrl}/agent-config`).

- `Authorization: Bearer <project API key>`, with the scope `catalog:read`.
- `If-None-Match: <etag>` *(optional)*: the ETag of the cached copy.

**Responses**

- `200`: the body below, a strong `ETag: "<configVersion>"` and `Cache-Control: no-cache`.
- `304`: the `If-None-Match` matches the current ETag. No body.
- `401`, `403`, `503`: `{ "error": { "code", "message" } }`.
- `404`: the feature is off for the project. A client treats it as "nothing published": it
  serves its fallbacks and keeps checking. It never throws from a background check.

**200 body**

```json
{ "configVersion": "<64 hex>",
  "prompts": [{ "id": "support-agent", "name": "support-agent", "description": "",
                "text": "You are the support agent for {{company}}.", "variables": ["company"],
                "version": 3 }],
  "models":  [{ "id": "support-agent", "name": "support-agent", "description": "",
                "provider": "anthropic", "model": "claude-opus-5-5",
                "settings": { "temperature": 0.2, "maxOutputTokens": 2048 }, "version": 2 }] }
```

- Only published items are served. `id` equals `name` (kebab-case, unique for each kind).
- `version` is the counter of the item: each edit, publish and archive moves it.
- `configVersion` changes when the set of published items or one of their versions changes. A
  client does not compute it; it sends it back as `If-None-Match`.
- `settings` values are a number, a string or a boolean. A model item never holds a credential:
  the agent builds its model client with its own key from `provider` and `model`.

## Variables

A variable is `{{name}}`, with optional white space inside the braces, and a name is a letter or
`_`, then letters, digits or `_`: `\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}`. `\s` is the
white space of a JavaScript regular expression.

- `variables` lists each variable of `text` one time, in the order it first appears.
- To render, each variable that has a value is replaced by the value **as it is**: the value is
  never read as a template again, and `$&` stays literal. A variable without a value stays as
  written and is listed in `missing` (each one time, in first-appearance order). Values with no
  variable are ignored.

The SDKs render a published prompt and the caller's fallback by this rule. The vectors pin it.

## Compatibility

A client ignores fields that it does not know: new fields are additive in v1. A client keeps its
last good copy when a check fails or returns a body it cannot read. A change to the meaning of a
field needs a new major version.
