# MAX × DSH Quick Start

Clone the repository and run the local acceptance demo from its root.

```bash
git clone https://github.com/Wike-CHI/max-agent.git
cd max-agent
uv sync --locked --extra dev
bash scripts/reproduce-max-dsh.sh
```

The default mode runs the [Python demo](../scripts/csv_acceptance_demo.py) with a mock worker and a temporary SQLite database. It prints two verification reports for one task and asserts one successful transition.

To run the real DSH Web Host fixture, use Linux with Node.js 24.22.3, Python 3.12.14 selected by uv, and npm 11.19.1 as used by the integration baseline.

```bash
uv sync --locked --extra dev --python 3.12.14
bash scripts/reproduce-max-dsh.sh host
```

The Host mode installs the locked runtime and runs the bridge unit tests and three Host regression cases. The fixture creates isolated state and uses a local synthetic provider.

For profile setup, socket invocation, and cleanup, see the [plugin README](../plugins/max-dsh/README.md). Its installation walkthrough assumes a separately supplied portable archive. The checked `master` tree contains source and locks and has no portable archive or plugin tarball. The source fixture above runs without that archive.
