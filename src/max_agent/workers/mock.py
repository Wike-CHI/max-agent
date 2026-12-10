"""Mock worker for deterministic demos and tests."""

from __future__ import annotations

import time
from typing import Any

from max_agent.kernel.csv_acceptance import CSV_SUBMISSION, bind_csv_artifact
from max_agent.models.enums import WorkerKind
from max_agent.models.schemas import WorkerResult
from max_agent.workers.base import Worker, WorkerContext


_STUB_KEYS = (
    "usage",
    "model",
    "provider",
    "pr_url",
    "pull_request",
    "evidence_url",
    "artifact",
    "issue_ref",
    "issue_url",
)


def _with_stubbed_report(ctx: WorkerContext, outputs: dict[str, Any]) -> dict[str, Any]:
    """Copy caller-supplied usage and evidence fields onto every mock mode."""
    merged = dict(outputs)
    for key in _STUB_KEYS:
        if key in ctx.payload and key not in merged:
            merged[key] = ctx.payload[key]
    return merged


class MockWorker(Worker):
    kind = WorkerKind.MOCK

    def capabilities(self) -> set[str]:
        return {"mock", "echo", "fail"}

    def run(self, ctx: WorkerContext) -> WorkerResult:
        mode = str(ctx.payload.get("mode", "success"))
        delay = float(ctx.payload.get("delay_seconds", 0))
        # "sleep" ignores the context timeout so the kernel's lease timeout can fire.
        if mode == "sleep":
            time.sleep(delay if delay > 0 else 0)
            return WorkerResult(
                ok=True,
                summary="mock sleep finished",
                outputs=_with_stubbed_report(ctx, {"mode": mode, "answer": "slept"}),
                recoverable=True,
            )
        if delay > 0:
            time.sleep(min(delay, ctx.timeout_seconds))

        if ctx.on_tool_call:
            ctx.on_tool_call("mock.echo", {"goal": ctx.goal, "mode": mode})

        if mode == "fail_recoverable":
            return WorkerResult(
                ok=False,
                summary="mock recoverable failure",
                outputs=_with_stubbed_report(ctx, {"mode": mode}),
                tool_calls=[{"tool": "mock.echo", "args": {"mode": mode}}],
                recoverable=True,
                error="simulated transient error",
            )

        if mode == "fail_hard":
            return WorkerResult(
                ok=False,
                summary="mock hard failure",
                outputs=_with_stubbed_report(ctx, {"mode": mode}),
                tool_calls=[{"tool": "mock.echo", "args": {"mode": mode}}],
                recoverable=False,
                error="simulated permanent error",
            )

        if mode == "fail_acceptance":
            # Worker claims success but outputs won't pass criteria
            return WorkerResult(
                ok=True,
                summary="mock said done but wrong output",
                outputs=_with_stubbed_report(ctx, {"mode": mode, "answer": "wrong"}),
                tool_calls=[{"tool": "mock.echo", "args": {"mode": mode}}],
                recoverable=True,
            )

        answer = ctx.payload.get("answer", "ok")
        outputs: dict[str, Any] = {"mode": mode, "answer": answer, "goal": ctx.goal}
        # echo expected keys for tests
        for k, v in ctx.payload.items():
            if k not in outputs:
                outputs[k] = v
        csv_text = ctx.payload.get("csv_artifact_text")
        if ctx.attempt_id and ctx.criteria_revision and isinstance(csv_text, str):
            outputs[CSV_SUBMISSION] = bind_csv_artifact(
                task_id=ctx.task_id, attempt_id=ctx.attempt_id,
                criteria_revision=ctx.criteria_revision, text=csv_text,
            )

        return WorkerResult(
            ok=True,
            summary=f"mock completed: {ctx.goal}",
            outputs=outputs,
            tool_calls=[{"tool": "mock.echo", "args": {"mode": mode}}],
            recoverable=True,
        )
