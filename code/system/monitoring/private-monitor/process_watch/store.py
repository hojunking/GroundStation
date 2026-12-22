"""SQLite stores process identities and a durable notification outbox."""
import json
import sqlite3
import threading
from pathlib import Path


class EventStore:
    def __init__(self, path):
        path = Path(path)
        path.parent.mkdir(parents=True, exist_ok=True)
        self.lock = threading.RLock()
        self.db = sqlite3.connect(path, check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("PRAGMA synchronous=NORMAL")
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS processes (
                identity TEXT PRIMARY KEY, server TEXT NOT NULL, pid TEXT NOT NULL,
                boot_id TEXT NOT NULL, start_ticks TEXT NOT NULL, process TEXT NOT NULL,
                first_seen REAL NOT NULL, last_seen REAL NOT NULL,
                missing_count INTEGER NOT NULL DEFAULT 0, first_missing REAL,
                active INTEGER NOT NULL DEFAULT 1
            );
            CREATE INDEX IF NOT EXISTS active_processes ON processes(server, active);
            CREATE TABLE IF NOT EXISTS server_samples(server TEXT PRIMARY KEY, observed_at REAL);
            CREATE TABLE IF NOT EXISTS case_transitions (
                predecessor TEXT PRIMARY KEY, successor TEXT NOT NULL UNIQUE,
                server TEXT NOT NULL, observed_at REAL NOT NULL,
                basis TEXT NOT NULL DEFAULT 'user_entrypoint_gpu'
            );
            CREATE TABLE IF NOT EXISTS events (
                id TEXT PRIMARY KEY, created_at REAL NOT NULL, report TEXT NOT NULL,
                delivery TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
                next_attempt REAL NOT NULL DEFAULT 0, delivery_error TEXT NOT NULL DEFAULT ''
            );
        """)
        # Never treat a monitoring interruption as consecutive missing observations.
        self.db.execute("UPDATE processes SET missing_count=0, first_missing=NULL WHERE active=1")
        # A crash during a send may have delivered it. Do not send it twice automatically.
        self.db.execute("UPDATE events SET delivery='unknown', delivery_error='전송 중 프로그램 종료: 수신 여부 확인 필요' WHERE delivery='sending'")
        self.db.commit()

    def tracked_pids(self, server):
        with self.lock:
            return [row[0] for row in self.db.execute("SELECT DISTINCT pid FROM processes WHERE server=? AND active=1", (server,))]

    def recent(self, limit=50):
        with self.lock:
            rows = self.db.execute("SELECT * FROM events ORDER BY created_at DESC LIMIT ?", (max(1, min(limit, 200)),)).fetchall()
            return [dict(json.loads(row["report"]), delivery=row["delivery"], delivery_error=row["delivery_error"]) for row in rows]

    def claim(self, now):
        with self.lock, self.db:
            row = self.db.execute("SELECT * FROM events WHERE delivery='pending' AND next_attempt<=? ORDER BY created_at LIMIT 1", (now,)).fetchone()
            if row is None:
                return None
            changed = self.db.execute("UPDATE events SET delivery='sending', attempts=attempts+1 WHERE id=? AND delivery='pending'", (row["id"],)).rowcount
            return dict(row) if changed else None

    def delivery_result(self, event_id, state, error="", next_attempt=0):
        with self.lock, self.db:
            self.db.execute("UPDATE events SET delivery=?, delivery_error=?, next_attempt=? WHERE id=?",
                            (state, error, next_attempt, event_id))

    def close(self):
        with self.lock:
            self.db.close()
