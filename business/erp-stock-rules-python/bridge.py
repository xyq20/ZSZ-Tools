"""Handle tools launched from the desktop via JSON lines."""

from dataclasses import asdict
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from upload_rules import (
    ACCOUNT_FINGERPRINT_PREFIX, LEGACY_ACCOUNT_PREFIX, PersonNeeded, account_fingerprint, catalog_fingerprint,
    collect_rules, export_rules, open_browser, reach_rules_page, read_account, run_batch, select_rules,
    session_fingerprint, verify_approval, watch_task,
)

PAGE_SECONDS = 180
# Nobody can see an unexpected page in the background, so reading moves on to a window sooner.
BACKGROUND_READ_SECONDS = 60


def send(kind, data):
    print(json.dumps({"type": kind, "data": data}, ensure_ascii=False), flush=True)


def announce(message):
    send("progress", {"message": message})


def report_row(message, row):
    send("progress", {"message": message, "row": row})


def report_page(details):
    send("progress", {"erpPage": details})


def execute(job):
    action = job["action"]
    if action == "watch":
        return watch_task(job, lambda percent: send("progress", {"percent": percent}))
    if action not in {"list", "preview", "upload"}:
        raise ValueError("未知的库存规则操作。")
    if action == "upload" and (not isinstance(job.get("numbers"), list) or len(job["numbers"]) != 1):
        raise ValueError("每次只能上传一条库存规则。")
    if action != "list" and not job.get("session", "").startswith((ACCOUNT_FINGERPRINT_PREFIX, LEGACY_ACCOUNT_PREFIX)):
        raise RuntimeError("旧版账号核对记录已过期。请重新读取规则，再确认要执行的操作。")
    try:
        return run(job, background=True)
    except PersonNeeded:
        # Only the person who clicked "读取规则" gets a window. Previews and uploads stop and report instead.
        if action != "list":
            raise
    return run(job, background=False)


def run(job, *, background):
    action = job["action"]
    timeout = BACKGROUND_READ_SECONDS if background and action == "list" else PAGE_SECONDS
    with open_browser(Path(job["profile"]), announce, background=background) as page:
        panel = reach_rules_page(page, announce, job.get("cookies", ()), allow_login=not background,
                                 on_page=report_page, timeout=timeout)
        account = read_account(page)
        session = account_fingerprint(account)
        rules, columns, last_page = collect_rules(panel)
        if session != session_fingerprint(page):
            raise RuntimeError("读取期间快麦登录账号已变化，请重新读取规则。")
        if action == "list":
            export_rules(rules, Path(job["output"]))
            return {
                "rules": [dict(asdict(rule), number=number) for number, rule in enumerate(rules, 1)],
                "fingerprint": catalog_fingerprint(rules, page.url),
                "session": session,
            }
        verify_approval(account, rules, page.url, job["session"], job["fingerprint"])
        selected = select_rules(rules, job["numbers"])
        return run_batch(panel, selected, last_page, columns, action == "preview", announce,
                         expected_session=session, expected_catalog=catalog_fingerprint(rules, page.url),
                         on_row=report_row, track=action == "upload" and job.get("track") is True)


if __name__ == "__main__":
    try:
        send("result", {"ok": True, "value": execute(json.load(sys.stdin))})
    except Exception as error:
        send("result", {"ok": False, "error": str(error)})
        sys.exit(1)
