"""生意参谋补表的本地请求记录、限速与断点。调用者持有 traffic.lock。"""
from datetime import datetime
import json
import sqlite3
import time

from remind import BEIJING


# 仅用于本工具主动发起的查询。按账户合并搜索、翻页、流量和入口访问。
MIN_GAP = 20
WINDOW = 300
MAX_REQUESTS = 10


class Restricted(RuntimeError):
    pass


def delay(starts, now):
    if not starts:
        return 0
    ready = starts[-1] + MIN_GAP
    if len(starts) >= MAX_REQUESTS:
        ready = max(ready, starts[-MAX_REQUESTS] + WINDOW)
    return max(0, ready - now)


class State:
    def __init__(self, path):
        self.db = sqlite3.connect(path)
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS calls(start REAL, kind TEXT, result TEXT);
            CREATE TABLE IF NOT EXISTS cache(key TEXT PRIMARY KEY, value TEXT);
            CREATE TABLE IF NOT EXISTS pause(reason TEXT);
        """)

    def pause(self, reason):
        with self.db:
            self.db.execute("INSERT INTO pause VALUES (?)", (reason,))

    def resume(self):
        with self.db:
            self.db.execute("DELETE FROM pause")

    def check(self):
        row = self.db.execute("SELECT reason FROM pause LIMIT 1").fetchone()
        if row:
            raise Restricted(f"{row[0]}。采集已暂停，请确认平台恢复正常后用 --resume 继续")

    def request(self, kind, action):
        self.check()
        starts = [r[0] for r in self.db.execute(
            "SELECT start FROM calls ORDER BY start DESC LIMIT ?", (MAX_REQUESTS,))][::-1]
        while True:
            wait = delay(starts, time.time())
            if not wait:
                break
            print(f"限速等待 {wait:.0f} 秒", flush=True)
            time.sleep(wait)
        with self.db:
            key = self.db.execute("INSERT INTO calls VALUES (?, ?, '运行中')", (time.time(), kind)).lastrowid
        print(f"{datetime.now(BEIJING):%Y-%m-%d %H:%M:%S} 北京时间 · {kind}", flush=True)
        result = "中断"
        try:
            data = action()
            result = "成功"
            return data
        except Restricted as exc:
            result = "受限"
            self.pause(str(exc))
            raise
        finally:
            with self.db:
                self.db.execute("UPDATE calls SET result=? WHERE rowid=?", (result, key))

    def get(self, key):
        row = self.db.execute("SELECT value FROM cache WHERE key=?", (json.dumps(key),)).fetchone()
        return json.loads(row[0]) if row else None

    def put(self, key, value):
        with self.db:
            self.db.execute("INSERT OR REPLACE INTO cache VALUES (?,?)",
                            (json.dumps(key), json.dumps(value, ensure_ascii=False)))

    def close(self):
        self.db.close()
