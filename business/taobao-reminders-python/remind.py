#!/usr/bin/env python3
"""Report Taobao product-age patrol results to Feishu."""

import argparse
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from http.client import HTTPException
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
from time import sleep
from urllib.request import HTTPRedirectHandler, Request, build_opener
from uuid import uuid4
from zoneinfo import ZoneInfo


# Windows embedded Python's ._pth omits the entry script's directory.
sys.path.insert(0, str(Path(__file__).resolve().parent))

LOCAL = Path(os.environ.get("TAOBAO_REMINDER_STATE_DIR") or
             Path.home() / "Library" / "Application Support" / "TaobaoProductReminders" / "state")
BEIJING = ZoneInfo("Asia/Shanghai")
MILESTONES = (7, 15)
REMINDER_DELAY_DAYS = 1
MAX_PRODUCT_AGE_DAYS = max(MILESTONES) + REMINDER_DELAY_DAYS + 1


@dataclass(frozen=True)
class Product:
    item_id: str
    title: str
    created_at: datetime
    code: str = ""

    @classmethod
    def from_record(cls, row):
        item_id = str(row["item_id"])
        if not re.fullmatch(r"[0-9]+", item_id):
            raise ValueError("商品 ID 格式不正确")
        created_at = datetime.fromisoformat(row["created_at"])
        if created_at.tzinfo is None:
            created_at = created_at.replace(tzinfo=BEIJING)
        return cls(item_id, str(row["title"]), created_at.astimezone(BEIJING),
                   str(row.get("code") or ""))


def due_groups(products, first_day, today, recorded):
    groups = {}
    for item in products:
        for age in MILESTONES:
            send_day = item.created_at.date() + timedelta(days=age + REMINDER_DELAY_DAYS)
            if first_day <= send_day <= today and (item.item_id, age) not in recorded:
                groups.setdefault((send_day, age), []).append(item)
    return sorted(groups.items())


def clean_text(value, limit):
    return " ".join(value.split()).translate(str.maketrans("<>", "＜＞"))[:limit]


def message(send_day, age, items, mention, part, parts):
    milestone_day = send_day - timedelta(days=REMINDER_DELAY_DAYS)
    suffix = f"（{part}/{parts}）" if parts > 1 else ""
    lines = [f"【淘宝商品满 {age} 天提醒】{suffix}", f"{mention}，以下商品于 {milestone_day:%Y-%m-%d} 创建满 {age} 天。"]
    for item in items:
        details = [f"商品 ID {item.item_id}"]
        if item.code:
            details.append(f"商家编码 {clean_text(item.code, 80)}")
        details.append(f"创建于 {item.created_at:%Y-%m-%d %H:%M}")
        lines.extend((clean_text(item.title, 180) or "（无商品标题）", " · ".join(details)))
    return "\n".join(lines)


def empty_message(today, product_count, mention):
    milestones = "或".join(f"满 {age} 天" for age in MILESTONES)
    return (
        f"【淘宝商品巡检】\n{mention}，{today:%Y-%m-%d} 已巡检 {product_count} 件近期创建的商品。\n"
        f"本次没有需要发送的{milestones}提醒。"
    )


class WebhookRejected(RuntimeError):
    """Feishu explicitly rejected the request."""


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def send_webhook(webhook, text):
    data = json.dumps({
        "msg_type": "text",
        "content": {"text": text},
    }, ensure_ascii=False).encode()
    request = Request(webhook, data=data, headers={"Content-Type": "application/json"}, method="POST")
    try:
        with build_opener(NoRedirect).open(request, timeout=20) as response:
            result = json.load(response)
    except (OSError, ValueError, HTTPException) as error:
        raise RuntimeError("飞书发送结果未知，已保留本批次记录，避免重复发送") from error
    if not isinstance(result, dict):
        raise RuntimeError("飞书返回格式未知，已保留本批次记录")
    code = result.get("code", result.get("StatusCode"))
    if type(code) is not int or code != 0:
        if type(code) is int and code > 0:
            raise WebhookRejected(f"飞书拒绝发送，错误码 {code}")
        raise RuntimeError("飞书返回状态未知，已保留本批次记录")


def open_ledger():
    db = sqlite3.connect(LOCAL / "reminders.sqlite3")
    db.execute("""
        CREATE TABLE IF NOT EXISTS delivery (
            item_id TEXT NOT NULL,
            age INTEGER NOT NULL,
            due DATE NOT NULL,
            state TEXT NOT NULL CHECK (state IN ('sending', 'sent')),
            PRIMARY KEY (item_id, age)
        )
    """)
    # Keep the existing delivery schema and keys, including pre-upgrade 'sending' rows.
    db.execute("""
        CREATE TABLE IF NOT EXISTS pending_detail (
            item_id TEXT NOT NULL, age INTEGER NOT NULL, attempt TEXT NOT NULL,
            title TEXT NOT NULL, code TEXT NOT NULL, created_at TEXT NOT NULL,
            PRIMARY KEY (item_id, age)
        )
    """)
    db.execute("CREATE TABLE IF NOT EXISTS progress (checked_through DATE)")
    db.execute("CREATE TABLE IF NOT EXISTS empty_notice_pending (notice_day DATE PRIMARY KEY NOT NULL)")
    db.commit()
    return db


def send_empty_notice(db, webhook, today, content):
    day = today.isoformat()
    with db:
        inserted = db.execute("INSERT OR IGNORE INTO empty_notice_pending VALUES (?)", (day,))
    if inserted.rowcount == 0:
        return False
    try:
        send_webhook(webhook, content)
    except WebhookRejected:
        with db:
            db.execute("DELETE FROM empty_notice_pending WHERE notice_day = ?", (day,))
        raise
    except RuntimeError:
        return False
    return True


def lock_run(lock):
    if sys.platform == "win32":
        import msvcrt
        lock.seek(0)
        msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
    else:
        import fcntl
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)


def read_products(oldest, fixture=None):
    if fixture:
        rows = json.loads(fixture.read_text())
    else:
        from qianniu import fetch_products
        rows = fetch_products(oldest)

    products = {}
    for row in rows:
        item = Product.from_record(row)
        if item.created_at.date() < oldest:
            continue
        if item.item_id in products and item.created_at != products[item.item_id].created_at:
            raise ValueError(f"同一商品的创建时间不一致，商品 ID {item.item_id}")
        products[item.item_id] = item
    return products.values()


def delivery_settings(settings, dry_run=False):
    recipient = settings.get("recipient")
    if recipient is None:
        path = LOCAL / "recipient-id"
        recipient = path.read_text(encoding="utf-8").strip() if path.is_file() else ""
    if recipient and (recipient.lower() == "all" or not re.fullmatch(r"[A-Za-z0-9_-]{1,100}", recipient)):
        raise ValueError("小谭的飞书用户 ID 格式不正确")
    if dry_run:
        return "@小谭", None
    if not recipient:
        raise ValueError("请先配置小谭的飞书用户 ID")
    webhook = settings.get("webhook")
    if webhook is None:
        webhook = (LOCAL / "webhook").read_text(encoding="utf-8").strip()
    if not re.fullmatch(r"https://open\.feishu\.cn/open-apis/bot/v2/hook/[0-9a-f-]+", webhook):
        raise ValueError("飞书 Webhook 地址格式不正确")
    return f'<at user_id="{recipient}">小谭</at>', webhook


def pending_rows(db):
    # An old ledger can be inspected before the first patrol migrates it.
    has_detail = db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pending_detail'").fetchone()
    detail = "p.attempt, p.title, p.code, p.created_at" if has_detail else "NULL, NULL, NULL, NULL"
    join = "LEFT JOIN pending_detail p USING (item_id, age)" if has_detail else ""
    return [
        dict(item_id=item_id, age=age, due=due, attempt=attempt or "legacy",
             title=title or "", code=code or "", created_at=created or "")
        for item_id, age, due, attempt, title, code, created in db.execute(
            f"SELECT d.item_id,d.age,d.due,{detail} FROM delivery d {join} "
            "WHERE d.state='sending' ORDER BY d.due,d.age,d.item_id")
    ]


def list_pending():
    file = LOCAL / "reminders.sqlite3"
    if not file.exists():
        return []
    db = sqlite3.connect(file.resolve().as_uri() + "?mode=ro", uri=True)
    try:
        return pending_rows(db)
    finally:
        db.close()


def finish_batch(db, keys, rejected=False):
    with db:
        for key in keys:
            sql = "DELETE FROM delivery" if rejected else "UPDATE delivery SET state='sent'"
            if db.execute(sql + " WHERE item_id=? AND age=? AND state='sending'", key).rowcount != 1:
                raise RuntimeError("提醒记录已变化，请刷新待核实列表")
            db.execute("DELETE FROM pending_detail WHERE item_id=? AND age=?", key)


def resolve_pending(db, action, settings):
    # The process-wide run.lock is held during selection, send and finalization.
    row = next((r for r in pending_rows(db) if all(
        str(r[k]) == settings.get(k) for k in ("item_id", "age", "due", "attempt")
    )), None)
    if row is None:
        raise ValueError("记录已处理或发送状态已变化，请刷新后核对")
    key = (row["item_id"], row["age"])
    if action == "confirm":
        finish_batch(db, [key])
        return "已标记为群里已收到，未发送消息"
    if action != "resend" or row["age"] not in MILESTONES or not re.fullmatch(r"[0-9]+", row["item_id"]):
        raise ValueError("补发记录无效")
    mention, webhook = delivery_settings(settings)
    due = date.fromisoformat(row["due"])
    parts = [f"【淘宝商品满 {row['age']} 天提醒】（补发）", f"{mention}，原提醒日 {due}。"]
    if row["title"]:
        parts.append(clean_text(row["title"], 180))
    details = [f"商品 ID {row['item_id']}"]
    if row["code"]:
        details.append("商家编码 " + clean_text(row["code"], 80))
    if row["created_at"]:
        details.append(f"创建于 {datetime.fromisoformat(row['created_at']):%Y-%m-%d %H:%M}")
    parts.append(" · ".join(details))
    # Invalidate a previous confirmation before network I/O, even if the process dies.
    with db:
        db.execute("INSERT OR REPLACE INTO pending_detail VALUES (?,?,?,?,?,?)",
                   (*key, uuid4().hex, row["title"], row["code"], row["created_at"]))
    try:
        send_webhook(webhook, "\n".join(parts))
    except WebhookRejected as error:
        raise RuntimeError(f"{error}，已保留待核实记录") from error
    except RuntimeError as error:
        raise RuntimeError("补发结果未知，请先查看飞书群。此条仍待核实，不会自动重发") from error
    finish_batch(db, [key])
    return "飞书已确认接收补发消息"


def save_details(db, item, age, attempt):
    db.execute("INSERT OR REPLACE INTO pending_detail VALUES (?,?,?,?,?,?)",
               (item.item_id, age, attempt, clean_text(item.title, 180),
                clean_text(item.code, 80), item.created_at.isoformat()))


def run(db, args, today):
    progress = db.execute("SELECT checked_through FROM progress").fetchone()
    first_day = date.fromisoformat(progress[0]) + timedelta(days=1) if progress else today
    if args.fixture or ((args.dry_run or args.run_now) and first_day > today):
        first_day = today
    previous = pending_rows(db)
    if previous:
        print(f"另有 {len(previous)} 条历史提醒待核实，仅跳过对应商品的同一档提醒。")
    if first_day > today:
        print("今天的商品已巡检")
        return

    mention, webhook = delivery_settings(args.settings, args.dry_run)
    if not args.dry_run and not progress:
        with db:
            db.execute("INSERT INTO progress VALUES (?)", ((today - timedelta(days=1)).isoformat(),))

    # A long interruption must not drop the oldest missed 15-day milestones.
    oldest = min(today - timedelta(days=MAX_PRODUCT_AGE_DAYS),
                 first_day - timedelta(days=max(MILESTONES) + REMINDER_DELAY_DAYS))
    products = read_products(oldest, args.fixture)
    recorded = set(db.execute("SELECT item_id, age FROM delivery"))
    groups = due_groups(products, first_day, today, recorded)
    if previous and not args.dry_run:
        by_id = {item.item_id: item for item in products}
        with db:
            for row in previous:
                item = by_id.get(row["item_id"])
                if item and not row["created_at"]:
                    save_details(db, item, row["age"], row["attempt"])

    unconfirmed = 0
    rejected = []
    notice_unknown = False
    if not groups:
        content = empty_message(today, len(products), mention)
        if previous:
            content += f"\n另有 {len(previous)} 条提醒待核实，请在工具箱中对照群消息处理。"
        if args.dry_run:
            print(content, end="\n\n")
        else:
            notice_unknown = not send_empty_notice(db, webhook, today, content)

    for (send_day, age), items in groups:
        batches = [items[i:i + 10] for i in range(0, len(items), 10)]
        for part, batch in enumerate(batches, 1):
            content = message(send_day, age, batch, mention, part, len(batches))
            if args.dry_run:
                print(content, end="\n\n")
                continue
            keys = [(item.item_id, age) for item in batch]
            with db:
                for item in batch:
                    db.execute("INSERT INTO delivery VALUES (?, ?, ?, 'sending')",
                               (item.item_id, age, send_day.isoformat()))
                    save_details(db, item, age, uuid4().hex)
            try:
                send_webhook(webhook, content)
            except WebhookRejected as error:
                # Definite rejection allows retry. Keep scanning other batches.
                finish_batch(db, keys, rejected=True)
                rejected.append(str(error))
            except RuntimeError:
                # No acknowledgement: quarantine just these keys, never resend on a timer.
                unconfirmed += len(batch)
            else:
                finish_batch(db, keys)
            sleep(0.25)

    if rejected:
        raise RuntimeError(f"{rejected[0]}，共 {len(rejected)} 批被拒，已保留巡检进度。"
                           f"另有 {unconfirmed + len(previous)} 条提醒待核实。")
    if not args.dry_run:
        with db:
            if not notice_unknown:
                db.execute("DELETE FROM empty_notice_pending WHERE notice_day = ?", (today.isoformat(),))
            if not progress or progress[0] < today.isoformat():
                db.execute("DELETE FROM progress")
                db.execute("INSERT INTO progress VALUES (?)", (today.isoformat(),))
        if notice_unknown:
            print("今日巡检通知发送结果未知，请核对飞书群，当天不重复发送此通知。")
        elif unconfirmed:
            print(f"本次有 {unconfirmed} 条提醒发送结果未知，已列入待核实，不会自动重发。")
        else:
            print("已发送本次巡检结果到飞书")
    print(f"{first_day} 至 {today}，商品 {len(products)} 件，到期提醒 {sum(len(items) for _, items in groups)} 条")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dry-run", action="store_true", help="预览，跳过飞书发送和巡检进度更新")
    parser.add_argument("--run-now", action="store_true", help="手动巡检，即使今天已经巡检")
    parser.add_argument("--fixture", type=Path, help="从本地 JSON 验证提醒规则，只能用于预览")
    parser.add_argument("--date", type=date.fromisoformat, help="预览指定日期，仅接受测试数据")
    parser.add_argument("--settings-stdin", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--review", choices=["list", "confirm", "resend"], help="查看待核实、确认已收到或补发一条提醒")
    args = parser.parse_args()
    if args.review and (args.fixture or args.date or args.dry_run or args.run_now):
        parser.error("核实操作不能同时执行巡检")
    if args.review in ("confirm", "resend") and not args.settings_stdin:
        parser.error("核实操作需要提供所选记录")
    if (args.fixture and not args.dry_run) or (args.date and not args.fixture):
        parser.error("指定测试数据时须启用 --dry-run，指定日期时须提供测试数据")

    try:
        if args.review == "list":
            print(json.dumps(list_pending(), ensure_ascii=False))
            return 0
        LOCAL.mkdir(mode=0o700, parents=True, exist_ok=True)
        today = args.date or datetime.now(BEIJING).date()
        args.settings = json.load(sys.stdin) if args.settings_stdin else {}
        if not isinstance(args.settings, dict) or any(
            value is not None and not isinstance(value, str) for value in args.settings.values()
        ):
            raise ValueError("提醒配置格式不正确")
        with (LOCAL / "run.lock").open("a+b") as lock:
            try:
                lock_run(lock)
            except OSError as error:
                raise RuntimeError("已有淘宝巡检在运行，请稍后重试") from error
            db = open_ledger()
            try:
                if args.review:
                    print(resolve_pending(db, args.review, args.settings))
                else:
                    run(db, args, today)
            finally:
                db.close()
    except (RuntimeError, ValueError, OSError, sqlite3.Error) as error:
        print(str(error), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
