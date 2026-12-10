# MAX DSH Bridge

This plugin dispatches a synthetic CSV task from DSH Web Host and returns MAX's
independent verification of the actual CSV. It targets `@deepseek-ai/dsh@0.2.3-alpha.4`,
upstream tag `dsh-v0.2.3-alpha.4` at `da0d9842537f4ce472691d53ad9467eaa5a0b0a8`.
The verification fixture uses Node 24.22.3, npm 11.19.1, Python 3.12.14, and MAX
base `f622ebfa4f8e5e497d5f42de5bcf694c9b1618d0`. The checked-in npm lock pins the
entire test Host installation.

## Install and configure on Linux

Use Node 24.22.3, npm 11.19.1, pnpm 11.25.0, Python 3.12.14, uv 0.13.9 and curl.
The portable archive contains the npm tarball, patched MAX wheel and dependency
locks for both runtimes. Extract it into a new short, private path, for example
a directory created with `mktemp -d /tmp/mdsh.XXXXXX`. Run from that directory.

```sh
umask 077
root="$(pwd -P)"
mkdir -p "$root/home" "$root/control" "$root/workspace"
export DSH_HOME="$root/home/dsh" DSH_AGENTS_HOME="$root/home/agents"
export DSH_TELEMETRY_DISABLED=1
npm --prefix "$root/dsh-runtime" ci
dsh="$root/dsh-runtime/node_modules/.bin/dsh"
"$dsh" --version                         # 0.2.3-alpha.4
uv venv --python 3.12 "$root/max"
uv pip install --python "$root/max/bin/python" --require-hashes -r "$root/max-requirements.txt"
uv pip install --python "$root/max/bin/python" --no-deps "$root/max_agent-0.5.0-py3-none-any.whl"
MAX_AGENT_DB_PATH="$root/max.db" "$root/max/bin/max-agent" init-db
"$dsh" --profile max-dsh-local --from-default-profile web --dump-config > /dev/null
"$dsh" plugin --profile max-dsh-local add "$root/max-dsh-0.1.1.tgz"
```

Run the `--from-default-profile` command once for this new profile. It resets
the named profile if used again. The tarball declares a package-relative bundle
patch and an exact DSH engine constraint. Profile installation adds the bundle
by name. The bundle's bridge row starts disabled, and the persistent profile
configuration below enables it explicitly. See the [pinned DSH bundle installation
guide](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.4/docs/user/develop/basic/publish.md).

Write the new profile's `cordis.patch.yml`. This configuration enables only
the synthetic provider, disables model-generated titles and restricts the
bridge to the configured local Workspace and MAX database.

```sh
export root
node --input-type=module - <<'JS'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
const { root, DSH_HOME } = process.env
writeFileSync(join(DSH_HOME, 'profiles/max-dsh-local/cordis.patch.yml'), JSON.stringify([
  { id: 'agent-default-model', config: { provider: 'max-dsh-install-fixture', model: 'csv' } },
  { id: 'session-title-llm', disabled: true },
  { insert: [{ id: 'max-dsh-fixture', name: 'max-dsh/fixture-provider', config: { audit: join(root, 'model.jsonl') } }] },
  { id: 'max-dsh', disabled: false, config: {
    executable: join(root, 'max/bin/max-agent'), database: join(root, 'max.db'),
    statePath: join(root, 'bridge.db'), actor: 'max-dsh-operator', workspacePath: join(root, 'workspace'),
    socketPath: join(root, 'control/max-dsh.sock'),
  } },
], null, 2) + '\n')
JS
"$dsh" --profile max-dsh-local --dump-config > "$root/composed.yml"
```

Look for the `# == max-dsh` layer and its `disabled: false` row in
`composed.yml`. The control directory must be canonical and operator-owned,
with no group or other access. The filesystem socket has mode `0600` and
carries only the local run command. Use one Host process per profile.

## Start the Host and run a task

Keep the Host running in the first terminal. The Web Host binds a loopback
port. The bridge accepts commands through its private filesystem socket.

```sh
"$dsh" --profile max-dsh-local --no-open --port 0
```

In a second terminal in the same extracted directory, call the installed
plugin through the public command below. The first request explicitly creates
the configured Workspace in the fresh DSH profile.

```sh
root="$(pwd -P)"
curl --silent --show-error --fail-with-body --max-time 40 --noproxy '*' \
  --unix-socket "$root/control/max-dsh.sock" \
  --json '{"operation":"synthetic-csv-1","initializeWorkspace":true}' http://localhost/run
```

Read the same operation again until `max.verification` is present.

```sh
curl --silent --show-error --fail-with-body --max-time 40 --noproxy '*' \
  --unix-socket "$root/control/max-dsh.sock" \
  --json '{"operation":"synthetic-csv-1"}' http://localhost/run
```

The installed example returns `max.status: "succeeded"` and
`max.verification.passed: true` for the quoted-comma CSV. After a failed
attempt or an expired lease, pass the returned attempt ID as the
`retryAfter` field to request the next attempt explicitly. Repeating the
same operation and retry request resumes that attempt or reads its recorded
result. Retain the DSH home, the private bridge state and the MAX SQLite DB to
recover across restarts. If a hard kill leaves a stale socket, remove the
socket file after confirming the old Host has stopped before starting again.

The same service is available as `ctx.maxDshBridge.run(operation, options)`
to trusted profile plugins. For a fresh local install, use a new operation ID
and databases. Earlier mock-only prototypes use an incompatible task type.

## Run the end-to-end fixture

Run these commands from the repository root after applying the integration patch.

```sh
uv sync --locked --extra dev
npm --prefix plugins/max-dsh/test/runtime ci
npm --prefix plugins/max-dsh test
npm --prefix plugins/max-dsh run test:host
```

The test starts the real DSH Web Profile on loopback, mounts the actual plugin,
and invokes `ctx.maxDshBridge.run` from a trusted fixture plugin via parent-child
IPC. The fixture creates isolated MAX and DSH data directories, disables
model-generated titles, asserts the absence of DSH auto-resume and routes every
model request through a local counting fake. It checks normal execution,
discarded Session-create receipt and discarded prompt receipt separately. Each
case restarts the Host, verifies A fails and B succeeds on one MAX task, checks
stale submissions during B, and replays B. It prints the task, attempt,
Session, request, assistant event sequence, SHA-256 and MAX report IDs.

## What is committed

- The normal local MAX MCP handles owner-scoped create and reads. The private
  `max-agent dsh-attempt` child uses one stdin/stdout exchange and the configured
  principal. It requires a capability bound to the task's registration and
  Workspace. The capability is kept in the private bridge database. The
  trusted Host profile and its operator already control the local processes
  and file access.
- MAX commits each lease using its existing scheduling rules and freezes the
  CSV criteria revision with the task, attempt, Workspace, Session, request
  and prompt in its Journal. Ordinary MAX workers leave DSH tasks for the
  bridge. Expired leases follow MAX recovery. A new attempt requires an
  explicit retry and receives fresh Session and request IDs.
- The bridge records create intent before calling native create. After a lost
  receipt it looks for the exact proposed blank Session in the authorized
  Workspace. If that ID is absent, creation is unresolved until lease recovery.
  Prompt receipt recovery reuses the immutable Session ID, request ID and
  body. The test counts native inbox admissions and model invocations.
- The bridge correlates a genuine native assistant event to the exact input
  and completed turn. MAX checks the operation scope, committed dispatch,
  active fence, event sequence and SHA-256 of the submitted UTF-8 bytes, then
  runs the deterministic CSV parser. A's unquoted comma produces a three-column row and
  fail. B's quoted comma produces the expected two-column row and passes.
- A settled attempt has one Journal verification report. Across replay, there
  is one successful MAX task transition and the same successful report ID.
  DSH inbox deduplication is tested separately. Browser banners and external
  notification delivery are outside this fixture, as are paid model routing,
  tool approval flows, abrupt power loss and production deployment.

## Package and recheck

```sh
npm --prefix frontend ci
npm --prefix frontend test
npm --prefix frontend run build
uv run --no-sync pytest -q
uv build
uv run --no-sync python scripts/check_console_package.py
(cd plugins/max-dsh && npm pack)
```

Run a reported timeout-cleanup failure on the unpatched base with
`uv run --locked --extra dev pytest -q -k test_execute_claim_timeout_kills_setsid_grandchild`
for a baseline comparison. The unfiltered MAX suite retains that test.
