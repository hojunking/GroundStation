import json
import glob
import os
import shlex
import subprocess
import threading
import time
import uuid
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager

import paramiko
from fastapi import FastAPI
from fastapi.responses import HTMLResponse
from process_watch.probe import MARKER, process_check_script, parse_process_checks
from process_watch.service import WatchService
from ssh_transport import SSHSessionPool


BASE_DIR = Path(__file__).resolve().parent
SERVERS_PATH = BASE_DIR / "servers.json"
SSH_CONFIG_PATH = Path(os.environ.get("MONITOR_SSH_CONFIG", "~/.ssh/config")).expanduser()

REFRESH_SECONDS = 2
RESOURCE_REFRESH_SECONDS = 600
RESOURCE_RETRY_SECONDS = 30
SSH_TIMEOUT = 6
MAX_WORKERS = 8

_watch = None


@asynccontextmanager
async def lifespan(app):
    global _watch
    _watch = WatchService(BASE_DIR, status)
    _watch.start()
    try:
        yield
    finally:
        _watch.stop()
        _poll_executor.shutdown(wait=True, cancel_futures=True)
        _ssh_pool.close()
        _watch.close()
        _watch = None


app = FastAPI(lifespan=lifespan)
_server_cache = {}
_server_cache_lock = threading.Lock()
_config_cache = {"servers": None, "expires_at": 0}
_config_lock = threading.Lock()
_poll_lock = threading.Lock()
_poll_executor = ThreadPoolExecutor(max_workers=MAX_WORKERS, thread_name_prefix="monitor")
_poll_jobs = {}
_poll_results = {}
_poll_started = {}
_ssh_pool = SSHSessionPool()


def load_servers():
    # An explicit JSON path opts into the previous, fixed server list.
    if os.environ.get("MONITOR_SERVERS_FILE"):
        with open(Path(os.environ["MONITOR_SERVERS_FILE"]).expanduser(), encoding="utf-8") as f:
            return json.load(f)
    if SSH_CONFIG_PATH.exists():
        servers = []
        for alias in ssh_config_hosts(SSH_CONFIG_PATH):
            server = {"name": alias, "host": alias, "user": "", "ssh_alias": alias}
            try:
                result = subprocess.run(
                    ["ssh", "-F", str(SSH_CONFIG_PATH), "-G", alias],
                    capture_output=True, text=True, encoding="utf-8", errors="replace",
                    timeout=SSH_TIMEOUT, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                )
                if result.returncode:
                    server["config_error"] = result.stderr.strip() or "Cannot resolve SSH configuration"
                else:
                    config = dict(line.split(None, 1) for line in result.stdout.splitlines() if " " in line)
                    # Interactive aliases cannot authenticate during unattended polling.
                    if config.get("pubkeyauthentication") in {"no", "false"}:
                        continue
                    server.update(host=config.get("hostname", alias), user=config.get("user", ""),
                                  port=config.get("port", "22"))
            except (OSError, subprocess.TimeoutExpired) as exc:
                server["config_error"] = str(exc)
            servers.append(server)
        return deduplicate_lan_servers(servers)
    if "MONITOR_SSH_CONFIG" in os.environ:
        raise FileNotFoundError(f"SSH configuration not found: {SSH_CONFIG_PATH}")
    with open(SERVERS_PATH, "r", encoding="utf-8") as f:
        return json.load(f)


def deduplicate_lan_servers(servers):
    """Use the base alias when its -lan alias has the same SSH destination."""
    by_alias = {server["ssh_alias"].casefold(): server for server in servers}
    result = []
    for server in servers:
        alias = server["ssh_alias"].casefold()
        primary = by_alias.get(alias[:-4]) if alias.endswith("-lan") else None
        if primary and not primary.get("config_error") and not server.get("config_error"):
            def destination(item):
                return (item["host"].casefold(), str(item.get("port", "22")), item["user"])
            if destination(primary) == destination(server):
                continue
        result.append(server)
    return result


def ssh_config_hosts(config_path, visited=None):
    """Find explicit aliases; OpenSSH itself resolves options and Host patterns."""
    visited = set() if visited is None else visited
    config_path = Path(config_path).resolve()
    if config_path in visited:
        return []
    visited.add(config_path)
    aliases = []
    with config_path.open(encoding="utf-8-sig") as config:
        for line in config:
            lexer = shlex.shlex(line, posix=True)
            lexer.whitespace_split = True
            lexer.escape = ""
            tokens = list(lexer)
            if not tokens:
                continue
            # OpenSSH accepts both `Host alias` and `Host=alias`.
            first = tokens.pop(0).split("=", 1)
            keyword = first[0].lower()
            if len(first) == 2:
                tokens.insert(0, first[1])
            if tokens and tokens[0] == "=":
                tokens.pop(0)
            if keyword == "host":
                aliases.extend(alias for alias in tokens
                               if alias and not any(char in alias for char in "*?!")
                               and not alias.startswith("-"))
            elif keyword == "include":
                for pattern in tokens:
                    path = Path(pattern).expanduser()
                    if not path.is_absolute():
                        path = Path.home() / ".ssh" / path
                    for included in sorted(glob.glob(str(path))):
                        aliases.extend(ssh_config_hosts(included, visited))
    return list(dict.fromkeys(aliases))


def run_config_ssh_commands(server, commands, timeout, session=None):
    if server.get("config_error"):
        return {}, server["config_error"]
    # One SSH connection per poll, with separate stdout/stderr sections.
    prefix = "__MONITOR_" + uuid.uuid4().hex + "_"
    script = []
    for name, command in commands.items():
        marker = shlex.quote(prefix + name)
        script.extend([f"printf '\\n%s\\n' {marker}",
                       f"printf '\\n%s\\n' {marker} >&2", f"(\n{command}\n)"])
    script.append("exit 0")
    try:
        args = ["ssh", "-F", str(SSH_CONFIG_PATH), "-T",
             "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
             "-o", f"ConnectTimeout={timeout}", "-o", f"ServerAliveInterval={timeout}",
             "-o", "ServerAliveCountMax=1", "-o", "ClearAllForwardings=yes",
             "-o", "RemoteCommand=none", server["ssh_alias"], "sh -s"]
        payload = ("\n".join(script) + "\n").encode("utf-8")
        if session is not None:
            result = session.execute(args, payload, timeout * (len(commands) + 1))
        else:
            result = subprocess.run(args, input=payload, capture_output=True,
                                    timeout=timeout * (len(commands) + 1),
                                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except (OSError, subprocess.TimeoutExpired) as exc:
        return {}, str(exc)
    stdout = result.stdout.decode("utf-8", errors="replace")
    stderr = result.stderr.decode("utf-8", errors="replace")
    if result.returncode:
        return {}, stderr.strip() or f"SSH exited with code {result.returncode}"
    results = {name: {"out": "", "err": ""} for name in commands}
    for stream, field in [(stdout, "out"), (stderr, "err")]:
        for section in stream.split(prefix)[1:]:
            name, _, value = section.partition("\n")
            if name.strip() in results:
                results[name.strip()][field] = value.strip()
    if not all(prefix + name in stdout for name in commands):
        return {}, "SSH connected, but the monitoring commands did not complete"
    return results, None


def resolve_key_path(key_path):
    path = Path(key_path).expanduser()
    if path.is_absolute():
        return path
    return BASE_DIR / path


def run_ssh_commands(server, commands, timeout=SSH_TIMEOUT):
    """
    commands: dict[str, str]
    return:
      {
        "gpu": {"out": "...", "err": "..."},
        ...
      }, connection_error
    """
    if "ssh_alias" in server:
        session = _ssh_pool.get(json.dumps(server, sort_keys=True)) if _watch else None
        return run_config_ssh_commands(server, commands, timeout, session=session)

    key_path = resolve_key_path(server["key"])

    if not key_path.exists():
        return {}, f"SSH key not found: {key_path}"

    client = paramiko.SSHClient()
    client.set_missing_host_key_policy(paramiko.AutoAddPolicy())

    try:
        client.connect(
            hostname=server["host"],
            username=server["user"],
            key_filename=str(key_path),
            timeout=timeout,
            banner_timeout=timeout,
            auth_timeout=timeout,
            look_for_keys=False,
            allow_agent=False,
        )

        results = {}

        for name, command in commands.items():
            try:
                stdin, stdout, stderr = client.exec_command(command, timeout=timeout)
                out = stdout.read().decode("utf-8", errors="replace").strip()
                err = stderr.read().decode("utf-8", errors="replace").strip()
                results[name] = {"out": out, "err": err}
            except Exception as e:
                results[name] = {"out": "", "err": str(e)}

        client.close()
        return results, None

    except Exception as e:
        try:
            client.close()
        except Exception:
            pass
        return {}, str(e)


def parse_gpu_info(text):
    gpus = []

    if not text or "__NO_NVIDIA_SMI__" in text:
        return gpus

    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue

        parts = [p.strip() for p in line.split(",")]

        if len(parts) < 7:
            continue

        index, uuid, name, util, mem_used, mem_total, temp = parts[:7]

        gpus.append({
            "index": index,
            "uuid": uuid,
            "name": name,
            "util": util,
            "mem_used": mem_used,
            "mem_total": mem_total,
            "temp": temp,
            "processes": [],
        })

    return gpus


def parse_gpu_processes(text):
    """
    text format:
      nvidia-smi compute-apps output
      __PS_INFO__
      ps output
    """
    text = text.split(MARKER, 1)[0]
    processes = []

    if not text:
        return processes

    if "__PS_INFO__" in text:
        apps_text, ps_text = text.split("__PS_INFO__", 1)
    else:
        apps_text = text
        ps_text = ""

    ps_map = {}

    for line in ps_text.splitlines():
        line = line.strip()
        if not line:
            continue

        # ps -o user=,pid=,etime=,cmd=
        parts = line.split(None, 3)

        if len(parts) >= 4:
            user, pid, etime, cmd = parts
            ps_map[pid] = {
                "user": user,
                "pid": pid,
                "etime": etime,
                "cmd": cmd,
            }

    for line in apps_text.splitlines():
        line = line.strip()

        if not line:
            continue

        if "No running processes" in line:
            continue

        parts = [p.strip() for p in line.split(",")]

        if len(parts) < 4:
            continue

        gpu_uuid, pid, process_name, used_memory = parts[:4]

        ps_info = ps_map.get(pid, {})

        processes.append({
            "gpu_uuid": gpu_uuid,
            "pid": pid,
            "process_name": process_name,
            "used_memory": used_memory,
            "user": ps_info.get("user", "unknown"),
            "etime": ps_info.get("etime", ""),
            "cmd": ps_info.get("cmd", process_name),
        })

    return processes


def parse_disks(text):
    disks = []

    if not text:
        return disks

    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue

        parts = line.split(None, 5)

        if len(parts) < 6:
            continue

        device, size, used, avail, percent, mount = parts

        try:
            percent_num = int(percent.replace("%", ""))
        except Exception:
            percent_num = 0

        disks.append({
            "device": device,
            "size": size,
            "used": used,
            "avail": avail,
            "percent": percent,
            "percent_num": percent_num,
            "mount": mount,
        })

    return disks


def parse_users(text):
    users = []

    if not text:
        return users

    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue

        parts = line.split()

        if len(parts) == 2:
            count, name = parts
            users.append({
                "name": name,
                "count": count,
            })

    return users


def parse_ram(text):
    values = {}
    for line in text.splitlines():
        name, separator, value = line.partition(":")
        if separator and value.split():
            try:
                values[name] = int(value.split()[0])
            except ValueError:
                continue
    total = values.get("MemTotal", 0)
    available = values.get("MemAvailable")
    if total <= 0 or available is None or not 0 <= available <= total:
        return None
    return {"total_kib": total, "available_kib": available,
            "used_kib": total - available,
            "percent": round((total - available) / total * 100, 1)}


def resource_snapshot(cache):
    resources = cache.get("resources", {})
    return {
        "disks": resources.get("disk", {}).get("data", []),
        "ram": resources.get("ram", {}).get("data"),
        "resource_updated_at": {name: resources.get(name, {}).get("updated_at")
                                for name in ("disk", "ram")},
        "resource_errors": {name: resources.get(name, {}).get("error", "")
                            for name in ("disk", "ram")},
    }


def collect_server_status(server, tracked_pids=()):
    # Share samples across browser tabs, and serialize collection per server.
    key = json.dumps(server, sort_keys=True)
    with _server_cache_lock:
        cache = _server_cache.setdefault(key, {"lock": threading.Lock(), "resources": {}})
    with cache["lock"]:
        now = time.monotonic()
        if "status" in cache and now - cache["started_at"] < REFRESH_SECONDS:
            return cache["status"]
        result = _collect_server_status(server, cache, tracked_pids)
        result["collection_ms"] = round((time.monotonic() - now) * 1000)
        cache.update(status=result, started_at=now)
        return result


def _collect_server_status(server, cache, tracked_pids=()):
    gpu_cmd = """
if command -v nvidia-smi >/dev/null 2>&1; then
  nvidia-smi --query-gpu=index,uuid,name,utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits
else
  echo "__NO_NVIDIA_SMI__"
fi
""".strip()

    gpu_process_cmd = """
if command -v nvidia-smi >/dev/null 2>&1; then
  apps=$(nvidia-smi --query-compute-apps=gpu_uuid,pid,process_name,used_memory --format=csv,noheader,nounits) || { echo "GPU process query failed" >&2; exit 1; }
  printf '%s\\n' "$apps"
  echo "__PS_INFO__"
  pids=$(printf '%s\\n' "$apps" | awk -F, 'NF >= 4 {gsub(/ /,"",$2); print $2}' | sort -u | paste -sd, -)
  if [ -n "$pids" ]; then
    ps -o user=,pid=,etime=,cmd= -p "$pids" 2>/dev/null || true
  fi
fi
""".strip()
    gpu_process_cmd += "\n" + process_check_script(tracked_pids)

    disk_cmd = r"""
df -hP -x tmpfs -x devtmpfs -x squashfs -x overlay 2>/dev/null \
| awk 'NR>1 && $1 ~ /^\/dev\/(sd[a-z][0-9]+|nvme[0-9]+n[0-9]+p[0-9]+|vd[a-z][0-9]+|xvd[a-z][0-9]+)$/ && $6 != "/boot/efi" && $6 != "/boot" {print $1, $2, $3, $4, $5, $6}'
""".strip()

    users_cmd = """
who 2>/dev/null | awk '{print $1}' | sort | uniq -c
""".strip()

    uptime_cmd = """
uptime -p 2>/dev/null || uptime
""".strip()

    hostname_cmd = """
hostname 2>/dev/null
""".strip()

    commands = {
        "gpu": gpu_cmd,
        "gpu_process": gpu_process_cmd,
        "users": users_cmd,
        "uptime": uptime_cmd,
        "hostname": hostname_cmd,
    }
    resources = cache["resources"]
    slow_commands = {"disk": disk_cmd, "ram": "cat /proc/meminfo"}
    for name, command in slow_commands.items():
        if time.monotonic() >= resources.get(name, {}).get("next_attempt", 0):
            commands[name] = command

    raw, connection_error = run_ssh_commands(server, commands)

    if connection_error:
        return {
            "name": server.get("name", "unknown"),
            "host": server.get("host", ""),
            "user": server.get("user", ""),
            "online": False,
            "error": connection_error,
            "hostname": "",
            "uptime": "",
            "gpus": [],
            "users": [],
            "gpu_updated_at": None,
            **resource_snapshot(cache),
        }

    gpus = parse_gpu_info(raw.get("gpu", {}).get("out", ""))
    gpu_processes = parse_gpu_processes(raw.get("gpu_process", {}).get("out", ""))
    users = parse_users(raw.get("users", {}).get("out", ""))

    for name, parser in (("disk", parse_disks), ("ram", parse_ram)):
        if name not in commands:
            continue
        result = raw.get(name, {"out": "", "err": "No response"})
        data = parser(result.get("out", ""))
        error = result.get("err", "")
        if data is None and not error:
            error = "Invalid RAM data"
        resource = resources.setdefault(name, {})
        resource["error"] = error
        resource["next_attempt"] = time.monotonic() + (
            RESOURCE_RETRY_SECONDS if error else RESOURCE_REFRESH_SECONDS)
        if not error:
            resource.update(data=data, updated_at=time.time())

    gpu_by_uuid = {gpu["uuid"]: gpu for gpu in gpus}

    for proc in gpu_processes:
        gpu = gpu_by_uuid.get(proc["gpu_uuid"])
        if gpu:
            gpu["processes"].append(proc)

    command_errors = []

    for key, result in raw.items():
        if key in slow_commands:
            continue
        err = result.get("err", "")
        if err:
            command_errors.append(f"{key}: {err}")

    return {
        "name": server.get("name", "unknown"),
        "host": server.get("host", ""),
        "user": server.get("user", ""),
        "online": True,
        "error": "; ".join(command_errors),
        "hostname": raw.get("hostname", {}).get("out", ""),
        "uptime": raw.get("uptime", {}).get("out", ""),
        "gpus": gpus,
        "users": users,
        "gpu_updated_at": time.time(),
        "process_observation": parse_process_checks(raw.get("gpu_process", {}).get("out", "")),
        **resource_snapshot(cache),
    }


def cached_servers():
    # Resolving every alias with ssh -G on every browser poll is unnecessary.
    with _config_lock:
        if _config_cache["servers"] is None or time.monotonic() >= _config_cache["expires_at"]:
            _config_cache["servers"] = load_servers()
            _config_cache["expires_at"] = time.monotonic() + 30
        return _config_cache["servers"]


def empty_status(server, error=""):
    return {"name": server.get("name", "unknown"), "host": server.get("host", ""),
            "user": server.get("user", ""), "online": False, "error": error,
            "hostname": "", "uptime": "", "gpus": [], "users": [],
            "gpu_updated_at": None, **resource_snapshot({}), "loading": not bool(error)}


def collect_monitored_server(server):
    snapshot = collect_server_status(server, _watch.store.tracked_pids(server["name"]))
    _watch.observe(server["name"], snapshot)
    return snapshot


def status():
    servers = cached_servers()
    results = []
    # Only ready results are returned. A slow SSH peer never holds up other cards.
    with _poll_lock:
        active_keys = {json.dumps(server, sort_keys=True) for server in servers}
        for key in list(_poll_jobs):
            if key not in active_keys:
                job = _poll_jobs[key]
                if job.cancel() or job.done():
                    _poll_jobs.pop(key)
                    _poll_results.pop(key, None)
                    _poll_started.pop(key, None)
                    _ssh_pool.discard(key)
        for server in servers:
            key = json.dumps(server, sort_keys=True)
            job = _poll_jobs.get(key)
            if job is not None and job.done():
                try:
                    _poll_results[key] = job.result()
                except Exception as exc:
                    _poll_results[key] = empty_status(server, str(exc))
                _poll_jobs.pop(key)
                job = None
            if job is None and time.monotonic() - _poll_started.get(key, float("-inf")) >= REFRESH_SECONDS:
                _poll_started[key] = time.monotonic()
                job = _poll_executor.submit(collect_monitored_server if _watch else collect_server_status, server)
                _poll_jobs[key] = job
            result = dict(_poll_results.get(key, empty_status(server)))
            result["collecting"] = job is not None
            results.append(result)
    return sorted(results, key=lambda x: x["name"])


@app.get("/api/status")
def api_status():
    return _watch.snapshots if _watch else []


@app.get("/api/events")
def events(limit: int = 50):
    return _watch.store.recent(limit) if _watch else []


@app.get("/api/monitoring")
def monitoring_health():
    return _watch.health() if _watch else {"running": False}


@app.get("/")
def dashboard():
    html = (BASE_DIR / "dashboard.html").read_text(encoding="utf-8")
    return HTMLResponse(html.replace("__GPU_SECONDS__", str(REFRESH_SECONDS))
                        .replace("__RESOURCE_SECONDS__", str(RESOURCE_REFRESH_SECONDS))
                        .replace("__RESOURCE_MINUTES__", str(RESOURCE_REFRESH_SECONDS // 60)))


if __name__ == "__main__":
    import uvicorn
    uvicorn.run("monitor:app", host="127.0.0.1", port=8080, access_log=False)
