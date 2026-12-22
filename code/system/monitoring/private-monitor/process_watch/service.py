"""Background lifecycle and orchestration, independent of browser requests."""
import json
import logging
import threading
import time
from pathlib import Path

from .detector import ProcessDetector
from .idle import GpuIdleTracker
from .store import EventStore

log = logging.getLogger(__name__)


class _DisabledNotifier:
    enabled = False

    def __init__(self, config):
        self.status = config.get("setup_status", "채팅 알림 미연결 · 로컬 보고서 저장")


class WatchService:
    def __init__(self, base_dir, poll):
        self.config = json.loads((Path(base_dir) / "monitoring.json").read_text(encoding="utf-8"))
        notifications = self.config.get("notifications", {})
        if notifications.get("enabled"):
            try:
                from .notifier import KnowledgeNotifier, deliver_one
                from .oauth import access_token  # Check the adapter before starting background work.
            except ImportError as exc:
                raise RuntimeError("notifications.enabled 설정을 켜려면 process_watch의 notifier.py와 oauth.py가 필요합니다.") from exc
            self.notifier = KnowledgeNotifier(notifications)
            self._deliver_one = deliver_one
        else:
            self.notifier = _DisabledNotifier(notifications)
        self.data_dir = Path(base_dir) / self.config.get("data_directory", ".data")
        self.store = EventStore(self.data_dir / "process-monitor.sqlite3")
        self.detector = ProcessDetector(self.store, self.config.get("confirmations", 3),
                                       self.config.get("max_sample_gap_seconds", 20), self.notifier.enabled,
                                       grace_seconds=self.config.get("exit_grace_seconds", 60))
        self.poll = poll
        self.idle = GpuIdleTracker(self.config.get("gpu_idle_seconds", 60))
        self.snapshots = []
        self.last_tick = None
        self.error = ""
        self.report_errors = {}
        self._errors_lock = threading.Lock()
        self.stop_event = threading.Event()
        self.threads = []
        self.export_cursor = 0

    def start(self):
        for name, target in (("watch-collector", self._collect_loop), ("watch-reports", self._report_loop)):
            thread = threading.Thread(name=name, target=target, daemon=True)
            self.threads.append(thread)
            thread.start()

    def observe(self, server, snapshot):
        try:
            self.idle.observe(server, snapshot)
            self.detector.observe(server, snapshot)
            gpu_pids = {str(p["pid"]) for gpu in snapshot.get("gpus", []) for p in gpu.get("processes", [])}
            with self.store.lock:
                active = self.store.db.execute("SELECT pid,missing_count,boot_id,start_ticks FROM processes WHERE server=? AND active=1", (server,)).fetchall()
            observation = snapshot.get("process_observation", {})
            def alive_without_gpu(row):
                check = observation.get("checks", {}).get(row["pid"], {})
                return (row["pid"] not in gpu_pids and snapshot.get("online") and not snapshot.get("error")
                        and observation.get("valid") and row["boot_id"] == observation.get("boot_id")
                        and check.get("start_ticks") == row["start_ticks"]
                        and check.get("state") not in (None, "missing", "unknown", "Z", "X"))
            snapshot["gpu_process_gap"] = sum(row["pid"] not in gpu_pids for row in active)
            snapshot["gpu_gap_alive"] = sum(bool(alive_without_gpu(row)) for row in active)
            snapshot["case_transition_pending"] = sum(row["missing_count"] > 0 for row in active)
            snapshot["exit_grace_seconds"] = self.detector.grace_seconds
            with self._errors_lock:
                self.report_errors.pop(server, None)
        except Exception:
            with self._errors_lock:
                self.report_errors[server] = "종료 감지/기록 실패: 로컬 로그 확인 필요"
            log.exception("Process detection failed for %s", server)

    def _collect_loop(self):
        while not self.stop_event.is_set():
            try:
                self.snapshots = self.poll()
                self.last_tick = time.time()
                self.error = ""
            except Exception:
                self.error = "수집 스케줄러 오류: 로컬 로그 확인 필요"
                log.exception("Background collection failed")
            self.stop_event.wait(0.2)

    def export_reports(self):
        directory = self.data_dir / "reports"
        directory.mkdir(parents=True, exist_ok=True)
        # The database is authoritative. Export missing files again after a crash.
        with self.store.lock:
            rows = self.store.db.execute("SELECT rowid,id,report FROM events WHERE rowid>? ORDER BY rowid LIMIT 100", (self.export_cursor,)).fetchall()
        for row in rows:
            report = json.loads(row["report"])
            for suffix, content in (("json", json.dumps(report, ensure_ascii=False, indent=2)), ("txt", report["message"])):
                target = directory / f"{row['id']}.{suffix}"
                if target.exists():
                    continue
                temporary = target.with_suffix(f".{suffix}.tmp")
                temporary.write_text(content, encoding="utf-8")
                temporary.replace(target)
            self.export_cursor = row["rowid"]

    def _report_loop(self):
        while not self.stop_event.is_set():
            try:
                self.export_reports()
                if self.notifier.enabled:
                    self._deliver_one(self.store, self.notifier, time.time())
                with self._errors_lock:
                    self.report_errors.pop("reports", None)
            except Exception:
                with self._errors_lock:
                    self.report_errors["reports"] = "보고서 저장/전송 오류: 로컬 로그 확인 필요"
                log.exception("Report worker failed")
            self.stop_event.wait(5)

    def health(self):
        with self._errors_lock:
            errors = dict(self.report_errors)
        with self.store.lock:
            active = self.store.db.execute("SELECT COUNT(*) FROM processes WHERE active=1").fetchone()[0]
            deliveries = dict(self.store.db.execute("SELECT delivery,COUNT(*) FROM events GROUP BY delivery").fetchall())
            pending = self.store.db.execute("SELECT COUNT(*) FROM processes WHERE active=1 AND missing_count>0").fetchone()[0]
            transitions = self.store.db.execute("SELECT COUNT(*) FROM case_transitions").fetchone()[0]
        return {"running": bool(self.threads) and all(t.is_alive() for t in self.threads) and not self.stop_event.is_set(),
                "last_tick": self.last_tick, "error": self.error, "report_errors": errors,
                "tracked_processes": active, "confirmations": self.detector.confirmations,
                "exit_grace_seconds": self.detector.grace_seconds, "pending_exits": pending, "case_transitions": transitions,
                "notifications_enabled": self.notifier.enabled,
                "notification_status": self.notifier.status, "deliveries": deliveries}

    def stop(self):
        self.stop_event.set()
        for thread in self.threads:
            thread.join()

    def close(self):
        self.export_reports()
        self.store.close()
