# MAX × DSH evidence

[PR #92](https://github.com/Wike-CHI/max-agent/pull/92) records Linux validation against the real DSH Web Host 0.2.3-alpha.4 with Node.js 24.22.3, Python 3.12.14, local SQLite, MAX 0.5.0, and plugin 0.1.1.

| Scope | Recorded evidence from PR #92 |
| --- | --- |
| Host regressions | Three cases covering normal dispatch, lost create receipt, and lost prompt receipt. Cases check rejection of A, acceptance of B, stale submissions, and a single recorded success on replay. |
| Clean profile | Installed from a tarball and invoked through the local socket using a counting synthetic provider. |
| Python suite | One reported run had 200 passed, 1 skipped, and 1 failed. The failure, `test_execute_claim_timeout_kills_setsid_grandchild`, also reproduced on pre-integration baseline `f622ebfa4f8e5e497d5f42de5bcf694c9b1618d0`. |

Validation used a synthetic provider. Paid real-model execution, Windows, Desktop, production deployment, browser UI, and external notification deduplication are outside the recorded validation scope.

The checked `master` tree has no root `LICENSE`, portable archive, or checked-in plugin tarball. The [source Quick Start](max-dsh-quickstart.md) uses the checked-in fixtures and dependency locks.
