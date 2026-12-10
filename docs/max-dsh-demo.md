# Demo: one task, two attempts

Run the [Quick Start](max-dsh-quickstart.md) from the repository root. Show the task ID, both verification reports, and the successful transition count.

| Step | What to show |
| --- | --- |
| Attempt A | A naive split turns the quoted city into two fields. MAX rejects the resulting three-column row even though the mock worker reports success. |
| Reopen SQLite | The first verification report remains available after the database engine is reset. |
| Attempt B | A CSV parser preserves the city field. MAX rejects stale or misbound deliveries and accepts the corrected artifact. |
| Replay | The local demo rejects a duplicate terminal delivery and counts one transition to `succeeded`. |

The illustrative payload is `1,Portland, Maine` for A and `1,"Portland, Maine"` for B. For an actual Host run, use the Quick Start's Host mode. Its fixture covers the normal path, loss of the Session-create receipt, and loss of the prompt receipt. Each case verifies rejection then acceptance across a Host restart. Replay returns the same successful report. See the [evidence](max-dsh-evidence.md).
