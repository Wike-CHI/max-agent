"""The local DSH CSV worker adapter. Its only input is scoped Host evidence."""

from __future__ import annotations

import hashlib
import hmac
import json
import sys
from datetime import datetime
from typing import Annotated, Literal
from uuid import uuid4

from pydantic import BaseModel, ConfigDict, Field, TypeAdapter, ValidationError
from sqlalchemy import select
from sqlalchemy.orm import Session

from max_agent.api.auth import configured_principal
from max_agent.db.models import TaskAttemptRow, TaskEventRow, TaskRow, utcnow
from max_agent.db.session import session_scope
from max_agent.kernel.csv_acceptance import CSV_SUBMISSION, bind_csv_artifact, criteria_revision
from max_agent.kernel.errors import StaleFenceError
from max_agent.kernel.execution import finalize_in_session
from max_agent.kernel.journal import Journal
from max_agent.kernel.lease import AttemptClaim, claim_in_session, lease_expired, recover_inflight
from max_agent.models.enums import AttemptStatus, EventType, TaskStatus, WorkerKind
from max_agent.models.schemas import ScheduleRequest, WorkerResult

_GOAL = "Generate a two-row synthetic CSV with one quoted comma"
_CRITERION = 'csv_rows_v1:[["id","city"],["1","Portland, Maine"]]'
_BACKOFF = {"backoff_base_seconds": 1.0, "backoff_cap_seconds": 300.0}
_FORMAT = "max-dsh/csv-v1"
HexDigest = Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]
Identifier = Annotated[str, Field(min_length=1, max_length=128)]
EventSeq = Annotated[int, Field(strict=True, ge=0, le=2**53 - 1)]


class DispatchScope(BaseModel):
    model_config = ConfigDict(extra="forbid")
    taskId: Identifier
    key: Identifier
    workspaceId: Identifier
    cwd: str = Field(min_length=1, max_length=4096)
    capability: HexDigest


class OpenDispatch(BaseModel):
    model_config = ConfigDict(extra="forbid")
    action: Literal["open"]
    scope: DispatchScope
    retryAfter: Identifier | None = None


class SubmitArtifact(BaseModel):
    model_config = ConfigDict(extra="forbid")
    action: Literal["submit"]
    scope: DispatchScope
    attemptId: Identifier
    criteriaRevision: HexDigest
    sessionId: Identifier
    requestId: Identifier
    mediaType: Literal["text/csv"]
    inputSeq: EventSeq
    seq: EventSeq
    turnEndSeq: EventSeq
    utf8: str = Field(min_length=1, max_length=16_384)
    sha256: HexDigest


_REQUEST = TypeAdapter(Annotated[OpenDispatch | SubmitArtifact, Field(discriminator="action")])


def _owned_task(session: Session, scope: DispatchScope, actor: str) -> TaskRow:
    task = session.get(TaskRow, scope.taskId)
    payload = (task.worker_payload or {}).get("max_dsh") if task else None
    digest = hashlib.sha256(scope.capability.encode("ascii")).hexdigest()
    if (
        task is None or task.created_by != actor or task.idempotency_key != scope.key
        or task.worker_kind != WorkerKind.DSH_CSV or task.goal != _GOAL
        or task.acceptance_criteria != [_CRITERION] or task.has_side_effects
        or not isinstance(payload, dict)
        or (payload.get("protocol"), payload.get("workspaceId"), payload.get("cwd"))
        != (_FORMAT, scope.workspaceId, scope.cwd)
        or not isinstance(payload.get("capabilitySha256"), str)
        or not hmac.compare_digest(digest, payload["capabilitySha256"])
    ):
        raise PermissionError("DSH task, owner, Workspace or operation capability does not match")
    return task


def _latest_dispatch(session: Session, task_id: str) -> dict | None:
    return session.scalar(
        select(TaskEventRow.payload)
        .where(TaskEventRow.task_id == task_id, TaskEventRow.event_type == EventType.DSH_ATTEMPT_BOUND)
        .order_by(TaskEventRow.id.desc()).limit(1)
    )


def _current_claim(
    session: Session, task: TaskRow, dispatch: dict, now: datetime
) -> AttemptClaim:
    attempt = session.get(TaskAttemptRow, dispatch["attemptId"])
    scope = task.worker_payload["max_dsh"]
    if (
        dispatch["taskId"] != task.id
        or (dispatch["workspaceId"], dispatch["cwd"]) != (scope["workspaceId"], scope["cwd"])
        or attempt is None or attempt.task_id != task.id or attempt.attempt_no != task.attempts
        or attempt.worker_kind != WorkerKind.DSH_CSV or attempt.status != AttemptStatus.RUNNING
        or attempt.fencing_token != task.fencing_token or attempt.lease_owner != task.leased_by
        or dispatch["fence"] != task.fencing_token or dispatch["actor"] != task.created_by
        or dispatch["criteriaRevision"] != criteria_revision(task.acceptance_criteria)
        or task.status != TaskStatus.RUNNING or task.cancel_requested_at is not None or lease_expired(task, now)
    ):
        raise StaleFenceError("DSH dispatch requires the current unexpired MAX attempt")
    return AttemptClaim(
        task_id=task.id, attempt_id=attempt.id, attempt_no=attempt.attempt_no,
        fencing_token=attempt.fencing_token, lease_owner=attempt.lease_owner,
        lease_expires_at=attempt.lease_expires_at, goal=task.goal,
        acceptance_criteria=tuple(task.acceptance_criteria), payload=dict(task.worker_payload),
        timeout_seconds=task.timeout_seconds, worker_kind=task.worker_kind,
        has_side_effects=task.has_side_effects,
    )


def _open(session: Session, task: TaskRow, request: OpenDispatch, now: datetime) -> dict:
    latest = _latest_dispatch(session, task.id)
    if lease_expired(task, now):
        recovered = recover_inflight(session, task, now=now, confirm_side_effects=False, **_BACKOFF)
        if recovered is None:
            raise StaleFenceError("DSH lease recovery lost a concurrent update")
        task = recovered
    if task.status == TaskStatus.RUNNING:
        if latest is None:
            raise StaleFenceError("Running DSH task has no committed dispatch")
        _current_claim(session, task, latest, now)
        return {"dispatch": latest, "active": True}
    if task.status in (TaskStatus.SUCCEEDED, TaskStatus.FAILED, TaskStatus.CANCELLED):
        return {"dispatch": latest, "active": False}
    if request.retryAfter != (latest["attemptId"] if latest else None):
        return {"dispatch": latest, "active": False}

    scope = request.scope
    claimed = claim_in_session(
        session, task_id=task.id, worker_id=f"max-dsh:{task.created_by}",
        ttl_seconds=task.timeout_seconds, now=now, req=ScheduleRequest(), automatic=False,
        local_dsh_dispatch=True, **_BACKOFF,
    )
    if not isinstance(claimed, AttemptClaim):
        return {"dispatch": latest, "active": False}
    dispatch = {
        "taskId": task.id, "attemptId": claimed.attempt_id, "attempt": claimed.attempt_no,
        "criteriaRevision": criteria_revision(claimed.acceptance_criteria),
        "fence": claimed.fencing_token, "sessionId": str(uuid4()), "requestId": str(uuid4()),
        "actor": task.created_by, "workspaceId": scope.workspaceId, "cwd": scope.cwd,
    }
    dispatch["prompt"] = json.dumps({
        "protocol": _FORMAT, "taskId": task.id, "attemptId": claimed.attempt_id,
        "requestId": dispatch["requestId"], "goal": claimed.goal,
        "output": 'Respond with raw synthetic CSV: header id,city and one row with id 1 and city "Portland, Maine".',
    }, ensure_ascii=False)
    Journal(session).append(task.id, EventType.DSH_ATTEMPT_BOUND, "DSH dispatch bound to MAX attempt", dispatch)
    return {"dispatch": dispatch, "active": True}


def _submit(session: Session, task: TaskRow, request: SubmitArtifact, now: datetime) -> dict:
    dispatch = _latest_dispatch(session, task.id)
    identity = ("attemptId", "criteriaRevision", "sessionId", "requestId")
    if dispatch is None or any(dispatch[field] != getattr(request, field) for field in identity):
        raise StaleFenceError("DSH artifact belongs to another attempt, revision, Session or request")
    claim = _current_claim(session, task, dispatch, now)
    if not request.inputSeq < request.seq < request.turnEndSeq:
        raise ValueError("DSH artifact sequence is outside the completed turn")
    if len(request.utf8.encode("utf-8")) > 16_384:
        raise ValueError("DSH artifact exceeds the UTF-8 size limit")
    bound = bind_csv_artifact(
        task_id=claim.task_id, attempt_id=claim.attempt_id,
        criteria_revision=request.criteriaRevision, text=request.utf8,
    )
    if not hmac.compare_digest(bound["artifact_digest"], request.sha256):
        raise ValueError("DSH artifact digest does not match its UTF-8 bytes")
    evidence = request.model_dump(include={
        "sessionId", "requestId", "mediaType", "inputSeq", "seq", "turnEndSeq", "sha256",
    })
    evidence["workspaceId"] = dispatch["workspaceId"]
    result = WorkerResult(
        ok=True, summary="DSH Host returned a CSV candidate",
        outputs={CSV_SUBMISSION: bound, "dsh_host_artifact": evidence},
    )
    outcome = finalize_in_session(session, claim, result, None, now=now, **_BACKOFF)
    return {"attemptId": claim.attempt_id, "status": outcome.status.value}


def serve_local_attempt() -> None:
    """Single bounded stdin request. Trust is the local profile and operation capability."""
    try:
        line = sys.stdin.buffer.readline(160_001)
        if len(line) > 160_000:
            raise ValueError("DSH request exceeds the local protocol limit")
        request = _REQUEST.validate_json(line)
        with session_scope() as session:
            if session.get_bind().dialect.name != "sqlite":
                raise ValueError("Local DSH dispatch requires the SQLite fixture database")
            task = _owned_task(session, request.scope, configured_principal())
            now = utcnow()
            if isinstance(request, OpenDispatch):
                result = _open(session, task, request, now)
            else:
                result = _submit(session, task, request, now)
    except ValidationError:
        response = {"ok": False, "error": "Invalid DSH dispatch request"}
    except (TypeError, ValueError, PermissionError) as exc:
        response = {"ok": False, "error": str(exc)}
    else:
        response = {"ok": True, **result}
    print(json.dumps(response, ensure_ascii=False))
