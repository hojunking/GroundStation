"""Conservative case-transition matching; this is not an experiment identity."""
import posixpath
import re
import shlex


def entrypoint(command):
    try:
        args = shlex.split(command)
    except ValueError:
        return None
    if not args:
        return None
    executable = args[0]
    if re.fullmatch(r"python(?:\d+(?:\.\d+)*)?", posixpath.basename(executable)):
        index = 1
        while index < len(args):
            arg = args[index]
            if arg == "-m":
                return (executable, "module", args[index + 1]) if index + 1 < len(args) else None
            if arg in {"-c", "-"}:
                return None
            if arg in {"-W", "-X"}:
                index += 2
                continue
            if arg in {"-u", "-O", "-OO", "-B", "-I", "-s", "-S", "-E", "-q", "-v", "-b", "-bb"}:
                index += 1
                continue
            if arg.startswith("-"):
                return None
            return executable, "script", arg
        return None
    # Keep the complete command for other launchers: ignoring arbitrary options
    # could merge unrelated applications. Explicit experiment IDs can extend this.
    return tuple(args)


def same_work(previous, successor):
    user = previous.get("user")
    if not user or user == "unknown" or user != successor.get("user"):
        return False
    command = entrypoint(previous.get("cmd", ""))
    if command is None or command != entrypoint(successor.get("cmd", "")):
        return False
    old_gpus, new_gpus = previous.get("gpu_uuids"), successor.get("gpu_uuids")
    if not old_gpus or not new_gpus:
        old_gpus, new_gpus = previous.get("gpus", []), successor.get("gpus", [])
    return bool(set(old_gpus) & set(new_gpus))
