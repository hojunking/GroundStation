"""Detect actual OS process termination, not just loss of GPU allocation."""
import hashlib
import json

from .reports import build_report, redact_command
from .continuity import same_work


class ProcessDetector:
    def __init__(self, store, confirmations=3, max_sample_gap=20, notifications_enabled=False, grace_seconds=60):
        self.store = store
        self.confirmations = max(2, confirmations)
        self.max_sample_gap = max_sample_gap
        self.notifications_enabled = notifications_enabled
        self.grace_seconds = max(0, float(grace_seconds))

    def observe(self, server, snapshot):
        checks = snapshot.get("process_observation", {})
        observed_at = snapshot.get("gpu_updated_at")
        with self.store.lock, self.store.db:
            db = self.store.db
            if not snapshot.get("online") or snapshot.get("error") or not checks.get("valid") or not observed_at:
                db.execute("UPDATE processes SET missing_count=0, first_missing=NULL WHERE server=? AND active=1", (server,))
                return []
            previous = db.execute("SELECT observed_at FROM server_samples WHERE server=?", (server,)).fetchone()
            if previous and observed_at <= previous[0]:
                return []
            if previous and observed_at - previous[0] > self.max_sample_gap:
                db.execute("UPDATE processes SET missing_count=0, first_missing=NULL WHERE server=? AND active=1", (server,))
            db.execute("INSERT OR REPLACE INTO server_samples VALUES (?,?)", (server, observed_at))
            boot_id = checks["boot_id"]
            gpu_processes = {}
            for gpu in snapshot.get("gpus", []):
                for process in gpu.get("processes", []):
                    pid = str(process["pid"])
                    item = gpu_processes.setdefault(pid, dict(process, gpus=[], gpu_uuids=[], gpu_memory_mib=0))
                    if "cmd" in item:
                        item["cmd"] = redact_command(item["cmd"])
                    label = f"{gpu.get('index', '?')}: {gpu.get('name', '?')}"
                    if gpu.get("uuid") and gpu["uuid"] not in item["gpu_uuids"]:
                        item["gpu_uuids"].append(gpu["uuid"])
                    if label not in item["gpus"]:
                        item["gpus"].append(label)
                        try:
                            item["gpu_memory_mib"] += float(process.get("used_memory", 0))
                        except (ValueError, TypeError):
                            pass
            current_identities = set()
            for pid, process in gpu_processes.items():
                check = checks["checks"].get(pid, {})
                if not str(check.get("start_ticks", "")).isdigit() or check.get("state") in ("missing", "unknown", "Z", "X"):
                    continue
                identity = hashlib.sha256(json.dumps([server, boot_id, pid, check["start_ticks"]]).encode()).hexdigest()[:24]
                current_identities.add(identity)
                db.execute("""INSERT INTO processes(identity,server,pid,boot_id,start_ticks,process,first_seen,last_seen)
                    VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(identity) DO UPDATE SET process=excluded.process,
                    last_seen=excluded.last_seen,missing_count=0,first_missing=NULL""",
                    (identity, server, pid, boot_id, check["start_ticks"], json.dumps(process), observed_at, observed_at))
            events = []
            rows = db.execute("SELECT * FROM processes WHERE server=? AND active=1 ORDER BY first_seen,identity", (server,)).fetchall()
            claimed = {row[0] for row in db.execute("SELECT successor FROM case_transitions WHERE server=?", (server,))}
            for row in rows:
                record = dict(row)
                check = checks["checks"].get(record["pid"])
                reason = None
                if record["boot_id"] != boot_id:
                    reason = "server_restarted"
                elif check is None or check["state"] == "unknown":
                    db.execute("UPDATE processes SET missing_count=0,first_missing=NULL WHERE identity=?", (record["identity"],))
                    continue
                elif check["state"] == "missing":
                    reason = "missing"
                elif check["start_ticks"] != record["start_ticks"]:
                    reason = "pid_reused"
                elif check["state"] in ("Z", "X"):
                    reason = "zombie"
                if reason is None:
                    # GPU-visible identities were already refreshed by the upsert.
                    if record["identity"] not in current_identities:
                        db.execute("UPDATE processes SET last_seen=?,missing_count=0,first_missing=NULL WHERE identity=?", (observed_at, record["identity"]))
                    continue
                record["missing_count"] += 1
                record["first_missing"] = record["first_missing"] or observed_at
                db.execute("UPDATE processes SET missing_count=?,first_missing=? WHERE identity=?", (record["missing_count"], record["first_missing"], record["identity"]))
                record["process"] = json.loads(record["process"])
                replacement = None
                if self.grace_seconds > 0 and reason != "server_restarted":
                    for candidate in rows:
                        if (candidate["identity"] == record["identity"] or candidate["identity"] not in current_identities
                                or candidate["identity"] in claimed or candidate["boot_id"] != record["boot_id"]
                                or candidate["first_seen"] <= record["last_seen"]
                                or int(candidate["start_ticks"]) <= int(record["start_ticks"])
                                or candidate["first_seen"] > record["first_missing"] + self.grace_seconds):
                            continue
                        if same_work(record["process"], json.loads(candidate["process"])):
                            replacement = candidate["identity"]
                            break
                if replacement:
                    db.execute("INSERT INTO case_transitions(predecessor,successor,server,observed_at) VALUES (?,?,?,?)",
                               (record["identity"], replacement, server, observed_at))
                    claimed.add(replacement)
                    db.execute("UPDATE processes SET active=0 WHERE identity=?", (record["identity"],))
                    continue
                if (record["missing_count"] < self.confirmations
                        or observed_at - record["first_missing"] < self.grace_seconds):
                    continue
                report = build_report(record, observed_at, reason)
                report["grace_seconds"] = self.grace_seconds
                inserted = db.execute("INSERT OR IGNORE INTO events(id,created_at,report,delivery) VALUES (?,?,?,?)",
                    (report["event_id"], observed_at, json.dumps(report, ensure_ascii=False), "pending" if self.notifications_enabled else "disabled")).rowcount
                db.execute("UPDATE processes SET active=0 WHERE identity=?", (record["identity"],))
                if inserted:
                    events.append(report)
            return events
