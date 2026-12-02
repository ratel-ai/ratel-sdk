# Set up evals for an agent

The steps below take an agent whose traces reach Ratel to an eval run compared with a baseline.

1. Wrap the agent's tools with its adapter and answer runs with `serve()`.
2. `ratel init`, then `ratel doctor`.
3. A person sets the secrets of the sandbox on Ratel.
4. `ratel push`.
5. Build a dataset from recent traces: `list_traces`, `evals_create_dataset`, `evals_add_dataset_row`.
6. `evals_create` with scorers, `evals_start_run`, `evals_get_run`, `evals_pin_baseline`.
7. After a change, run again and `evals_compare`.
