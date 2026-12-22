"""Read-only Linux process identity checks, appended to the GPU collection."""

MARKER = "__PROC_CHECKS__"


def process_check_script(tracked_pids):
    pids = " ".join(sorted({str(pid) for pid in tracked_pids if str(pid).isdigit()}))
    return """
IFS= read -r boot_id < /proc/sys/kernel/random/boot_id || exit 1
printf '__PROC_CHECKS__\\nBOOT %s\\n' "$boot_id"
check_pids=$(printf '%s\\n' "$pids" 'TRACKED_PIDS' | tr ', ' '\\n\\n' | awk '/^[0-9]+$/' | sort -u)
for check_pid in $check_pids; do
  if IFS= read -r stat_line 2>/dev/null < "/proc/$check_pid/stat"; then
    stat_fields=${stat_line##*) }
    set -f
    set -- $stat_fields
    state=$1
    shift 19
    printf '%s %s %s\\n' "$check_pid" "$state" "$1"
  elif [ -d "/proc/$check_pid" ]; then
    printf '%s unknown -\\n' "$check_pid"
  else
    printf '%s missing -\\n' "$check_pid"
  fi
done
""".replace("TRACKED_PIDS", pids).strip()


def parse_process_checks(text):
    result = {"valid": False, "boot_id": "", "checks": {}}
    if MARKER not in text:
        return result
    lines = text.split(MARKER, 1)[1].strip().splitlines()
    if not lines or not lines[0].startswith("BOOT "):
        return result
    result["boot_id"] = lines[0][5:].strip()
    if not result["boot_id"]:
        return result
    for line in lines[1:]:
        fields = line.split()
        if len(fields) != 3 or not fields[0].isdigit():
            return result
        pid, state, start = fields
        if state not in ("missing", "unknown") and (len(state) != 1 or not start.isdigit()):
            return result
        result["checks"][pid] = {"state": state, "start_ticks": start}
    result["valid"] = True
    return result
