"""Reuse native OpenSSH connections without changing SSH config/auth semantics."""
import queue
import subprocess
import threading
import time
import uuid


class SSHSession:
    def __init__(self):
        self.lock = threading.Lock()
        self.process = None
        self.readers = []
        self.started = 0

    @staticmethod
    def _read(stream, name, messages):
        try:
            for line in iter(stream.readline, b""):
                messages.put((name, line))
        finally:
            messages.put((name, None))

    def _close(self):
        if self.process is None:
            return
        process, self.process = self.process, None
        if process.poll() is None:
            process.kill()
        process.wait(timeout=3)
        for reader in self.readers:
            reader.join(timeout=3)
        for stream in (process.stdin, process.stdout, process.stderr):
            stream.close()
        self.readers = []

    def close(self):
        with self.lock:
            self._close()

    def execute(self, args, script, timeout):
        with self.lock:
            # Periodic renewal also picks up SSH Include/identity file changes.
            if self.process is not None and (self.process.poll() is not None or time.monotonic() - self.started >= 300):
                self._close()
            if self.process is None:
                self.messages = queue.Queue()
                self.process = subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                                stderr=subprocess.PIPE,
                                                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
                self.started = time.monotonic()
                for name, stream in (("out", self.process.stdout), ("err", self.process.stderr)):
                    thread = threading.Thread(target=self._read, args=(stream, name, self.messages), daemon=True)
                    thread.start()
                    self.readers.append(thread)
            marker = ("__MONITOR_END_" + uuid.uuid4().hex).encode()
            # Each sample runs in a subshell: exit/variables cannot leak to the next.
            framed = b"(\n" + script + b"\n)\nprintf '\\n%s\\n' " + marker + b"\nprintf '\\n%s\\n' " + marker + b" >&2\n"
            output = {"out": [], "err": []}
            done = set()
            deadline = time.monotonic() + timeout
            try:
                self.process.stdin.write(framed)
                self.process.stdin.flush()
                while len(done) != 2:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise queue.Empty
                    name, line = self.messages.get(timeout=remaining)
                    if line is None:
                        detail = b"".join(output["err"]).decode("utf-8", errors="replace").strip()
                        raise OSError(detail or "SSH connection closed before collection completed")
                    if line.strip() == marker:
                        done.add(name)
                    else:
                        output[name].append(line)
                return subprocess.CompletedProcess(args, 0, b"".join(output["out"]), b"".join(output["err"]))
            except queue.Empty:
                self._close()
                raise subprocess.TimeoutExpired(args, timeout) from None
            except (OSError, ValueError):
                self._close()
                raise


class SSHSessionPool:
    def __init__(self):
        self.lock = threading.Lock()
        self.sessions = {}

    def get(self, key):
        with self.lock:
            return self.sessions.setdefault(key, SSHSession())

    def close(self):
        with self.lock:
            sessions, self.sessions = self.sessions, {}
        for session in sessions.values():
            session.close()

    def discard(self, key):
        with self.lock:
            session = self.sessions.pop(key, None)
        if session:
            session.close()
