# Sandbox eve agent

An [eve](https://www.npmjs.com/package/eve) agent as a Ratel sandbox, with no hand-written HTTP code:

- `agent/channels/eve.ts` lets the adapter in with one line: `auth: [ratelSandbox(), localDev()]`.
- The `Dockerfile` (written by `ratel init`) builds eve and runs `ratel-eve` from
  [`@ratel-ai/eve`](../../src/adapters/ts-eve/README.md). It starts `eve start` and answers Ratel
  runs on `$PORT`.
- `ratel.fakes.json` holds the answer of `refund_order` when a run simulates it.

The model is scripted (`mockModel`), so the example runs with no provider key. It looks up order
A100, refunds it, then answers with what the tools returned.

```bash
pnpm --filter @ratel-ai/example-sandbox-eve-agent test   # eve build, then one run in each mode
```

| Mode of `refund_order` | What answers                     | The real refund runs |
| ---------------------- | -------------------------------- | -------------------- |
| `simulated`            | `ratel.fakes.json`               | no                   |
| `simulated`, no fake   | an error with the code `no_fake` | no                   |
| `recorded`             | the fixtures of the run          | no                   |
| `live`                 | the tool                         | yes                  |

The Dockerfile installs from npm. Inside this workspace the packages are `workspace:*`, so build
the image from a copy that installs the published packages.
