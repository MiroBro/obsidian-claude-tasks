"""tsk - one folder of notes per task in Obsidian, one Claude session per task (Windows).

  tsk new --type Bug --title "Login fails twice" [--key ABC-12] [--linear URL] [--pr URL]
          [--branch BRANCH] [--worktree NAME|none]
  tsk list [--all]          active tasks (or all)
  tsk go QUERY [--slot N]   open the task's Claude session in this terminal (N>1: an extra parallel session)
  tsk done QUERY            mark done and move the task folder to Tasks/Archive/
  tsk sync                  tidy task folders: names, archive, colours
  tsk other [--slot N]      a plain Claude with no task context;
                            --slot 2, 3, … are extra Other Claudes, each with its own conversation
  tsk home [--slot N]       the Claude of the 🏠 Home hub, in the vault's Home folder
  tsk launch TASK_DIR [--slot N]  (used by Obsidian) start/resume the task's session

QUERY matches the task key or any part of the folder name, case-insensitive.
"""
import argparse, ctypes, datetime, json, os, re, signal, subprocess, sys, uuid
from pathlib import Path

import yaml

for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):
        pass

STATE = Path.home() / ".local" / "share" / "tsk"
CONFIG_FILE = STATE / "config.json"
try:
    CONFIG = json.loads(CONFIG_FILE.read_text(encoding="utf-8-sig"))
    VAULT = Path(CONFIG["vault"])
except (OSError, ValueError, KeyError) as error:
    sys.exit(f"tsk: cannot read the settings in {CONFIG_FILE} ({error!r}). Run install.py first.")
TASKS = VAULT / "Tasks"
TEMPLATES = TASKS / "_templates"
ARCHIVE = TASKS / "Archive"  # finished tasks are moved here, one subfolder each
CHECKOUT_ROOT = Path(CONFIG.get("checkoutRoot") or VAULT)
CHECKOUTS = CONFIG.get("checkouts") or {}
MAIN_CHECKOUT = CHECKOUT_ROOT / CHECKOUTS["main"] if CHECKOUTS.get("main") else None
MAIN_CHECKOUT_ARGS = ["--add-dir", str(MAIN_CHECKOUT)] if MAIN_CHECKOUT else []
CLAUDE = CONFIG.get("claude") or str(Path.home() / ".local" / "bin" / "claude.exe")
CLAUDE_FLAGS = ["--settings", json.dumps({"tui": "default"})]
LINEAR = CONFIG.get("linear") or {}
LINEAR_ISSUE = f"https://linear.app/{LINEAR.get('workspace', '')}/issue/{{key}}"
LINEAR_KEY = re.compile(rf"^{re.escape(LINEAR['prefix'])}-\d+$" if LINEAR.get("workspace") and LINEAR.get("prefix") else r"(?!)", re.I)

TYPES = {  # one icon per kind of ticket (never per status)
    "Bug":      "🐞",
    "Task":     "🔧",
    "Feature":  "🚀",
    "Epic":     "🚀",
    "Triage":   "🧭",
    "Project":  "🧜‍♀️",
    "Other":    "🎀",
}

# Extra instructions for a task type, appended to the task prompt.
TYPE_PROMPTS = {
    "Triage": """This is the long-running triage task, used every few weeks for months. The notes are organised so each day starts with clean context:
- When the session opens, do nothing until the user asks for something. Then read 1. Instructions.md first and follow it.
- 1. Instructions.md: the standing triage instructions; the user edits it to change how triage works.
- Days/{today}/0. Summary.md: today's notes. This session belongs to today only; write today's findings there.
- Days/<older dates>/: earlier days. Do NOT read them by default. To check whether an issue was seen before, search them for its key (for example `grep -rl ABC-12 Days/`) and read only the matching day, and only if needed.
- 0. Summary.md: the task index (one line per day). Add today's line when the user first asks you to work that day.""",
}
NOTE_FILES = ("0. Summary.md", "1. Research.md", "2. Execution.md")
TYPE_FILES = {"Triage": ("0. Summary.md", "1. Instructions.md"),  # Triage also gets Days/<date>/
              "Project": ("0. Summary.md", "1. Notes.md", "2. Log.md")}
PROJECT_PROMPT = """This is the long-lived {title} project session, not a single ticket: general work that has no task of its own happens here.
Its notes are an Obsidian folder: {task_dir}
- 0. Summary.md: index: current focus, next steps, links.
- 1. Notes.md: lasting knowledge: decisions, how things work, gotchas, links.
- 2. Log.md: a dated log of what was done (newest last).
- 3. My notes.md (if present): the user's own notes; don't edit it unless asked.
Read or write these notes only when the user asks you to (for example "write that down", "make a doc about this"); don't update them on your own, it costs tokens and context. When asked for a new document, put it in that folder (a subfolder for a bigger topic) and link it from 0. Summary.md.
When the session opens, do nothing until the user asks for something.
Working directory: {work_dir}
The checkout is shared: the user and other tasks work in it too. Never switch its branch, and don't create branches or git worktrees unless the user asks."""
# Tab colours: each task gets one at random, avoiding colours other active tasks use.
PALETTE = ["#e5534b", "#f0883e", "#d4a72c", "#57ab5a", "#3fb9a0", "#39c5cf", "#4493f8",
           "#6e7bff", "#a371f7", "#d16ad8", "#e75fa0", "#c9915c", "#8ddb8c", "#f6c177"]


def read_text(path):
    return Path(path).read_text(encoding="utf-8", errors="replace")


def write_text(path, text):
    Path(path).write_text(text, encoding="utf-8", newline="\n")


# ---------- notes ----------

def summary_of(task_dir):
    """The task's summary note: "0. Summary.md", or the old "Summary.md" if not migrated yet."""
    task_dir = Path(task_dir)
    new, old = task_dir / "0. Summary.md", task_dir / "Summary.md"
    return old if old.exists() and not new.exists() else new


OLD_NAMES = {"Summary.md": "0. Summary.md", "Research.md": "1. Research.md",
             "Execution.md": "2. Execution.md", "Instructions.md": "1. Instructions.md"}


def migrate_note_names():
    """Rename old note files to the numbered names and fix links to them. Skips task
    folders a running Claude uses; they're migrated on a later tsk run."""
    for d in task_dirs():
        if folder_in_use(d):
            continue
        for folder in [d] + sorted((d / "Days").glob("*")) if (d / "Days").is_dir() else [d]:
            for old, new in OLD_NAMES.items():
                if (folder / old).exists() and not (folder / new).exists():
                    try:
                        (folder / old).rename(folder / new)
                    except OSError:
                        pass
        for note in d.rglob("*.md"):
            text = read_text(note)
            fixed = text
            for old, new in OLD_NAMES.items():
                fixed = fixed.replace(f"]({old})", f"]({new.replace(' ', '%20')})")
            if fixed != text:
                write_text(note, fixed)


def read_note(path):
    text = read_text(path)
    m = re.match(r"^---\n(.*?)\n---\n?(.*)$", text, re.S)
    if not m:
        return {}, text
    return (yaml.safe_load(m.group(1)) or {}), m.group(2)


def write_note(path, meta, body):
    fm = yaml.safe_dump(meta, sort_keys=False, allow_unicode=True, width=1000).strip()
    write_text(path, f"---\n{fm}\n---\n{body}")


def task_dirs():
    """Every task folder: Tasks/<task>/ and Tasks/Archive/<task>/ (not _templates or Archive itself)."""
    out = []
    for root in (TASKS, ARCHIVE):
        if root.is_dir():
            out += [d for d in root.iterdir() if d.is_dir() and not d.name.startswith("_") and d != ARCHIVE]
    return sorted(out)


def all_tasks():
    out = []
    for summary in sorted({summary_of(d) for d in task_dirs() if summary_of(d).exists()}):
        meta, _ = read_note(summary)
        out.append((summary.parent, meta))
    return out


def find_task(query):
    q = query.lower()
    hits = [(d, m) for d, m in all_tasks()
            if q == str(m.get("key") or "").lower() or q in d.name.lower()]
    active = [h for h in hits if h[1].get("status") != "done"]
    hits = active or hits
    if not hits:
        sys.exit(f"tsk: no task matches '{query}'")
    if len(hits) > 1:
        sys.exit("tsk: several tasks match, be more specific:\n  " +
                 "\n  ".join(d.name for d, _ in hits))
    return hits[0]


def folder_name(meta):
    """Task folder name: the type's icon, then "<KEY> - <title>", e.g. "🐞 ABC-12 - Crash on reload"."""
    emoji = meta.get("icon") or TYPES.get(meta.get("type"), TYPES["Other"])
    return safe_name(emoji + " " + " - ".join(x for x in (meta.get("key"), meta.get("title")) if x))


RENAMES = STATE / "renames.json"
RUNNING = STATE / "running"


def process_alive(pid):
    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    k32.OpenProcess.restype = ctypes.c_void_p
    k32.GetExitCodeProcess.argtypes = (ctypes.c_void_p, ctypes.POINTER(ctypes.c_ulong))
    k32.CloseHandle.argtypes = (ctypes.c_void_p,)
    handle = k32.OpenProcess(0x1000, False, pid)
    if not handle:
        return False
    code = ctypes.c_ulong()
    ok = k32.GetExitCodeProcess(handle, ctypes.byref(code))
    k32.CloseHandle(handle)
    return bool(ok) and code.value == 259


def running_dirs():
    out = set()
    for f in RUNNING.glob("*.json") if RUNNING.is_dir() else []:
        try:
            entry = json.loads(read_text(f))
        except (OSError, ValueError):
            continue
        if process_alive(int(entry.get("pid", 0))):
            out.update(os.path.normcase(p) for p in entry.get("dirs", []))
        else:
            try:
                f.unlink()
            except OSError:
                pass
    return out


def folder_in_use(path):
    """True if a running Claude was started for this task folder (it would keep writing there)."""
    return os.path.normcase(str(path)) in running_dirs()


def rename_folders():
    """Bring task folder names in line with folder_name(), and keep finished tasks in Tasks/Archive/
    (active ones directly in Tasks/). Skips folders a running Claude uses;
    they're renamed on a later tsk run."""
    try:
        renames = json.loads(read_text(RENAMES))
    except (OSError, ValueError):
        renames = {}
    for d, m in all_tasks():
        want = (ARCHIVE if m.get("status") == "done" else TASKS) / folder_name(m)
        if d == want or want.exists() or folder_in_use(d):
            continue
        want.parent.mkdir(exist_ok=True)
        try:
            d.rename(want)
        except OSError:
            continue
        renames[str(d)] = str(want)
        for old, new in renames.items():  # keep chains pointing at the newest name
            if new == str(d):
                renames[old] = str(want)
    RENAMES.parent.mkdir(parents=True, exist_ok=True)
    write_text(RENAMES, json.dumps(renames, indent=2, ensure_ascii=False))


def resolve_task_dir(path):
    """Follow renames for a task path that has moved since it was handed out."""
    path = Path(path)
    if path.exists():
        return path
    try:
        new = json.loads(read_text(RENAMES)).get(str(path))
    except (OSError, ValueError):
        new = None
    return Path(new) if new else path


def safe_name(s):
    s = re.sub(r'[\\/:*?"<>|#^\[\]]', " ", s)
    return re.sub(r"\s+", " ", s).strip()[:80].rstrip(" .")


def fill(template, values):
    return re.sub(r"\{\{(\w+)\}\}", lambda m: str(values.get(m.group(1)) or ""), template)


def template_for(kind, filename):
    specific = TEMPLATES / kind / filename
    return read_text(specific if specific.exists() else TEMPLATES / filename)


# ---------- worktrees ----------

def pick_worktree(choice):
    if choice in (None, "", "auto"):
        choice = "main" if CHECKOUTS.get("main") else "none"
    if choice == "none":
        return None
    name = CHECKOUTS.get(choice.lower(), choice)
    if name not in CHECKOUTS.values() or not (CHECKOUT_ROOT / name).is_dir():
        sys.exit(f"tsk: no checkout named {choice} (use {', '.join([*CHECKOUTS, 'none'])})")
    return name


def current_branch(checkout):
    git = Path(checkout) / ".git"
    try:
        if git.is_file():
            git = Path(read_text(git).split("gitdir:", 1)[1].strip())
        head = read_text(git / "HEAD").strip()
    except (OSError, IndexError):
        return None
    return head[len("ref: refs/heads/"):] if head.startswith("ref: refs/heads/") else head[:10]


def linear_url(key):
    return LINEAR_ISSUE.format(key=key.upper()) if key and LINEAR_KEY.match(key) else None


def pick_color():
    import random
    used = {m.get("color") for _, m in all_tasks() if m.get("status") != "done"}
    free = [c for c in PALETTE if c not in used] or PALETTE
    return random.choice(free)


def tab_title(meta):
    emoji = meta.get("icon") or TYPES.get(meta.get("type"), TYPES["Other"])
    label = " ".join(x for x in (meta.get("key"), meta.get("title")) if x)
    return f"{emoji} {label}"


def ensure_colors():
    for d, m in all_tasks():
        if m.get("status") != "done" and not m.get("color"):
            meta, body = read_note(summary_of(d))
            meta["color"] = pick_color()
            write_note(summary_of(d), meta, body)


def tidy():
    rename_folders()
    migrate_note_names()
    ensure_colors()


# ---------- Claude ----------

def work_dir(task_dir, meta):
    wt = meta.get("worktree")
    return CHECKOUT_ROOT / wt if wt else task_dir


def session_exists(sid):
    return any((Path.home() / ".claude/projects").glob(f"*/{sid}.jsonl"))


EXCHANGE_LINE = re.compile(rb'"type":\s*"(?:user|assistant|queued_command)"')
READ_BACK_BYTES = 4 * 1024 * 1024


def lines_from_end(path):
    with open(path, "rb") as f:
        position = f.seek(0, os.SEEK_END)
        pieces = []
        while position > 0:
            size = min(READ_BACK_BYTES, position)
            position -= size
            f.seek(position)
            first, *rest = f.read(size).split(b"\n")
            if rest:
                yield b"".join([rest.pop(), *reversed(pieces)])
                yield from reversed(rest)
                pieces = []
            pieces.append(first)
        yield b"".join(reversed(pieces))


def last_exchange(sid):
    """(last prompt you typed, Claude's final answer to it) from the session transcript, or None."""
    files = list((Path.home() / ".claude/projects").glob(f"*/{sid}.jsonl"))
    if not files:
        return None
    answer = None
    for line in lines_from_end(files[0]):
        if not EXCHANGE_LINE.search(line):
            continue
        try:
            e = json.loads(line.decode("utf-8", "replace"))
        except ValueError:
            continue
        att = e.get("attachment") if e.get("type") == "attachment" else None
        if isinstance(att, dict) and att.get("type") == "queued_command" and isinstance(att.get("prompt"), str):
            if answer:
                return att["prompt"].strip(), answer
            continue
        if e.get("isSidechain") or e.get("isMeta") or e.get("type") not in ("user", "assistant"):
            continue
        content = (e.get("message") or {}).get("content")
        if isinstance(content, str):
            texts = [content]
        elif isinstance(content, list):
            texts = [b.get("text", "") for b in content if isinstance(b, dict) and b.get("type") == "text"]
        else:
            continue
        text = "\n".join(t for t in texts if t).strip()
        if not text:
            continue
        if e["type"] == "user":
            if answer and not text.startswith("<"):  # skip slash-command output, reminders, notifications
                return text, answer
        elif not answer:
            answer = text
    return None


SESSIONS = STATE / "sessions.json"  # task session -> newest session after /clear


def latest_session(base):
    try:
        latest = json.loads(read_text(SESSIONS)).get(base)
    except (OSError, ValueError):
        latest = None
    return latest if latest and session_exists(latest) else base


def print_recap(sid, max_lines=30):
    ex = last_exchange(sid)
    if not ex:
        return
    dim, bold, reset = "\033[2m", "\033[1m", "\033[0m"
    def clip(s):
        lines = s.splitlines()
        return "\n".join(lines[:max_lines]) + (f"\n{dim}… ({len(lines) - max_lines} more lines){reset}" if len(lines) > max_lines else "")
    print(f"{dim}── last time ──{reset}\n{bold}> {clip(ex[0])}{reset}\n\n{clip(ex[1])}\n{dim}───────────────{reset}\n", flush=True)


def system_prompt(task_dir, meta):
    if meta.get("type") == "Triage":
        return (f"Task notes folder: {task_dir}\n" +
                TYPE_PROMPTS["Triage"].replace("{today}", datetime.date.today().isoformat()) +
                f"\nWorking directory: {work_dir(task_dir, meta)}")
    if meta.get("type") == "Project":
        return PROJECT_PROMPT.format(title=meta.get("title", ""), task_dir=task_dir, work_dir=work_dir(task_dir, meta))
    facts ="\n".join(f"- {label}: {meta[k]}" for k, label in (
        ("key", "Ticket"), ("title", "Title"), ("linear", "Linear"), ("pr", "PR"),
        ("branch", "Branch"), ("worktree", "Checkout")) if meta.get(k))
    shared = ""
    if meta.get("worktree"):
        shared = ("\nThe checkout is shared: the user and other tasks work in it too. Never switch its branch, "
                  "and don't create branches or git worktrees unless the user asks.")
    return f"""You are working on one task. When the user says "the ticket", "the issue", "the branch" and so on, they mean this task's.
As of this session's start (0. Summary.md is the source of truth if it has changed since):
{facts}
After a /clear or when unsure what you were doing, read 0. Summary.md first.
Its notes are an Obsidian folder: {task_dir}
- 0. Summary.md: the super-terse index (problem, Linear issue, branch, checkout, status, next step). Keep it short and current; update its `status:` / `next:` lines as things change.
- 1. Research.md: findings, links, hypotheses, answers to questions.
- 2. Execution.md: plan, what was tried, commands, and a dated progress log (newest last).
- 3. My notes.md (if present): the user's own ad hoc notes. Read it when useful, but don't edit it unless asked.
When the session opens, do nothing: don't read files, run tools or summarise until the user asks for something. Then read 0. Summary.md before acting on their first request. Write notes as you go when you learn something worth keeping, without being asked; prefer short bullets and links over prose.
Working directory: {work_dir(task_dir, meta)}{shared}""" + (
        "\n\n" + TYPE_PROMPTS[meta.get("type")].replace("{today}", datetime.date.today().isoformat())
        if meta.get("type") in TYPE_PROMPTS else "")


def triage_day(task_dir, meta):
    """Create today's Days/<date>/0. Summary.md if needed; return (date, per-day session id)."""
    today = datetime.date.today().isoformat()
    day = task_dir / "Days" / today
    if not (day / "0. Summary.md").exists():
        day.mkdir(parents=True, exist_ok=True)
        write_text(day / "0. Summary.md", fill(template_for("Triage", "Day.md"), {"date": today, "title": meta.get("title", "")}))
    return today, str(uuid.uuid5(uuid.UUID(meta["session"]), today))


OTHER_DIR = Path(CONFIG.get("otherDir") or STATE / "other")
OTHER_TITLE = "🎀 Other"


def prepare_tab(title):
    """Terminal title and a clean environment, shared by task Claudes and the Other Claude."""
    sys.stdout.write(f"\033]0;{title}\007")
    sys.stdout.flush()
    for k in list(os.environ):
        if k in ("CLAUDECODE", "CLAUDE_PID", "CLAUDE_EFFORT") or k.startswith((
                "CLAUDE_CODE_SESSION_", "CLAUDE_CODE_CHILD_", "CLAUDE_CODE_MESSAGING_",
                "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_EXECPATH")):
            del os.environ[k]
    os.environ["TSK_TAB_TITLE"] = title
    os.environ["CLAUDE_CODE_DISABLE_TERMINAL_TITLE"] = "1"


# Extra Other Claudes (slots 2, 3, …) each keep their own conversation: slot n starts as session
# uuid5(OTHER_NS, "claude-n"), and every session they run is listed in OTHER_SLOTS so the main
# Other Claude (slot 1, "newest conversation in OTHER_DIR") never picks one of theirs up.
OTHER_NS = uuid.UUID("8f1ae558-81ae-469b-8fbc-7d63f0bfd72c")
OTHER_SLOTS = STATE / "other-slots.json"  # written by the tsk-session hook



def other_slot_sessions():
    try:
        return set(json.loads(read_text(OTHER_SLOTS)))
    except (OSError, ValueError):
        return set()


def project_dir_for(cwd):
    projects = Path.home() / ".claude" / "projects"
    want = re.sub(r"[^A-Za-z0-9]", "-", str(cwd)).lower()
    for d in projects.iterdir() if projects.is_dir() else []:
        if d.name.lower() == want:
            return d
    return projects / re.sub(r"[^A-Za-z0-9]", "-", str(cwd))


def run_claude(args, dirs=()):
    RUNNING.mkdir(parents=True, exist_ok=True)
    mark = RUNNING / f"{os.getpid()}.json"
    write_text(mark, json.dumps({"pid": os.getpid(), "dirs": [str(d) for d in dirs]}))
    signal.signal(signal.SIGINT, signal.SIG_IGN)
    try:
        return subprocess.Popen(args).wait()
    finally:
        try:
            mark.unlink()
        except OSError:
            pass


HOME_DIR = Path(CONFIG.get("homeDir") or VAULT / "Home")
HOME_TITLE = "🏠 Home"
HOME_NS = uuid.UUID("37803489-2721-41bd-a40b-015454a7cf94")
HUBS = {
    "other": (OTHER_DIR, OTHER_TITLE, OTHER_NS, None),
    "home": (HOME_DIR, HOME_TITLE, HOME_NS, None),
}


def launch_other(slot=1, hub="other"):
    """Plain Claude for one-off questions: no task notes. Slot 1 continues the latest conversation
    in OTHER_DIR (so after a /clear it carries on from the cleared state), skipping the ones the
    extra Other Claudes own; slots 2, 3, … resume their own conversation, like a task's extras."""
    hub_dir, hub_title, hub_ns, hub_prompt = HUBS[hub]
    title = hub_title + (f" #{slot}" if slot > 1 else "")
    prepare_tab(title)
    hub_dir.mkdir(parents=True, exist_ok=True)
    os.chdir(hub_dir)
    args = [CLAUDE, *CLAUDE_FLAGS, *MAIN_CHECKOUT_ARGS]
    if hub_prompt:
        args += ["--append-system-prompt", hub_prompt]
    if slot > 1:
        base = str(uuid.uuid5(hub_ns, f"claude-{slot}"))
        os.environ["TSK_BASE_SESSION"] = base   # the tsk-session hook records /clear for this slot
        os.environ["TSK_OTHER_SLOT"] = str(slot)  # ... and lists its sessions in OTHER_SLOTS
        latest = latest_session(base)
        if session_exists(latest):
            print_recap(latest)
            args += ["--resume", latest]
        else:
            args += ["--session-id", base, "-n", title[:50]]
    else:
        os.environ.pop("TSK_BASE_SESSION", None)
        os.environ.pop("TSK_OTHER_SLOT", None)
        project = project_dir_for(hub_dir)
        taken = other_slot_sessions()
        mine = [f for f in project.glob("*.jsonl") if f.stem not in taken] if project.is_dir() else []
        if mine:
            args += ["--resume", max(mine, key=lambda f: f.stat().st_mtime).stem]
    sys.exit(run_claude(args))


def launch(task_dir, slot=1):
    """Start or resume one of the task's Claude sessions. Slot 1 is the task's own session;
    slots 2, 3, … are extra parallel sessions, each with its own stable conversation."""
    task_dir = resolve_task_dir(task_dir)
    meta, _ = read_note(summary_of(task_dir))
    title = tab_title(meta) + (f" #{slot}" if slot > 1 else "")
    prepare_tab(title)
    cwd = work_dir(task_dir, meta)
    os.chdir(cwd if Path(cwd).is_dir() else task_dir)
    sid = meta["session"]
    if meta.get("type") == "Triage":
        today, sid = triage_day(task_dir, meta)  # a fresh Claude session every day
        title = f"{title} · {today}"
    if slot > 1:
        sid = str(uuid.uuid5(uuid.UUID(sid), f"claude-{slot}"))
    args = [CLAUDE, *CLAUDE_FLAGS, "--add-dir", str(task_dir), "--append-system-prompt", system_prompt(task_dir, meta)]
    if meta.get("type") == "Triage" or not meta.get("worktree"):
        args[3:3] = MAIN_CHECKOUT_ARGS
    # Resume the conversation you were last in: after /clear that's a newer session than the
    # task's own id (recorded by the tsk-session SessionStart hook).
    os.environ["TSK_BASE_SESSION"] = sid
    latest = latest_session(sid)
    if session_exists(latest):
        print_recap(latest)  # nothing printed if the session has no exchange yet
        args += ["--resume", latest]
    else:
        # No first prompt: Claude opens idle and waits for the user.
        args += ["--session-id", sid, "-n", title[:50]]
    sys.exit(run_claude(args, [task_dir]))


# ---------- commands ----------

def cmd_new(a):
    kind = a.type if a.type in TYPES else "Other"
    title = a.title.strip()
    key = a.key.strip().upper() if a.key and LINEAR_KEY.match(a.key.strip()) else (a.key or None)
    name = folder_name({"type": kind, "key": key, "title": title, "icon": a.icon})
    task_dir = TASKS / name
    if task_dir.exists():
        sys.exit(f"tsk: {task_dir} already exists")
    wt = pick_worktree(a.worktree)
    linear = a.linear or linear_url(key)
    today = datetime.date.today().isoformat()
    checkout = str(CHECKOUT_ROOT / wt) if wt else ""
    values = dict(type=kind, key=key, title=title, created=today, worktree=checkout or "none",
                  branch=a.branch, linear=linear, pr=a.pr, date=today)
    task_dir.mkdir(parents=True)
    for f in TYPE_FILES.get(kind, NOTE_FILES):
        write_text(task_dir / f, fill(template_for(kind, f), values))
    meta, body = read_note(task_dir / "0. Summary.md")
    meta.update({"type": kind, "key": key, "title": title, "status": "active", "created": today,
                 "worktree": wt, "branch": a.branch, "linear": linear, "pr": a.pr,
                 "session": str(uuid.uuid4()), "color": pick_color(),
                 "tags": ["task", f"task/{kind.lower()}"]})
    if a.icon:
        meta["icon"] = a.icon
    write_note(task_dir / "0. Summary.md", meta, body)
    tidy()
    print(f"created: {task_dir}")
    if wt:
        on = current_branch(CHECKOUT_ROOT / wt)
        note = ""
        if a.branch and on and on != a.branch:
            note = f"; it is on {on}, not {a.branch}: tsk never switches branches, do that yourself if needed"
        print(f"checkout: {CHECKOUT_ROOT / wt}" + (f" (on {on})" if on and not note else "") + note)
    else:
        print("checkout: none (the Claude works in the task's notes folder and can read the main checkout, if there is one)")
    if os.environ.get("TSK_HOST") == "obsidian":
        print("obsidian: the task is in the Tasks sidebar; click it (or the 'New task' notice) to open its notes and Claude")
    else:
        print(f"obsidian: open it from the Tasks sidebar in Obsidian, or run: start obsidian://tsk?task={meta['session']}")


def cmd_list(a):
    rows = [(d, m) for d, m in all_tasks() if a.all or m.get("status") != "done"]
    if not rows:
        print("no tasks" if a.all else "no active tasks")
    for d, m in rows:
        print(f"{d.name:<62} {m.get('status',''):<8} {m.get('worktree') or '-'}")


def cmd_done(a):
    task_dir, meta = find_task(a.query)
    _, body = read_note(summary_of(task_dir))
    meta["status"] = "done"
    meta["finished"] = datetime.date.today().isoformat()
    write_note(summary_of(task_dir), meta, body)
    tidy()  # also moves the folder into Tasks/Archive/
    where = (f"moved to {ARCHIVE.name}/" if (ARCHIVE / task_dir.name).exists()
             else f"moves to {ARCHIVE.name}/ once its Claude session exits (on a later tsk run)")
    print(f"done: {task_dir.name}, {where}")


def main():
    p = argparse.ArgumentParser(prog="tsk", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)
    n = sub.add_parser("new")
    n.add_argument("--type", default="Other", help=", ".join(TYPES))
    n.add_argument("--title", required=True)
    n.add_argument("--key"); n.add_argument("--linear"); n.add_argument("--pr"); n.add_argument("--branch")
    n.add_argument("--worktree", default="auto", help="a name from checkouts in config.json, or none (default: main if there is one)")
    n.add_argument("--icon", help="emoji replacing the type's icon in the folder name and sidebar")
    l = sub.add_parser("list"); l.add_argument("--all", action="store_true")
    g = sub.add_parser("go"); g.add_argument("query"); g.add_argument("--slot", type=int, default=1)
    d = sub.add_parser("done"); d.add_argument("query")
    sub.add_parser("sync")
    la = sub.add_parser("launch"); la.add_argument("task_dir"); la.add_argument("--slot", type=int, default=1)
    o = sub.add_parser("other"); o.add_argument("--slot", type=int, default=1)
    fb = sub.add_parser("home"); fb.add_argument("--slot", type=int, default=1)
    a = p.parse_args()
    if a.cmd == "new": cmd_new(a)
    elif a.cmd == "list": cmd_list(a)
    elif a.cmd == "go": launch(find_task(a.query)[0], max(1, a.slot))
    elif a.cmd == "done": cmd_done(a)
    elif a.cmd == "sync": tidy(); print(f"tidied {TASKS}")
    elif a.cmd == "launch": launch(a.task_dir, max(1, a.slot))
    elif a.cmd == "other": launch_other(max(1, a.slot))
    elif a.cmd == "home": launch_other(max(1, a.slot), "home")


if __name__ == "__main__":
    main()
