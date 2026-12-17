"""Request log in SQLite (data/requests.db): one row per model call."""

from __future__ import annotations

import csv
import io
import sqlite3
import threading
import time

from . import config

DB = config.DATA / "requests.db"
COLUMNS = ["ts", "path", "source", "ip", "status", "stream", "prompt_tokens",
           "completion_tokens", "duration_ms", "tps", "vram_mb", "vram_delta_mb",
           "ram_mb", "ram_delta_mb", "error"]
# vram_mb: peak GPU memory in use during the request; ram_mb: peak RAM of the model process.
# *_delta_mb: how much each grew from the start of the request to its peak.
ADDED = {"vram_delta_mb": "INTEGER", "ram_mb": "INTEGER", "ram_delta_mb": "INTEGER"}
_lock = threading.Lock()


def _conn() -> sqlite3.Connection:
    return sqlite3.connect(DB, timeout=10)


def init() -> None:
    config.DATA.mkdir(parents=True, exist_ok=True)
    with _lock, _conn() as c:
        c.execute("""CREATE TABLE IF NOT EXISTS requests (
            id INTEGER PRIMARY KEY,
            ts REAL, path TEXT, source TEXT, ip TEXT, status INTEGER, stream INTEGER,
            prompt_tokens INTEGER, completion_tokens INTEGER, duration_ms INTEGER,
            tps REAL, vram_mb INTEGER, error TEXT)""")
        c.execute("CREATE INDEX IF NOT EXISTS idx_requests_ts ON requests(ts)")
        have = {r[1] for r in c.execute("PRAGMA table_info(requests)")}
        for name, kind in ADDED.items():  # logs made before these columns existed
            if name not in have:
                c.execute(f"ALTER TABLE requests ADD COLUMN {name} {kind}")


def record(row: dict) -> None:
    with _lock, _conn() as c:
        c.execute(f"INSERT INTO requests ({','.join(COLUMNS)}) VALUES ({','.join('?' * len(COLUMNS))})",
                  [row.get(k) for k in COLUMNS])


def _local_midnight(now: float) -> float:
    t = time.localtime(now)
    return time.mktime((t.tm_year, t.tm_mon, t.tm_mday, 0, 0, 0, 0, 0, -1))


def _hour_start(now: float) -> float:
    t = time.localtime(now)
    return time.mktime((t.tm_year, t.tm_mon, t.tm_mday, t.tm_hour, 0, 0, 0, 0, -1))


def summary() -> dict:
    now = time.time()
    midnight = _local_midnight(now)
    first = _hour_start(now) - 23 * 3600  # 24 hourly buckets, the last one is the current hour
    with _lock, _conn() as c:
        q = lambda sql, *a: c.execute(sql, a).fetchone()  # noqa: E731
        total = q("SELECT COUNT(*) FROM requests")[0]
        today, tokens_today = q("SELECT COUNT(*), COALESCE(SUM(COALESCE(prompt_tokens,0)+COALESCE(completion_tokens,0)),0) "
                                "FROM requests WHERE ts >= ?", midnight)
        last_hour = q("SELECT COUNT(*) FROM requests WHERE ts >= ?", now - 3600)[0]
        n24, err24, avg_ms = q("SELECT COUNT(*), COALESCE(SUM(status >= 400),0), AVG(CASE WHEN status < 400 THEN duration_ms END) "
                               "FROM requests WHERE ts >= ?", now - 86400)
        avg_tps = q("SELECT AVG(tps) FROM requests WHERE ts >= ? AND tps > 0", now - 86400)[0]
        peak_vram, peak_ram = q("SELECT MAX(vram_mb), MAX(ram_mb) FROM requests WHERE ts >= ?", now - 86400)
        rows = c.execute("SELECT CAST((ts - ?) / 3600 AS INTEGER) AS b, COUNT(*), SUM(status >= 400) "
                         "FROM requests WHERE ts >= ? GROUP BY b", (first, first)).fetchall()
    buckets = [{"start": first + i * 3600, "count": 0, "errors": 0} for i in range(24)]
    for b, n, e in rows:
        if 0 <= b < 24:
            buckets[b]["count"], buckets[b]["errors"] = n, e or 0
    return {"total": total, "today": today, "last_hour": last_hour, "tokens_today": tokens_today,
            "requests_24h": n24, "errors_24h": err24,
            "avg_ms_24h": round(avg_ms) if avg_ms else None,
            "avg_tps_24h": round(avg_tps, 1) if avg_tps else None,
            "peak_vram_24h": peak_vram, "peak_ram_24h": peak_ram,
            "hourly": buckets}


def recent(limit: int = 100) -> list[dict]:
    with _lock, _conn() as c:
        c.row_factory = sqlite3.Row
        rows = c.execute(f"SELECT id, {','.join(COLUMNS)} FROM requests ORDER BY ts DESC LIMIT ?", (limit,)).fetchall()
    return [dict(r) for r in rows]


def export_csv() -> str:
    with _lock, _conn() as c:
        rows = c.execute(f"SELECT {','.join(COLUMNS)} FROM requests ORDER BY ts").fetchall()
    out = io.StringIO()
    w = csv.writer(out)
    w.writerow(["date_time"] + COLUMNS[1:])
    for r in rows:
        w.writerow([time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(r[0]))] + list(r[1:]))
    return out.getvalue()


def clear() -> None:
    with _lock, _conn() as c:
        c.execute("DELETE FROM requests")
