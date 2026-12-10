#!/usr/bin/env python3
"""Run a synthetic CSV rejection, restart and retry using a temporary SQLite task DB."""

from __future__ import annotations

import csv
import json
import tempfile
from pathlib import Path

from max_agent.db.session import get_session_factory, init_db, reset_engine, session_scope
from max_agent.kernel.aer import NullAERAdapter, set_aer_adapter
from max_agent.kernel.csv_acceptance import CSV_CRITERION, CSV_SUBMISSION, bind_csv_artifact, criteria_revision
from max_agent.kernel.errors import StaleFenceError
from max_agent.kernel.lease import AttemptClaim
from max_agent.kernel.scheduler import Scheduler
from max_agent.kernel.service import TaskService
from max_agent.models.enums import EventType, TaskStatus
from max_agent.models.schemas import BudgetConstraints, TaskCreate, WorkerResult


def naive_rows(lines: list[str]) -> list[list[str]]:
    return [line.split(",") for line in lines]


def mock_result(claim: AttemptClaim, rows: list[list[str]], artifact: Path) -> WorkerResult:
    with artifact.open("w", encoding="utf-8", newline="") as target:
        csv.writer(target).writerows(rows)
    revision = criteria_revision(claim.acceptance_criteria)
    assert revision is not None
    return WorkerResult(
        ok=True,
        summary="mock worker: plain CSV smoke test passed",
        outputs={
            CSV_SUBMISSION: bind_csv_artifact(
                task_id=claim.task_id, attempt_id=claim.attempt_id,
                criteria_revision=revision, text=artifact.read_bytes().decode("utf-8"),
            ),
            "external_receipt": {"status": "completed", "passed": True},
        },
    )


def assert_stale(scheduler: Scheduler, claim: AttemptClaim, result: WorkerResult) -> None:
    try:
        scheduler.finalize_lease(claim, result)
    except StaleFenceError:
        return
    raise AssertionError("stale delivery was finalized")


def run_demo(root: Path) -> dict:
    plain = ["id,city", "1,Paris"]
    assert naive_rows(plain) == [["id", "city"], ["1", "Paris"]]

    source = root / "source.csv"
    source.write_text('id,city\n1,"Portland, Maine"\n', encoding="utf-8")
    expected = [["id", "city"], ["1", "Portland, Maine"]]
    url = f"sqlite:///{root / 'tasks.db'}"
    init_db(url)
    with session_scope(url) as session:
        task = TaskService(session).create(TaskCreate(
            goal="Preserve quoted fields while normalizing a synthetic CSV",
            acceptance_criteria=["worker_ok", CSV_CRITERION + json.dumps(expected)],
            budget=BudgetConstraints(max_attempts=2),
        ))

    scheduler = Scheduler(session_factory=get_session_factory(url))
    claim_a = scheduler.acquire_lease(task.id)
    result_a = mock_result(claim_a, naive_rows(source.read_text(encoding="utf-8").splitlines()), root / "a.csv")
    assert scheduler.finalize_lease(claim_a, result_a).status == TaskStatus.RETRY_WAIT

    reset_engine()
    with session_scope(url) as session:
        result_before_retry = TaskService(session).latest_verification(task.id)
        assert result_before_retry is not None and result_before_retry["passed"] is False

    scheduler = Scheduler(session_factory=get_session_factory(url))
    claim_b = scheduler.acquire_lease(task.id)
    with source.open(encoding="utf-8", newline="") as lines:
        result_b = mock_result(claim_b, list(csv.reader(lines, strict=True)), root / "b.csv")
    assert_stale(scheduler, claim_a, result_a)
    assert_stale(scheduler, claim_b, result_a)
    assert scheduler.finalize_lease(claim_b, result_b).status == TaskStatus.SUCCEEDED

    reset_engine()
    assert_stale(Scheduler(session_factory=get_session_factory(url)), claim_b, result_b)
    with session_scope(url) as session:
        service = TaskService(session)
        events = service.list_events(task.id)
        reports = [event.payload for event in events if event.event_type == EventType.VERIFICATION]
        acceptances = [
            event for event in events
            if event.event_type == EventType.STATUS_CHANGED and event.payload["to"] == "succeeded"
        ]
        assert len(reports) == 2 and len(acceptances) == 1
        assert reports[0] == result_before_retry and reports[1]["passed"] is True
        assert reports[0]["artifact_digest"] != reports[1]["artifact_digest"]
        assert reports[0]["criteria_revision"] == reports[1]["criteria_revision"]
        trace = [link.detail for link in service.trace(task.id).chain if link.kind == "verification"]
        assert [record["report_id"] for record in trace] == [record["report_id"] for record in reports]

    return {
        "execution": "local synthetic mock receipt",
        "ordinary_csv_smoke": "passed",
        "task_id": task.id,
        "reports": reports,
        "stale_deliveries_rejected": 2,
        "duplicate_terminal_delivery_rejected": True,
        "successful_terminal_transitions": len(acceptances),
    }


def main() -> None:
    set_aer_adapter(NullAERAdapter())
    with tempfile.TemporaryDirectory(prefix="max-csv-acceptance-") as directory:
        print(json.dumps(run_demo(Path(directory)), indent=2))


if __name__ == "__main__":
    main()
