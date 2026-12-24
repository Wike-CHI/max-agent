"""Run a claimed attempt outside any SQLAlchemy session, then finalize."""

from __future__ import annotations

import threading
from datetime import datetime, timedelta
from typing import Any, Callable

from sqlalchemy.orm import Session, sessionmaker

from max_agent.db.models import TaskAttemptRow, TaskRow, utcnow
from max_agent.kernel.csv_acceptance import (
    CSV_SUBMISSION,
    CSV_VALIDATOR,
    check_csv_artifact,
    criteria_revision,
    expected_csv_rows,
)
from max_agent.kernel.dag import wake_satisfied
from max_agent.kernel.economics import assess_budget
from max_agent.kernel.errors import IrreversibleOpError, StaleFenceError
from max_agent.kernel.journal import Journal
from max_agent.kernel.lease import AttemptClaim, lease_expired, select_task_for_finalize
from max_agent.kernel.mutate import transition_task
from max_agent.kernel.queue import QueuePolicy, pick_next
from max_agent.kernel.readmodel import task_to_read
from max_agent.kernel.retry import backoff_delay_seconds
from max_agent.kernel.timeutil import as_utc
from max_agent.kernel.usage import record_attempt_usage
from max_agent.policy.boundary import irreversible_refusal, tool_is_irreversible
from max_agent.kernel.verification import verify
from max_agent.models.aer import CostReading, usage_from_result
from max_agent.models.enums import AttemptStatus, EventType, FailureClass, TaskStatus, WorkerKind
from max_agent.models.schemas import TaskRead, WorkerResult
from max_agent.workers.base import Worker, WorkerContext
from max_agent.workers.cli_adapter import require_real_worker
from max_agent.workers.registry import get_worker
from max_agent.workers.sandbox import kill_live_process_groups, live_process_groups

_IN_FLIGHT = frozenset({TaskStatus.LEASED, TaskStatus.RUNNING, TaskStatus.VERIFYING})


def next_ready_id(
    session: Session,
    now: datetime,
    exclude: set[str],
    policy: QueuePolicy | None = None,
) -> str | None:
    return pick_next(session, now, exclude, policy).task_id


def _refuse_irreversible(session_factory: sessionmaker[Session], task_id: str, name: str, args: dict[str, Any]) -> None:
    """Stop the tool before any journal row or external effect."""
    if not tool_is_irreversible(name, args):
        return
    session = session_factory()
    try:
        row = session.get(TaskRow, task_id)
        if row is None:
            raise IrreversibleOpError("task missing")
        reason = irreversible_refusal(
            status=row.status,
            approval_decision=row.approval_decision,
            cancel_requested_at=row.cancel_requested_at,
        )
        if reason:
            raise IrreversibleOpError(reason)
    finally:
        session.close()


def execute_claim(
    claim: AttemptClaim,
    *,
    session_factory: sessionmaker[Session],
    worker_resolver: Callable[[WorkerKind], Worker] | None,
) -> tuple[WorkerResult, FailureClass | None]:
    """Run the worker. The session factory is used only for short tool-call commits."""
    worker = _resolve_worker(claim.worker_kind, worker_resolver)
    tool_calls: list[dict[str, Any]] = []

    def on_tool(name: str, args: dict[str, Any]) -> None:
        _refuse_irreversible(session_factory, claim.task_id, name, args)
        tool_calls.append({"tool": name, "args": args})
        _journal_tool(session_factory, claim, name, args)

    revision = criteria_revision(claim.acceptance_criteria)
    ctx = WorkerContext(
        task_id=claim.task_id,
        goal=claim.goal,
        acceptance_criteria=list(claim.acceptance_criteria),
        payload=dict(claim.payload),
        timeout_seconds=claim.timeout_seconds,
        on_tool_call=on_tool,
        attempt_id=claim.attempt_id if revision is not None else None,
        criteria_revision=revision,
    )
    box: dict[str, Any] = {}

    def _target() -> None:
        try:
            box["result"] = worker.run(ctx)
        except BaseException as exc:  # noqa: BLE001 — re-raised or stored for finalize
            box["error"] = exc

    thread = threading.Thread(target=_target, name=f"max-agent-{claim.task_id[:8]}", daemon=True)
    preexisting = live_process_groups()
    thread.start()
    thread.join(claim.timeout_seconds)
    if thread.is_alive():
        # The thread object cannot be killed. Terminate process groups it
        # registered, then briefly join so run_bounded can return outputs.
        owned = set(live_process_groups()) - set(preexisting)
        leftover = kill_live_process_groups(owned)
        thread.join(5.0)
        result = box.get("result")
        if isinstance(result, WorkerResult):
            outputs = dict(result.outputs or {})
            outputs["kernel_timeout"] = True
            outputs["timed_out"] = True
            if leftover:
                outputs["orphaned_process_groups"] = leftover
            if tool_calls and not result.tool_calls:
                tool_calls_out = tool_calls
            else:
                tool_calls_out = result.tool_calls or tool_calls
            return (
                WorkerResult(
                    ok=False,
                    summary="worker timed out",
                    outputs=outputs,
                    tool_calls=tool_calls_out,
                    recoverable=True,
                    error=f"timeout after {claim.timeout_seconds}s",
                    usage=result.usage,
                ),
                FailureClass.TIMEOUT,
            )
        return (
            WorkerResult(
                ok=False,
                summary="worker timed out",
                outputs={
                    "adapter_failure": "timeout",
                    "timed_out": True,
                    "kernel_timeout": True,
                    "orphaned_process_groups": leftover,
                },
                tool_calls=tool_calls,
                recoverable=True,
                error=f"timeout after {claim.timeout_seconds}s",
            ),
            FailureClass.TIMEOUT,
        )
    if "error" in box:
        err = box["error"]
        if isinstance(err, (KeyboardInterrupt, SystemExit)):
            raise err
        return (
            WorkerResult(
                ok=False,
                summary="worker raised exception",
                outputs={},
                tool_calls=tool_calls,
                recoverable=True,
                error=str(err),
            ),
            FailureClass.EXECUTION,
        )
    result = box.get("result")
    if not isinstance(result, WorkerResult):
        return (
            WorkerResult(
                ok=False,
                summary="worker returned no result",
                outputs={},
                tool_calls=tool_calls,
                recoverable=True,
                error="worker returned no result",
            ),
            FailureClass.EXECUTION,
        )
    if tool_calls and not result.tool_calls:
        result = result.model_copy(update={"tool_calls": tool_calls})
    return result, None


def finalize_in_session(
    session: Session,
    claim: AttemptClaim,
    result: WorkerResult,
    failure_hint: FailureClass | None,
    *,
    now: datetime,
    backoff_base_seconds: float,
    backoff_cap_seconds: float,
) -> TaskRead:
    row = _load_for_finalize(session, claim)
    if int(row.fencing_token or 0) != claim.fencing_token or row.leased_by != claim.lease_owner:
        _reject_fence(session, row, claim)
    if TaskStatus(row.status) not in _IN_FLIGHT:
        _reject_fence(session, row, claim)

    journal = Journal(session)
    attempt_row = session.get(TaskAttemptRow, claim.attempt_id)
    criteria = list(row.acceptance_criteria or [])
    revision = criteria_revision(criteria)
    if revision != criteria_revision(claim.acceptance_criteria):
        raise StaleFenceError("CSV acceptance criteria changed since the attempt was claimed")
    csv_check = None
    artifact_evidence: dict[str, Any] = {}
    if revision is not None:
        if (
            attempt_row is None
            or attempt_row.task_id != row.id
            or attempt_row.attempt_no != row.attempts
            or attempt_row.fencing_token != claim.fencing_token
            or attempt_row.lease_owner != claim.lease_owner
            or attempt_row.status != AttemptStatus.RUNNING.value
            or lease_expired(row, now)
        ):
            raise StaleFenceError("CSV artifact requires the current active attempt")
        digest, passed, detail = check_csv_artifact(
            result.outputs.get(CSV_SUBMISSION),
            task_id=row.id,
            attempt_id=attempt_row.id,
            revision=revision,
            expected=expected_csv_rows(criteria),
        )
        csv_check = passed, detail
        artifact_evidence = {
            "task_id": row.id,
            "attempt_id": attempt_row.id,
            "attempt": attempt_row.attempt_no,
            "artifact_digest": digest,
            "criteria_revision": revision,
        }

    reading, stamp = _usage_stamp(claim, result, attempt_row)
    if attempt_row is None or attempt_row.fencing_token != claim.fencing_token:
        raise StaleFenceError(f"attempt {claim.attempt_id} does not match fence {claim.fencing_token}")
    raw_usage = result.usage if result.usage is not None else result.outputs.get("usage")
    record_attempt_usage(session, attempt_row, raw=raw_usage, reading=reading)
    journal.append(
        claim.task_id,
        EventType.WORKER_OUTPUT,
        "worker outputs",
        {"outputs": result.outputs, "tool_calls": result.tool_calls, "attempt": claim.attempt_no},
    )
    journal.append(
        claim.task_id,
        EventType.ATTEMPT_FINISHED,
        result.summary,
        {
            "attempt": claim.attempt_no,
            "attempt_id": claim.attempt_id,
            "ok": result.ok,
            "error": result.error,
            "recoverable": result.recoverable,
            "failure_class": failure_hint.value if failure_hint else None,
            "cost": reading.model_dump(mode="json"),
            "worker": stamp,
        },
    )

    if failure_hint == FailureClass.TIMEOUT or not result.ok:
        failure_class = failure_hint or FailureClass.EXECUTION
        attempt_status = AttemptStatus.TIMED_OUT if failure_class == FailureClass.TIMEOUT else AttemptStatus.FAILED
        _finish_attempt(
            session,
            claim,
            status=attempt_status,
            failure_class=failure_class,
            worker_ok=bool(result.ok),
            recoverable=bool(result.recoverable) if failure_class != FailureClass.TIMEOUT else True,
            error=result.error or result.summary,
            summary=result.summary,
            reading=reading,
            stamp=stamp,
        )
        row = _fail_task(
            session,
            row,
            err=result.error or result.summary,
            summary=result.summary,
            failure_class=failure_class,
            recoverable=True if failure_class == FailureClass.TIMEOUT else bool(result.recoverable),
            now=now,
            backoff_base_seconds=backoff_base_seconds,
            backoff_cap_seconds=backoff_cap_seconds,
            journal=journal,
        )
        _note_budget(session, row, journal)
        return task_to_read(row)

    row = transition_task(session, row, TaskStatus.VERIFYING, "verifying acceptance criteria", journal=journal)
    if artifact_evidence.get("artifact_digest") is not None:
        journal.append(row.id, EventType.ARTIFACT_READY, "CSV artifact bound to attempt", artifact_evidence)
    verdict = verify(criteria, result, payload=dict(row.worker_payload or {}), csv_check=csv_check)
    if (
        verdict.passed
        and require_real_worker(claim.payload)
        and "real_cli_invoked" in result.outputs
        and result.outputs["real_cli_invoked"] is not True
    ):
        verdict = verdict.model_copy(
            update={
                "passed": False,
                "message": "real CLI worker required but real_cli_invoked is not True",
                "checks": [
                    *verdict.checks,
                    {
                        "criterion": "require_real_worker",
                        "passed": False,
                        "detail": f"real_cli_invoked={result.outputs['real_cli_invoked']!r}",
                    },
                ],
            }
        )
    failure_class = None if verdict.passed else FailureClass.VERIFICATION
    if artifact_evidence:
        artifact_evidence = {
            **artifact_evidence,
            "validator": CSV_VALIDATOR,
            "verified_at": utcnow().isoformat(),
            "report_id": f"max-verification:{claim.attempt_id}",
        }
    journal.append(
        claim.task_id,
        EventType.VERIFICATION,
        verdict.message,
        {
            "passed": verdict.passed,
            "checks": verdict.checks,
            "failure_class": failure_class.value if failure_class else None,
            **artifact_evidence,
        },
    )
    if verdict.passed:
        _finish_attempt(
            session,
            claim,
            status=AttemptStatus.SUCCEEDED,
            failure_class=None,
            worker_ok=True,
            recoverable=True,
            error=None,
            summary=result.summary,
            reading=reading,
            stamp=stamp,
        )
        row = transition_task(
            session,
            row,
            TaskStatus.SUCCEEDED,
            "accepted",
            extra={
                "result_summary": result.summary,
                "last_error": None,
                "leased_by": None,
                "lease_expires_at": None,
                "failure_class": None,
                "next_retry_at": None,
            },
            journal=journal,
        )
        wake_satisfied(session, now=now)
        _note_budget(session, row, journal)
        return task_to_read(row)

    _finish_attempt(
        session,
        claim,
        status=AttemptStatus.FAILED,
        failure_class=FailureClass.VERIFICATION,
        worker_ok=True,
        recoverable=True,
        error=verdict.message,
        summary=result.summary,
        reading=reading,
        stamp=stamp,
    )
    row = _fail_task(
        session,
        row,
        err=verdict.message,
        summary=result.summary,
        failure_class=FailureClass.VERIFICATION,
        recoverable=True,
        now=now,
        backoff_base_seconds=backoff_base_seconds,
        backoff_cap_seconds=backoff_cap_seconds,
        journal=journal,
    )
    _note_budget(session, row, journal)
    return task_to_read(row)


def _usage_stamp(
    claim: AttemptClaim,
    result: WorkerResult,
    attempt: TaskAttemptRow | None,
) -> tuple[CostReading, dict[str, Any]]:
    reading = usage_from_result(result.usage, result.outputs)
    model = reading.model or _text(result.outputs.get("model"))
    provider = reading.provider or _text(result.outputs.get("provider"))
    if model != reading.model or provider != reading.provider:
        reading = reading.model_copy(update={"model": model, "provider": provider})
    runtime_ms = _runtime_ms(attempt.started_at if attempt is not None else None)
    stamp = {
        "worker_kind": claim.worker_kind,
        "model": model,
        "provider": provider,
        "runtime_ms": runtime_ms,
        "runtime_marker": "measured" if runtime_ms is not None else "unknown",
    }
    return reading, stamp


def _runtime_ms(started_at: datetime | None) -> int | None:
    start = as_utc(started_at)
    if start is None:
        return None
    end = as_utc(utcnow())
    if end is None:
        return None
    return max(0, int((end - start).total_seconds() * 1000))


def _text(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    stripped = value.strip()
    return stripped or None


def _note_budget(session: Session, row: TaskRow, journal: Journal) -> None:
    assessment = assess_budget(session, row)
    if assessment.status != "exceeded":
        return
    journal.append(
        row.id,
        EventType.BUDGET_EXCEEDED,
        assessment.reason,
        assessment.payload(),
    )


def _resolve_worker(kind: str, resolver: Callable[[WorkerKind], Worker] | None) -> Worker:
    parsed = WorkerKind(kind)
    if resolver is not None:
        return resolver(parsed)
    return get_worker(parsed)


def _journal_tool(
    session_factory: sessionmaker[Session],
    claim: AttemptClaim,
    name: str,
    args: dict[str, Any],
) -> None:
    session = session_factory()
    try:
        row = session.get(TaskRow, claim.task_id)
        if row is None or int(row.fencing_token or 0) != claim.fencing_token:
            session.rollback()
            return
        Journal(session).append(
            claim.task_id,
            EventType.TOOL_CALL,
            name,
            {"args": args, "attempt": claim.attempt_no, "fencing_token": claim.fencing_token},
        )
        session.commit()
    except Exception:
        session.rollback()
        raise
    finally:
        session.close()


def _load_for_finalize(session: Session, claim: AttemptClaim) -> TaskRow:
    dialect = session.get_bind().dialect.name
    stmt = select_task_for_finalize(dialect, claim.task_id)
    row = session.execute(stmt).scalar_one_or_none()
    if row is not None:
        return row
    if session.get(TaskRow, claim.task_id) is None:
        raise KeyError(f"task not found: {claim.task_id}")
    raise StaleFenceError(f"could not lock task {claim.task_id} to finalize fence {claim.fencing_token}")


def _reject_fence(session: Session, row: TaskRow, claim: AttemptClaim) -> None:
    Journal(session).append(
        row.id,
        EventType.FENCING_REJECTED,
        "stale fencing token ignored",
        {
            "claim_fencing_token": claim.fencing_token,
            "current_fencing_token": int(row.fencing_token or 0),
            "claim_owner": claim.lease_owner,
            "leased_by": row.leased_by,
        },
    )
    raise StaleFenceError(
        f"stale fence {claim.fencing_token} for task {claim.task_id}; current token is {row.fencing_token}"
    )


def _finish_attempt(
    session: Session,
    claim: AttemptClaim,
    *,
    status: AttemptStatus,
    failure_class: FailureClass | None,
    worker_ok: bool,
    recoverable: bool,
    error: str | None,
    summary: str,
    reading: CostReading | None = None,
    stamp: dict[str, Any] | None = None,
) -> None:
    attempt = session.get(TaskAttemptRow, claim.attempt_id)
    if attempt is None or int(attempt.fencing_token) != claim.fencing_token:
        raise StaleFenceError(f"attempt {claim.attempt_id} does not match fence {claim.fencing_token}")
    attempt.status = status.value
    attempt.failure_class = failure_class.value if failure_class else None
    attempt.worker_ok = worker_ok
    attempt.recoverable = recoverable
    attempt.error = error
    attempt.summary = summary
    attempt.finished_at = utcnow()
    if reading is not None:
        attempt.cost_source = reading.source
        attempt.cost_marker = reading.marker
        attempt.cost_amount = reading.amount
        attempt.cost_currency = reading.currency
        attempt.input_tokens = reading.input_tokens
        attempt.output_tokens = reading.output_tokens
        if reading.model:
            attempt.model = reading.model
        if reading.provider:
            attempt.provider = reading.provider
    if stamp is not None:
        if stamp.get("worker_kind"):
            attempt.worker_kind = str(stamp["worker_kind"])
        runtime_ms = stamp.get("runtime_ms")
        if isinstance(runtime_ms, int):
            attempt.runtime_ms = runtime_ms
    session.flush()


def _fail_task(
    session: Session,
    row: TaskRow,
    *,
    err: str,
    summary: str,
    failure_class: FailureClass,
    recoverable: bool,
    now: datetime,
    backoff_base_seconds: float,
    backoff_cap_seconds: float,
    journal: Journal,
) -> TaskRow:
    exhausted = (not recoverable) or int(row.attempts) >= int(row.max_attempts)
    target = TaskStatus.FAILED if exhausted else TaskStatus.RETRY_WAIT
    extra: dict[str, Any] = {
        "last_error": err,
        "result_summary": summary,
        "leased_by": None,
        "lease_expires_at": None,
        "failure_class": failure_class.value,
    }
    if target == TaskStatus.RETRY_WAIT:
        delay = backoff_delay_seconds(int(row.attempts), base=backoff_base_seconds, cap=backoff_cap_seconds)
        extra["next_retry_at"] = now + timedelta(seconds=delay) if delay else None
    else:
        extra["next_retry_at"] = None
    message = f"failed after {row.attempts} attempt(s): {err}" if target == TaskStatus.FAILED else f"recoverable failure: {err}"
    row = transition_task(session, row, target, message, extra=extra, journal=journal)
    journal.append(
        row.id,
        EventType.ERROR,
        message,
        {
            "attempts": row.attempts,
            "max_attempts": row.max_attempts,
            "failure_class": failure_class.value,
            "error": err,
        },
    )
    return row
