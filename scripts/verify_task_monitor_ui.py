"""Browser smoke for MAX Monitor with a synthetic read-only API.

Run after the frontend production build:
  uv run --no-project --with playwright python scripts/verify_task_monitor_ui.py
Set MAX_MONITOR_BROWSER to an installed Chromium/Edge executable if needed.
No model calls, real task data, or remote service are used.
"""
from __future__ import annotations

import json
import os
import threading
from contextlib import contextmanager
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit

from playwright.sync_api import sync_playwright, expect

DIST = Path(__file__).resolve().parents[1] / "src/max_agent/web/dist"
FIXTURE_TIME = "2026-01-01T00:00:00Z"
TOKEN = "synthetic-monitor-fixture"

def row(id: str, goal: str, status: str, deps: list[str]) -> dict:
    return {
        "id": id, "goal": goal, "status": status, "dependencies": deps,
        "worker_kind": "mock", "created_at": FIXTURE_TIME,
        "updated_at": FIXTURE_TIME, "attempts": 1, "max_attempts": 3,
        "acceptance_criteria": ["worker_ok"], "last_error": None,
        "result_summary": None, "failure_class": None, "tags": [],
        "issue_ref": None,
    }

TASKS = {
    "root": row("root", "Synthetic release", "running", ["design", "development"]),
    "design": row("design", "Prototype verification", "succeeded", ["baseline"]),
    "development": row("development", "Backend integration", "blocked", ["baseline"]),
    "baseline": row("baseline", "Freeze baseline", "succeeded", []),
    "new": row("new", "New scope", "pending", []),
}
COUNTS = {"status": 0, "writes": 0}
LOCK = threading.Lock()

class Handler(SimpleHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def reply(self, value, status=200):
        body = json.dumps(value).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        COUNTS["writes"] += 1
        self.reply({"error": "unexpected write"}, 405)

    do_PUT = do_POST
    do_PATCH = do_POST
    do_DELETE = do_POST

    def do_GET(self):
        path = unquote(urlsplit(self.path).path)
        if path.startswith("/console/"):
            self.path = path.removeprefix("/console")
            return super().do_GET()
        if not path.startswith("/v1/"):
            return self.reply({}, 404)
        if self.headers.get("Authorization") != f"Bearer {TOKEN}":
            return self.reply({}, 401)
        with LOCK:
            if path == "/v1/tasks/query":
                return self.reply({"items": [TASKS["root"]], "total": 1, "next_cursor": None})
            _, _, _, id, action, *rest = path.split("/")
            task = TASKS.get(id)
            if not task:
                return self.reply({}, 404)
            verification = {"passed": True, "checks": []} if task["status"] == "succeeded" else None
            event = {"id": 1, "event_type": "created", "message": "Synthetic event", "payload": {}, "created_at": FIXTURE_TIME}
            if action == "status":
                COUNTS["status"] += 1
                return self.reply({"task": task, "status": task["status"], "verification": verification, "events": [event]})
            if action == "trace":
                return self.reply({"attempts": [], "chain": [], "budget": {}, "exports": []})
            if action == "events":
                return self.reply({"items": [event], "has_more": False, "next_cursor": None})
        self.reply({}, 404)

@contextmanager
def server():
    if not (DIST / "index.html").is_file():
        raise RuntimeError("Build frontend first.")
    http = ThreadingHTTPServer(("127.0.0.1", 0), partial(Handler, directory=str(DIST)))
    thread = threading.Thread(target=http.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{http.server_port}/console/"
    finally:
        http.shutdown()
        http.server_close()
        thread.join()

def main():
    edge = Path(r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe")
    executable = os.environ.get("MAX_MONITOR_BROWSER") or (str(edge) if edge.is_file() else None)
    with server() as url, sync_playwright() as p:
        options = {"headless": True}
        if executable:
            options["executable_path"] = executable
        browser = p.chromium.launch(**options)
        page = browser.new_page(viewport={"width": 1440, "height": 1000})
        failures = []
        page.on("pageerror", lambda error: failures.append(str(error)))
        page.goto(url)
        page.locator("#token").fill(TOKEN)
        page.locator("button[type=submit]").click()
        page.get_by_role("button", name="Synthetic release", exact=False).click()
        expect(page.get_by_role("tab", name="时间线")).to_have_attribute("aria-selected", "true")
        expect(page.get_by_text("2/4 已验证")).to_be_visible()
        expect(page.get_by_text("50.0%")).to_be_visible()
        expect(page.get_by_text("Backend integration", exact=True).first).to_be_visible()
        with LOCK:
            TASKS["development"]["status"] = "succeeded"
            TASKS["root"]["status"] = "succeeded"
        expect(page.get_by_text("4/4 已验证")).to_be_visible(timeout=18000)
        with LOCK:
            TASKS["root"]["dependencies"].append("new")
        expect(page.get_by_text("任务依赖范围已变化", exact=False)).to_be_visible(timeout=18000)
        expect(page.get_by_text("4/4 已验证")).to_be_visible()
        page.get_by_role("button", name="重新建立范围").click()
        expect(page.get_by_text("4/5 已验证")).to_be_visible()
        page.get_by_role("button", name="暂停刷新").click()
        expect(page.get_by_role("button", name="继续刷新")).to_be_visible()
        with LOCK:
            initial = COUNTS["status"]
        page.wait_for_timeout(9000)
        assert COUNTS["status"] == initial, "pause should stop status reads"
        page.get_by_role("tab", name="概览").click()
        page.get_by_role("tab", name="时间线").click()
        expect(page.get_by_text("4/5 已验证")).to_be_visible()
        expect(page.get_by_role("button", name="继续刷新")).to_be_visible()
        page.get_by_role("button", name="继续刷新").click()
        page.locator(".monitor-node").filter(has_text="Prototype verification").get_by_role("button", name="查看任务及证据").click()
        expect(page.get_by_text("2/2 已验证")).to_be_visible()
        if os.environ.get("MAX_MONITOR_SCREENSHOT"):
            page.screenshot(path=os.environ["MAX_MONITOR_SCREENSHOT"])
        page.set_viewport_size({"width": 390, "height": 844})
        expect(page.get_by_text("2/2 已验证")).to_be_visible()
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), "mobile horizontal overflow"
        assert not failures, failures
        assert COUNTS["writes"] == 0
        print("PASS: production console, graph progress, live refresh, fixed scope, pause, tab persistence, dependency navigation, 390px and zero writes.")
        browser.close()

if __name__ == "__main__":
    main()
