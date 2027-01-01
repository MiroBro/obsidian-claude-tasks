import json, os, re, subprocess, sys
from pathlib import Path

STATUS_DIR = Path.home() / ".local" / "share" / "tsk" / "status"


def git_dir(start):
    p = Path(start)
    for d in [p, *p.parents]:
        g = d / ".git"
        if g.is_dir():
            return g
        if g.is_file():
            try:
                return Path(g.read_text(encoding="utf-8").split("gitdir:", 1)[1].strip())
            except (OSError, IndexError):
                return None
    return None


def branch_of(start):
    g = git_dir(start) if start else None
    if not g:
        return ""
    try:
        head = (g / "HEAD").read_text(encoding="utf-8").strip()
    except OSError:
        return ""
    return head[len("ref: refs/heads/"):] if head.startswith("ref: refs/heads/") else head[:7]


def git(cwd, *args):
    try:
        r = subprocess.run(["git", "--no-optional-locks", "-C", cwd, *args], capture_output=True,
                           text=True, encoding="utf-8", errors="replace", timeout=5,
                           creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        return r.stdout if r.returncode == 0 else ""
    except (OSError, subprocess.SubprocessError):
        return ""


def save_status(data, cwd, branch):
    remote, staged, modified = "", 0, 0
    if branch:
        remote = git(cwd, "remote", "get-url", "origin").strip()
        remote = re.sub(r"^git@([^:]+):", r"https://\1/", remote)
        remote = re.sub(r"\.git$", "", remote)
        staged = len([l for l in git(cwd, "diff", "--cached", "--name-only").splitlines() if l.strip()])
        modified = len([l for l in git(cwd, "diff", "--name-only").splitlines() if l.strip()])
    STATUS_DIR.mkdir(parents=True, exist_ok=True)
    out = dict(data, tsk_git={"branch": branch, "remote": remote, "staged": staged, "modified": modified})
    path = STATUS_DIR / f"{data['session_id']}.json"
    tmp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(out), encoding="utf-8")
    os.replace(tmp, path)


def main():
    raw = sys.stdin.buffer.read().decode("utf-8", "replace")
    try:
        data = json.loads(raw) if raw.strip() else {}
    except ValueError:
        data = {}
    model = (data.get("model") or {}).get("display_name") or "?"
    cost = (data.get("cost") or {}).get("total_cost_usd") or 0
    cwd = (data.get("workspace") or {}).get("current_dir") or data.get("cwd") or ""
    base = os.path.basename(str(cwd).rstrip("\\/")) or os.path.basename(os.getcwd())
    branch = branch_of(cwd) if cwd and os.path.isdir(cwd) else ""
    if data.get("session_id") and os.environ.get("TSK_STATE_FILE"):
        try:
            save_status(data, cwd, branch)
        except (OSError, ValueError, TypeError):
            pass
    line = f"{model} | ${float(cost):.2f} | {base}" + (f" ({branch})" if branch else "")
    sys.stdout.buffer.write(line.encode("utf-8"))
    sys.stdout.flush()


if __name__ == "__main__":
    main()
