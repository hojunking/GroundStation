"""Evidence-based reports: disappearance alone does not prove a failed job."""
import re
from datetime import datetime, timezone


def timestamp(value):
    return datetime.fromtimestamp(value, timezone.utc).isoformat() if value else "미확인"


def redact_command(command):
    command = re.sub(r"(?i)(--?(?:password|token|api[-_]key|secret)(?:=|\s+))([^\s]+)", r"\1[REDACTED]", command)
    return re.sub(r"(?i)(\b(?:API_KEY|ACCESS_TOKEN|PASSWORD|CLIENT_SECRET)=)([^\s]+)", r"\1[REDACTED]", command)


def build_report(record, detected_at, reason):
    process = record["process"]
    reasons = {"missing": "동일한 프로세스가 /proc에서 연속으로 확인되지 않음",
               "pid_reused": "동일 PID의 시작 시각이 달라짐 — 이전 프로세스 종료 및 PID 재사용",
               "server_restarted": "서버 부팅 ID가 변경됨",
               "zombie": "프로세스가 종료 상태(Z/X)로 확인됨"}
    report = {
        "event_id": record["identity"], "type": "process_exit_observed",
        "server": record["server"], "pid": record["pid"],
        "boot_id": record["boot_id"], "start_ticks": record["start_ticks"],
        "user": process.get("user", "unknown"),
        "command": redact_command(process.get("cmd", process.get("process_name", ""))),
        "gpus": process.get("gpus", []), "last_gpu_memory_mib": process.get("gpu_memory_mib"),
        "last_observed_elapsed": process.get("etime", ""),
        "first_observed_at": record["first_seen"], "last_alive_at": record["last_seen"],
        "first_missing_at": record["first_missing"], "detected_at": detected_at,
        "evidence": reason, "evidence_description": reasons[reason],
        "outcome": "unknown", "exit_code": None,
        "result_summary": "정상 완료·오류 종료·수동 종료 여부 미확인: 종료 코드와 작업 로그가 연결되지 않았습니다.",
    }
    report["message"] = (
        f"[GPU 프로세스 종료 확인] {report['server']}\n"
        f"사용자: {report['user']} / PID: {report['pid']}\n"
        f"GPU: {', '.join(report['gpus']) or '미확인'}\n"
        f"마지막 생존 확인: {timestamp(report['last_alive_at'])}\n"
        f"종료 확인: {timestamp(detected_at)}\n"
        f"근거: {report['evidence_description']}\n"
        f"결과: {report['result_summary']}\n"
        f"명령: {report['command'][:2000]}\n"
        f"보고서 ID: {report['event_id']}"
    )
    return report
