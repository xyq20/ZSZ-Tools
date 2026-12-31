"""Handle tools launched from the desktop via JSON lines."""

from dataclasses import asdict
import json
import traceback
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from upload_rules import (
    ACCOUNT_FINGERPRINT_PREFIX, LEGACY_ACCOUNT_PREFIX, PersonNeeded, account_fingerprint, catalog_fingerprint,
    collect_rules, export_rules, open_browser, reach_rules_page, read_account, run_batch, select_rules,
    session_fingerprint, verify_approval, watch_task, LoginPage, PreflightError, task_snapshot, task_error_detail, SessionRejected, TaskReadError, matches_task, matches_rule_task, Error,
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


def trace(stage, error=None):
    if error:
        frames = traceback.extract_tb(error.__traceback__)[-4:]
        stage += " · " + type(error).__name__ + " · " + " ← ".join(
            f"{Path(frame.filename).name}:{frame.lineno}" for frame in reversed(frames))
    send("progress", {"diagnostic": stage})


def busy_detail(page, session):
    # A blocked upload has already been rejected. A failed read must never erase that outcome.
    try:
        data = task_snapshot(page)
        if account_fingerprint(data["account"]) != session:
            return "任务中心账号变化，无法核对占用"
        rows = [r for r in data["rows"] if r["module"] == 0 and r["status"] in (0, 1)]
        details = []
        for row in rows[:3]:
            elapsed = max(0, int((data["time"] - row["opTime"]) / 60000))
            percent = row["progress"]
            value = f"{percent}%" if type(percent) in (float, int) and 0 <= percent <= 100 else "进度未知"
            details.append(f"任务 {int(row['id'])} · {value} · {elapsed} 分钟")
        return f"任务中心首页有 {len(rows)} 条未完成库存任务" + ("，" + "，".join(details) if details else "")
    except Exception as exc:
        return "无法读取占用情况 · " + task_error_detail(exc)


def capacity_view(snapshot, job, rules):
    """Count all inventory work, including other operators. Only follow IDs bound by this queue."""
    window = job["capacity"]
    limit = window["limit"]
    if type(limit) is not int or not 1 <= limit <= 5 or account_fingerprint(snapshot["account"]) != job["session"]:
        raise RuntimeError("容量检查时快麦账号或并行设置异常，已停止。")
    rows = [r for r in snapshot["rows"] if r["module"] == 0]
    active = [r for r in rows if r["status"] in (0, 1)]
    live = []
    for prior in window["jobs"]:
        matches = [r for r in rows if r["id"] == prior["id"]]
        if not matches:
            raise PreflightError("CAPACITY_READ", "任务中心暂时看不到上一条已受理任务，未提交。")
        row = matches[0]
        if (len(matches) != 1 or row["opTime"] != prior["opTime"]
                or not matches_task(row, rules[prior["number"]-1].name, snapshot)):
            raise RuntimeError("已受理任务的时间、操作人或规则发生变化，请核对任务中心。")
        if row["status"] in (0, 1):
            live.append(prior["id"])
        elif row["status"] != 2:
            raise RuntimeError(f"已受理的规则 #{prior['number']} 已终止或状态异常，请核对任务中心。")
    name = rules[job["numbers"][0]-1].name
    duplicate = any(matches_rule_task(r, name) for r in active)
    trace(f"任务中心 · 占用 {len(active)} · 当前上限 {limit} · 同规则执行中={duplicate}")
    return {"used": len(active), "live": live, "duplicate": duplicate}


def capacity_check(page, job, rules):
    try:
        return capacity_view(task_snapshot(page), job, rules)
    except SessionRejected as exc:
        raise PreflightError("ACCOUNT_LOGIN", str(exc)) from exc
    except (TaskReadError, Error) as exc:
        raise PreflightError("CAPACITY_READ", "容量检查失败 · " + task_error_detail(exc)) from exc


def execute(job):
    job = dict(job)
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
    except (LoginPage, PreflightError) as error:
        trace("提交前检查失败", error)
        if action == "upload" and job.get("recoverBeforeSubmit") and not job.get("_entered_batch"):
            return {"complete": False, "preflight": getattr(error, "code", "ACCOUNT_LOGIN"),
                    "error": str(error), "rows": [{"number": job["numbers"][0], "status": "未提交"}]}
        if action != "list" or not (isinstance(error, LoginPage) or getattr(error, "code", "") == "ACCOUNT_LOGIN"):
            raise
    except PersonNeeded:
        # Only the person who clicked "读取规则" gets a window. Previews and uploads stop and report instead.
        if action != "list":
            raise
    return run(job, background=False)


def run(job, *, background):
    action = job["action"]
    timeout = BACKGROUND_READ_SECONDS if background and action == "list" else PAGE_SECONDS
    with open_browser(Path(job["profile"]), announce, background=background) as page:
        trace(f"Chrome 已连接 · {len(page.context.pages)} 个标签页 · 加载规则页")
        panel = reach_rules_page(page, announce, job.get("cookies", ()), allow_login=not background,
                                 on_page=report_page, timeout=timeout)
        trace("核验账号 /user/info")
        account = read_account(page)
        session = account_fingerprint(account)
        trace("读取规则分页")
        rules, columns, last_page = collect_rules(panel)
        trace(f"读到 {len(rules)} 条规则，复核账号 /user/info")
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
        capacity = job.get("capacity")
        view = {}
        def blocked(snapshot):
            view.update(capacity_view(snapshot, job, rules))
            return view["duplicate"] or view["used"] >= capacity["limit"]

        if capacity is not None:
            if action != "upload" or job.get("track") is not True:
                raise RuntimeError("自适应模式需要关联快麦任务。")
            view = capacity_check(page, job, rules)
            if view["duplicate"] or view["used"] >= capacity["limit"]:
                return {"complete": False, "waiting": True, "capacity": view,
                        "rows": [{"number": job["numbers"][0], "status": "等待空位"}]}
        job["_entered_batch"] = True
        trace("清单核对通过，准备确认框")
        result = run_batch(panel, selected, last_page, columns, action == "preview", announce,
                         expected_session=session, expected_catalog=catalog_fingerprint(rules, page.url),
                         on_row=report_row, trace=trace, blocked=blocked if capacity else None,
                         track=action == "upload" and job.get("track") is True)

        if capacity:
            result["capacity"] = view
        if result.get("retry"):
            trace("快麦返回 20030013，查询占用情况")
            result["busyDetail"] = busy_detail(page, job["session"])
        return result


if __name__ == "__main__":
    try:
        send("result", {"ok": True, "value": execute(json.load(sys.stdin))})
    except Exception as error:
        trace("执行中断", error)
        send("result", {"ok": False, "error": str(error)})
        sys.exit(1)
