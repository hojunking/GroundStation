"""Sustained GPU inactivity from fresh samples, regardless of resident processes."""
import math
import threading
import time


class GpuIdleTracker:
    def __init__(self, seconds=60, max_sample_gap=8):
        self.seconds = float(seconds)
        self.max_sample_gap = float(max_sample_gap)
        if not math.isfinite(self.seconds) or self.seconds <= 0:
            raise ValueError("gpu_idle_seconds must be positive and finite")
        self.states = {}
        self.lock = threading.Lock()

    def observe(self, server, snapshot, now=None):
        now = time.time() if now is None else now
        snapshot.update(gpu_idle=False, gpu_zero_seconds=0, gpu_no_process_seconds=0,
                        gpu_idle_reason=None, gpu_idle_for_seconds=0, gpu_idle_seconds=self.seconds)
        gpus = snapshot.get("gpus", [])
        try:
            timestamp = float(snapshot.get("gpu_updated_at"))
            utils = [float(g["util"]) for g in gpus]
            valid_utils = bool(gpus) and all(math.isfinite(u) and 0 <= u <= 100 for u in utils)
            valid_utils = valid_utils and all(not isinstance(g.get("util"), bool) for g in gpus)
            zero = valid_utils and all(u == 0 for u in utils)
            valid = (snapshot.get("online") and not snapshot.get("loading")
                     and not snapshot.get("error") and math.isfinite(timestamp)
                     and valid_utils
                     and 0 <= now - timestamp <= self.max_sample_gap)
        except (TypeError, ValueError, KeyError):
            valid, zero = False, False
        identity = (snapshot.get("host"), snapshot.get("process_observation", {}).get("boot_id"),
                    tuple(sorted(str(g.get("uuid", g.get("index"))) for g in gpus)))
        no_process = (bool(gpus) and snapshot.get("process_observation", {}).get("valid") is True
                      and all(isinstance(g.get("processes"), list) and not g["processes"] for g in gpus))
        with self.lock:
            if not valid or not (zero or no_process):
                self.states.pop(server, None)
                return
            previous = self.states.get(server)
            if (previous is None or previous[3] != identity
                    or not 0 <= timestamp - previous[2] <= self.max_sample_gap):
                previous = (None, None, timestamp, identity)
            zero_since = (previous[0] if previous[0] is not None else timestamp) if zero else None
            empty_since = (previous[1] if previous[1] is not None else timestamp) if no_process else None
            self.states[server] = (zero_since, empty_since, timestamp, identity)
            # Re-reading a cached sample must never advance the timer.
            zero_duration = max(0, timestamp - zero_since) if zero_since is not None else 0
            empty_duration = max(0, timestamp - empty_since) if empty_since is not None else 0
            reason = ("no_compute_processes" if empty_duration >= self.seconds else
                      "zero_utilization" if zero_duration >= self.seconds else None)
            duration = empty_duration if reason == "no_compute_processes" else zero_duration
            snapshot.update(gpu_idle=reason is not None, gpu_idle_reason=reason,
                            gpu_idle_for_seconds=int(duration), gpu_zero_seconds=int(zero_duration),
                            gpu_no_process_seconds=int(empty_duration))
