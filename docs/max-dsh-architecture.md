# MAX × DSH architecture

![The DSH Host returns a candidate CSV through the bridge. MAX owns the task, verifies the CSV, and records the outcome.](assets/max-dsh-architecture.svg)

- **DSH Web Host** executes a native session and persists its state. The regression fixture routes model requests to a local counting synthetic provider.
- **MAX DSH bridge** records request intent in private state and correlates the assistant event with the committed dispatch. It reconciles a lost create receipt against the proposed session in the authorized workspace and reuses the committed session, request ID, and body for prompt recovery. If the proposed session cannot be found, create remains unresolved until lease recovery.
- **MAX** owns task state and lease fencing. It validates the dispatch binding and submitted UTF-8 bytes, runs `csv_rows_v1`, and records verification and task transitions in SQLite. Explicit retry creates a fresh attempt with new session and request IDs.

The operator controls the local profile and processes. The installed bundle exposes a private Unix socket and the fixture uses a trusted profile plugin. Keep DSH session state, bridge state, and the MAX database for recovery across Host restarts. See the [plugin integration contract](../plugins/max-dsh/README.md).
