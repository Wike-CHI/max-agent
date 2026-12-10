"""Regression tests for bound artifact verification and existing callers."""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import pytest
from typer.testing import CliRunner

from max_agent.cli.main import app
from max_agent.db.session import session_scope
from max_agent.kernel.csv_acceptance import CSV_CRITERION, CSV_SUBMISSION, bind_csv_artifact, criteria_revision
from max_agent.kernel.errors import StaleFenceError
from max_agent.kernel.scheduler import Scheduler
from max_agent.kernel.service import TaskService
from max_agent.mcp.server import handle_message
from max_agent.models.enums import TaskStatus
from max_agent.models.schemas import GraphNode, TaskCreate, WorkerResult

_CRITERIA = ["worker_ok", CSV_CRITERION + '[["id","city"],["1","Portland, Maine"]]']
_CSV = 'id,city\r\n1,"Portland, Maine"\r\n'


def test_synthetic_csv_demo() -> None:
    script = Path(__file__).resolve().parents[1] / "scripts" / "csv_acceptance_demo.py"
    completed = subprocess.run([sys.executable, str(script)], capture_output=True, text=True, check=True)
    evidence = json.loads(completed.stdout)
    assert evidence["ordinary_csv_smoke"] == "passed"
    rejected, accepted = evidence["reports"]
    assert rejected["passed"] is False
    assert rejected["checks"][0]["passed"] is True
    assert "found 3 fields" in rejected["checks"][1]["detail"]
    assert accepted["passed"] is True
    assert rejected["attempt_id"] != accepted["attempt_id"]
    assert evidence["stale_deliveries_rejected"] == 2
    assert evidence["duplicate_terminal_delivery_rejected"] is True
    assert evidence["successful_terminal_transitions"] == 1


def test_receipt_without_csv_cannot_accept(db_url: str) -> None:
    with session_scope(db_url) as session:
        task = TaskService(session).create(TaskCreate(goal="Untrusted receipt", acceptance_criteria=_CRITERIA))
    scheduler = Scheduler()
    claim = scheduler.acquire_lease(task.id)
    receipt = WorkerResult(ok=True, summary="completed", outputs={"verification": {"passed": True}})
    assert scheduler.finalize_lease(claim, receipt).status == TaskStatus.RETRY_WAIT
    with session_scope(db_url) as session:
        verdict = TaskService(session).latest_verification(task.id)
        assert verdict["passed"] is False
        assert verdict["artifact_digest"] is None


@pytest.mark.parametrize("field", ["task_id", "attempt_id", "criteria_revision", "artifact_digest", "text"])
def test_mismatched_binding_cannot_advance_current_attempt(db_url: str, field: str) -> None:
    with session_scope(db_url) as session:
        task = TaskService(session).create(TaskCreate(goal="Check binding", acceptance_criteria=_CRITERIA))
    scheduler = Scheduler()
    claim = scheduler.acquire_lease(task.id)
    revision = criteria_revision(claim.acceptance_criteria)
    assert revision is not None
    valid = bind_csv_artifact(task_id=task.id, attempt_id=claim.attempt_id, criteria_revision=revision, text=_CSV)
    bad = WorkerResult(ok=True, summary="bad", outputs={CSV_SUBMISSION: {**valid, field: "changed"}})
    with pytest.raises(StaleFenceError):
        scheduler.finalize_lease(claim, bad)
    with session_scope(db_url) as session:
        service = TaskService(session)
        assert service.get(task.id).status == TaskStatus.RUNNING
        assert service.latest_verification(task.id) is None
    good = WorkerResult(ok=True, summary="good", outputs={CSV_SUBMISSION: valid})
    assert scheduler.finalize_lease(claim, good).status == TaskStatus.SUCCEEDED


def test_existing_mcp_create_and_cli_run_share_bound_evidence(db_url: str) -> None:
    def mcp(name: str, **arguments) -> dict:
        response = handle_message({
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": {"name": name, "arguments": arguments},
        })["result"]
        assert response["isError"] is False
        return json.loads(response["content"][0]["text"])

    def cli(*args: str) -> dict:
        result = CliRunner().invoke(app, ["--json", *args])
        assert result.exit_code == 0, result.output
        return json.loads(result.output)

    created = mcp(
        "max_create", goal="Check quoted fields", acceptance_criteria=_CRITERIA, worker_kind="mock",
        worker_payload={"csv_artifact_text": _CSV}, idempotency_key="csv-entry",
    )
    task_id = created["task_id"]
    assert created["status"] == "ready" and created["task"]["attempts"] == 0
    assert created["verification"] is None

    ran = cli("run", task_id)
    assert set(ran) == set(created)
    assert ran["status"] == "succeeded"
    verdict = ran["verification"]
    assert verdict["passed"] is True and verdict["task_id"] == task_id
    assert verdict["attempt_id"] and verdict["criteria_revision"] and verdict["artifact_digest"]

    for status in (cli("status", task_id), mcp("max_status", task_id=task_id)):
        assert status["verification"] == verdict

    for event_log in (cli("events", task_id), mcp("max_events", task_id=task_id)):
        events = event_log["events"]
        assert [event["payload"] for event in events if event["event_type"] == "verification"] == [verdict]
        artifact = next(event["payload"] for event in events if event["event_type"] == "artifact_ready")
        for key in ("task_id", "attempt_id", "artifact_digest", "criteria_revision"):
            assert verdict[key] == artifact[key]



def test_bad_csv_criteria_cannot_partially_create_graph(db_url: str) -> None:
    with session_scope(db_url) as session:
        service = TaskService(session)
        with pytest.raises(ValueError, match="csv_rows_v1"):
            service.create_graph([
                GraphNode(key="first", goal="First task"),
                GraphNode(key="invalid", goal="Invalid criterion", acceptance_criteria=[CSV_CRITERION + "[[1]]"]),
            ])
        assert service.list_tasks() == []
