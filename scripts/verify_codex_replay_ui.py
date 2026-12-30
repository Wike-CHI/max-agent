"""Synthetic offline Codex replay browser smoke; no external model or API calls."""
from pathlib import Path
import os
from playwright.sync_api import sync_playwright, expect
from verify_task_monitor_ui import server

ROOT = Path(__file__).resolve().parents[1]
FIXTURE = ROOT / "frontend/fixtures/synthetic-codex-events.jsonl"

def main():
    edge = Path(r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe")
    executable = os.environ.get("MAX_MONITOR_BROWSER") or (str(edge) if edge.is_file() else None)
    with server() as url, sync_playwright() as p:
        browser = p.chromium.launch(headless=True, **({"executable_path": executable} if executable else {}))
        page = browser.new_page(viewport={"width":1440,"height":1000})
        calls=[]; errors=[]
        page.on("request", lambda request: calls.append(request.url))
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.goto(url)
        page.get_by_role("button",name="Codex 本地事件回放（无需连接 API）").click()
        upload=page.get_by_label("选择 JSONL 文件")
        upload.set_input_files(str(FIXTURE))
        expect(page.get_by_text("Turn 已结束",exact=True)).to_be_visible()
        expect(page.get_by_text("2/3",exact=True)).to_be_visible()
        expect(page.get_by_text("MAX 验收：未确认",exact=False)).to_be_visible()
        expect(page.get_by_text("2,400",exact=True)).to_be_visible()
        assert "synthetic withheld" not in page.locator("body").inner_text()
        upload.set_input_files(str(FIXTURE))
        expect(page.get_by_text("2,400",exact=True)).to_be_visible()
        expect(page.get_by_text("2/3",exact=True)).to_be_visible()
        if os.environ.get("MAX_REPLAY_SCREENSHOT"):
            page.screenshot(path=os.environ["MAX_REPLAY_SCREENSHOT"],full_page=True)
        page.set_viewport_size({"width":390,"height":844})
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        upload.set_input_files({"name":"invalid.jsonl","mimeType":"application/json","buffer":b'invalid\n'})
        expect(page.get_by_role("alert")).to_be_visible()
        expect(page.get_by_text("2/3",exact=True)).to_have_count(0)
        page.get_by_role("button",name="清除回放").click()
        expect(page.get_by_role("alert")).to_have_count(0)
        page.get_by_role("button",name="返回 Console").click()
        expect(page.locator("#token")).to_be_visible()
        assert not any("/v1/" in url for url in calls),calls
        assert not errors,errors
        print("PASS: offline CLI file import, 2/3 self-reported plan, observed usage, reimport, invalid input, clear, 390px, zero API calls.")
        browser.close()

if __name__=="__main__":
    main()
