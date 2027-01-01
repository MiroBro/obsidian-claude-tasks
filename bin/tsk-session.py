"""Claude Code SessionStart hook: remember the newest Claude session of a tsk task.

`tsk launch` sets TSK_BASE_SESSION to the task's own session id. /clear (and anything else
that starts a new session in that Claude) gives the conversation a new id; this records
base -> newest id in ~/.local/share/tsk/sessions.json, so the next `tsk launch` resumes the
conversation you were actually in. No-op outside tsk task terminals and extra Other Claudes.
"""
import json, os, sys, time
from pathlib import Path

STATE = Path.home() / ".local" / "share" / "tsk"


def load(path, default):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return default


def save(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(value, indent=2), encoding="utf-8")
    os.replace(tmp, path)


def main():
    base = os.environ.get("TSK_BASE_SESSION")
    try:
        event = json.loads(sys.stdin.buffer.read().decode("utf-8", "replace") or "{}")
    except (OSError, ValueError):
        event = {}
    if not isinstance(event, dict):
        event = {}
    sid = event.get("session_id")

    state_file = os.environ.get("TSK_STATE_FILE")
    if state_file and sid and event.get("transcript_path"):
        save(Path(state_file).with_suffix(".session"), {
            "session": sid,
            "transcript": event["transcript_path"],
            "source": event.get("source", ""),
            "at": time.time() * 1000,
        })

    if base and sid:
        path = STATE / "sessions.json"
        sessions = load(path, {})
        if sessions.get(base) != sid:
            sessions[base] = sid
            save(path, sessions)

    # Extra Other Claudes (`tsk other --slot n`) list every session they run, so the main Other
    # Claude, which resumes the newest conversation in its folder, leaves theirs alone.
    if os.environ.get("TSK_OTHER_SLOT") and sid:
        path = STATE / "other-slots.json"
        owned = load(path, [])
        if sid not in owned:
            save(path, owned + [sid])

    if os.environ.get("TSK_HOST") == "obsidian" and sid:
        path = STATE / "obsidian-sessions.json"
        recorded = load(path, [])
        if sid not in recorded:
            save(path, recorded + [sid])


if __name__ == "__main__":
    try:
        main()
    except Exception:
        pass
