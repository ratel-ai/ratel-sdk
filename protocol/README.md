# protocol/

`protocol/` defines the Ratel **catalog-source wire contract** design: the compatibility
surface a *catalog source* implements and an SDK *loader* consumes. A source serves a
published catalog; a loader pulls it and runs retrieval locally
([ADR-0003](../docs/adr/0003-catalog-source-interface.md)). It is a product surface, not a
code module, so it lives at the repo top level beside `src/` (per
[ADR-0002](../docs/adr/0002-product-split-engine-local-cloud.md)).

This directory is a language-agnostic specification, not an implementation. Its shapes, JSON
Schemas, and executable conformance vectors define how catalog sources and loaders interoperate;
loader and source implementations live outside `protocol/`.

## Layout

- `v1/` — the current contract: auth, catalog pull-sync, seven-field skill wire/ETag projection,
  error model, and intent-graph producer shape. It remains available unchanged.
- `v2/` — experimental preview: v1 plus optional `searchableDescription` and its
  eight-field ETag projection with a canonical `null` unset representation. It includes its
  own schemas and executable conformance vectors.

Both versions publish the `IntentGraph` usage-ranking shape — a producer contract shared by
the local learner and Ratel Cloud, not a synced endpoint
([ADR-0014](../docs/adr/0014-adaptive-usage-ranking.md)).

## Sandbox contract

`sandbox/v1/` is a separate contract: how Ratel runs the Docker image of an agent. The
container answers `GET /ratel/health` and `POST /ratel/run` on `$PORT` (HTTP mode), or reads
the request on stdin and writes the response on stdout (command mode). It has JSON schemas for
the run request, the run response, the error and `ratel.yaml`, and its own conformance vectors
and verifier. See [`sandbox/v1/README.md`](sandbox/v1/README.md).

`evals/v1/` is the evals contract: start an experiment of the cases on an image version, read it,
pin a baseline and compare. See [`evals/v1/README.md`](evals/v1/README.md).

## Agent-config contract

`agent-config/v1/` (experimental preview) is how an agent reads the prompts and models that its
project publishes: `GET /v1/agent-config` under a strong ETag, and the `{{name}}` variable rule
that the platform and the SDKs share through one vectors file. See
[`agent-config/v1/README.md`](agent-config/v1/README.md).

## Versioning

Each **major** version is a subfolder. Preview versions may change before graduation. Within a
stable version, additive changes — new optional fields, new endpoints,
new enum members — land **within** that major; a conforming client MUST ignore fields
it does not recognise. A change that alters an existing shape's meaning (including the ETag
content projection) is **breaking** and requires a new major. The frozen pieces of each major
are listed in that major's README.

The contract versions independently of any implementation, so a bump is a compatibility event
for every source and loader, not a release of a single package.
