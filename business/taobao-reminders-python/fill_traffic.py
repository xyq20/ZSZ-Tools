#!/usr/bin/env python3
"""用千牛登录生意参谋，给共享新品表到期款号补录近 7 天、30 天流量。"""
import argparse
from contextlib import ExitStack, closing
from datetime import datetime, timedelta
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import sys
from zipfile import BadZipFile

sys.path.insert(0, str(Path(__file__).resolve().parent))

from openpyxl import load_workbook
from playwright.sync_api import Error as PlaywrightError

import sycm
from remind import BEIJING, LOCAL, lock_run
from traffic_book import DEFAULT_BOOK, FIRST_DUE_DAY, patch, targets, write_back
from traffic_state import State


def collect(tasks, end, state, offline):
    edits = {}
    page = None
    with ExitStack() as stack:
        for task in sorted(tasks, key=lambda t: (t.listed, -t.days), reverse=True):
            label = f"{task.sheet} 第{task.row}行 {task.code} {task.name}"
            ident = (str(end), task.code, task.name)
            entry = state.get(ident)
            if entry is None and not offline:
                if page is None:
                    page = stack.enter_context(sycm.open_shop(state))
                hits = sycm.search(page, task.name, end, state)
                item_id = sycm.match_product(hits, task.code, task.name)
                entry = {"id": item_id}
                state.put(ident, entry)
            if entry is None or not entry["id"]:
                print(label, "未采集" if entry is None else "无唯一匹配，跳过")
                continue
            key = (str(end), entry["id"], task.days)
            cells = state.get(key)
            if cells is None and not offline:
                if page is None:
                    page = stack.enter_context(sycm.open_shop(state))
                cells = sycm.traffic(page, entry["id"], task.days, end, state)
                state.put(key, cells)
            update = {col: cells[col] for col in task.blanks if cells and col in cells}
            print(label, f"近{task.days}天 ID {entry['id']} 可填 {len(update)}/{len(task.blanks)} 格", flush=True)
            if update:
                edits.setdefault(task.sheet, {})[task.row] = update
    return edits


def run(args, state, folder):
    original = args.book.read_bytes()
    book = load_workbook(BytesIO(original))
    today = datetime.now(BEIJING).date()
    tasks = list(targets(book, today))
    print(f"北京时间 {today}，只处理应填日在 {FIRST_DUE_DAY} 及以后的款，到期且有空格 {len(tasks)} 行。")
    if getattr(args, "plan", False):
        for task in tasks:
            print(f"{task.sheet} 第{task.row}行 {task.code} {task.name} · 近{task.days}天 · 空{len(task.blanks)}格")
        print("仅检查表格，未访问生意参谋，未写入。")
        return
    expected = getattr(args, "expected", None)
    if not tasks:
        if expected:
            raise ValueError("已无待填项目，请重新预览")
        print("无需采集，原表未改动")
        return
    print("7 天表用近 7 天，15 天表用近 30 天，均截至昨日。")
    if args.resume:
        state.resume()
    edits = collect(tasks, today - timedelta(days=1), state, args.offline)
    if not edits:
        if expected:
            raise ValueError("可写入的数据已变化，请重新预览")
        print("没有可补录的指标，原表未改动")
        return
    total = sum(len(row) for tab in edits.values() for row in tab.values())
    rows = sum(map(len, edits.values()))
    missing = sum(len(task.blanks) for task in tasks) - total
    print(f"共 {rows} 行，{total} 个空格，另有 {missing} 格未取得有效数据。")
    # 工具箱确认后只采用预览当天、相同原表和相同缓存产生的改动。
    digest = sha256(original)
    digest.update(json.dumps([str(today), edits], sort_keys=True).encode())
    token = digest.hexdigest()
    if expected and expected != token:
        raise ValueError("日期、工作簿或采集数据已变化，请重新预览")
    output = patch(original, book, edits)
    if args.apply:
        if today != datetime.now(BEIJING).date():
            raise RuntimeError("已跨北京时间零点，未写入共享表")
        write_back(args.book, original, output, folder)
        print("写回并回读成功", args.book)
    else:
        preview = folder / f"淘宝新品数据-预览-{datetime.now(BEIJING):%Y%m%d-%H%M%S-%f}.xlsx"
        preview.write_bytes(output)
        print("本地预览", preview)
        print("仅预览，未写入共享表")
        return dict(token=token, preview=preview.name, rows=rows, total=total, missing=missing)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--book", type=Path, default=DEFAULT_BOOK, help="指定新品表路径")
    parser.add_argument("--apply", action="store_true", help="备份并写回共享表，默认只生成预览")
    parser.add_argument("--toolbox", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--expected", help=argparse.SUPPRESS)
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--plan", action="store_true", help="仅检查到期款，不打开浏览器")
    group.add_argument("--offline", action="store_true", help="只用今日缓存，不打开浏览器")
    group.add_argument("--resume", action="store_true", help="确认平台限制解除后，恢复采集")
    args = parser.parse_args()
    if args.toolbox and args.apply and not (args.offline and args.expected):
        parser.error("请先完成采集预览，再确认写入")
    if args.plan and args.apply:
        parser.error("检查到期款时不能写回")
    folder = LOCAL / "traffic"
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    try:
        with (folder / "traffic.lock").open("a+b") as lock:
            try:
                lock_run(lock)
            except OSError as exc:
                raise RuntimeError("已有补表任务运行中") from exc
            with closing(State(folder / "traffic.sqlite3")) as state:
                result = run(args, state, folder)
                if args.toolbox:
                    print(json.dumps(result or {}, ensure_ascii=False))
    except PlaywrightError:
        sys.exit("独立 Chrome 已关闭、登录未完成或页面无法访问，已停止采集")
    except sycm.Restricted as exc:
        sys.exit("采集已暂停。请确认生意参谋已恢复正常后再点「恢复采集」。" if args.toolbox else str(exc))
    except FileNotFoundError:
        sys.exit("找不到工作簿或运行文件，请检查共享盘连接和表格路径")
    except BadZipFile:
        sys.exit("无法读取工作簿，请确认文件为完整、未加密的 xlsx")
    except (ValueError, OSError, RuntimeError) as exc:
        sys.exit(str(exc))


if __name__ == "__main__":
    main()
