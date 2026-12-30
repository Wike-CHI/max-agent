# MAX Task Monitor — P0

## What it monitors

Open the existing Console, select a MAX task, then open **时间线** (the default detail tab). The view uses the existing task status API, with no database or scheduler change. It observes the selected root task and its transitive upstream dependencies, not an arbitrary project's entire backlog. Every unique task contributes one unit. A shared upstream dependency counts once.

A task contributes to completion only when its MAX task status is `succeeded` and the returned verification explicitly contains `passed: true`. This is kernel acceptance evidence, not an independent human or external Verification Agent verdict. Mock workers remain labelled as mock. Progress is not inferred from elapsed time, output text, or worker type.

The initial complete dependency graph and acceptance criteria define the session scope. If a later read contains different nodes, dependencies, or criteria, the last snapshot is preserved and the user must explicitly establish a new scope. Failed/incomplete reads never produce a truncated denominator. The current P0 cap is 32 nodes. The monitor is not a transactional cross-task snapshot; each task is read in sequence and the displayed time marks the end of collection.

The Monitor updates roughly every 8 seconds after each successful or failed collection. Pausing, switching away from the tab, closing it, or disconnecting stops further reads; resuming preserves the baseline while the same detail stays open. The displayed elapsed span is from the earliest recorded task creation to the snapshot (or the last update if all nodes are terminal), **not** cumulative model runtime. ETA stays unknown. The existing Evidence and Overview tabs retain their evidence views.

## Development

```powershell
cd frontend
npm ci
npm test
npm run build
```

If the Windows path is a reparse point, use the actual filesystem path (for example, the path returned by `node -p "require('fs').realpathSync(process.cwd())"`) for the Vite build. Start the existing MAX API with the normal repository instructions and visit `/console/`; this feature does not change authentication, model configuration or permissions.

Optional browser smoke (from repository root, after build):

```powershell
uv run --no-project --with playwright python scripts/verify_task_monitor_ui.py
```

Uses a loopback fixture API and mock data only. Set MAX_MONITOR_BROWSER to an installed Chromium executable when needed; otherwise use installed Edge on Windows or the Playwright Chromium browser. No model usage, no remote writes, no production credentials.

## Deferred intentionally

- Persistent plan groups, explicit weights and multi-root project aggregation.
- Native Codex adapter / DSH adapter and real process events.
- Actual historical runtime model or ETA, budget rollups, SSE and control operations.
- No claim that an existing Codex desktop session can be attached to the Monitor.

The next increment should translate authorized Codex structured events to MAX's existing Task/Attempt/Journal/Verification contract outside the visual component. Test this on replay/mock first; authenticate and launch a live task only with the appropriate user authorization.
