"""Bound, deterministic acceptance for small, inline UTF-8 CSV artifacts."""

from __future__ import annotations

import csv
import hashlib
import io
import json
from collections.abc import Sequence
from typing import Any

from max_agent.kernel.errors import StaleFenceError

CSV_CRITERION = "csv_rows_v1:"
CSV_SUBMISSION = "bound_csv_artifact"
CSV_VALIDATOR = "max.csv_rows.v1"
_MAX_BYTES = 64 * 1024


def criteria_revision(criteria: Sequence[str]) -> str | None:
    """Hash the ordered, persisted criteria, including the validator version."""
    if not any(item.strip().startswith(CSV_CRITERION) for item in criteria):
        return None
    encoded = json.dumps(list(criteria), separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def expected_csv_rows(criteria: Sequence[str]) -> list[list[str]]:
    specs = [
        item.strip().removeprefix(CSV_CRITERION)
        for item in criteria
        if item.strip().startswith(CSV_CRITERION)
    ]
    if len(specs) != 1:
        raise ValueError("provide exactly one csv_rows_v1 criterion")
    try:
        rows = json.loads(specs[0])
    except (ValueError, RecursionError):
        raise ValueError("csv_rows_v1 requires a JSON array of rows") from None
    if not isinstance(rows, list) or not rows or any(
        not isinstance(row, list) or not row or any(not isinstance(cell, str) for cell in row)
        for row in rows
    ):
        raise ValueError("csv_rows_v1 requires non-empty rows of string cells")
    return rows


def bind_csv_artifact(*, task_id: str, attempt_id: str, criteria_revision: str, text: str) -> dict[str, str]:
    """Tag candidate bytes at the trusted worker adapter, before handing them back."""
    return {
        "task_id": task_id,
        "attempt_id": attempt_id,
        "criteria_revision": criteria_revision,
        "artifact_digest": hashlib.sha256(text.encode("utf-8")).hexdigest(),
        "text": text,
    }


def check_csv_artifact(
    submission: Any,
    *,
    task_id: str,
    attempt_id: str,
    revision: str,
    expected: list[list[str]],
) -> tuple[str | None, bool, str]:
    """Return the digest of the checked snapshot, verdict and check evidence."""
    if not isinstance(submission, dict):
        return None, False, "bound CSV artifact is missing"
    if (submission.get("task_id"), submission.get("attempt_id"), submission.get("criteria_revision")) != (
        task_id, attempt_id, revision
    ):
        raise StaleFenceError("CSV artifact belongs to a different task, attempt, or criteria revision")

    text = submission.get("text")
    if not isinstance(text, str) or len(text) > _MAX_BYTES:
        return None, False, "expected a UTF-8 CSV artifact of at most 64 KiB"
    try:
        snapshot = text.encode("utf-8")
    except UnicodeEncodeError:
        return None, False, "CSV artifact is not valid UTF-8"
    if len(snapshot) > _MAX_BYTES:
        return None, False, "expected a UTF-8 CSV artifact of at most 64 KiB"
    digest = hashlib.sha256(snapshot).hexdigest()
    if digest != submission.get("artifact_digest"):
        raise StaleFenceError("CSV artifact digest does not match the submitted snapshot")

    try:
        with io.TextIOWrapper(io.BytesIO(snapshot), encoding="utf-8", newline="") as source:
            actual = list(csv.reader(source, strict=True))
    except csv.Error as exc:
        return digest, False, f"invalid CSV: {exc}"
    if len(actual) != len(expected):
        return digest, False, f"expected {len(expected)} rows, found {len(actual)}"
    for index, (actual_row, expected_row) in enumerate(zip(actual, expected), start=1):
        if len(actual_row) != len(expected_row):
            return digest, False, f"row {index}: expected {len(expected_row)} fields, found {len(actual_row)} fields"
        if actual_row != expected_row:
            return digest, False, f"row {index}: field values differ"
    return digest, True, f"matched all {len(expected)} rows and their field values"
