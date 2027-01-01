import argparse, datetime, hashlib, importlib.util, json, os, shutil, sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
HOME = Path.home()
STATE = HOME / ".local" / "share" / "tsk"
CONFIG_FILE = STATE / "config.json"
INSTALLED_FILE = STATE / "installed.json"
LAUNCHERS = HOME / ".local" / "bin"
CLAUDE_SETTINGS = HOME / ".claude" / "settings.json"
HOOKS = (
    ("SessionStart", None, "tsk-session.py", "", "$TSK_BASE_SESSION$TSK_OTHER_SLOT$TSK_HOST"),
    ("Stop", None, "tsk-title.py", "waiting", "$TSK_STATE_FILE"),
    ("Notification", None, "tsk-title.py", "waiting", "$TSK_STATE_FILE"),
    ("UserPromptSubmit", None, "tsk-title.py", "clear", "$TSK_STATE_FILE"),
    ("PostToolUse", "*", "tsk-title.py", "clear", "$TSK_STATE_FILE"),
)


def read_json(path, default):
    if not path.exists():
        return default
    try:
        return json.loads(path.read_text(encoding="utf-8-sig"))
    except ValueError as error:
        sys.exit(f"{path} is not valid JSON ({error}). Nothing was installed.")


def write_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def digest(path):
    return hashlib.sha256(path.read_bytes().replace(b"\r\n", b"\n")).hexdigest()


def settings_from(args):
    config = read_json(CONFIG_FILE, {})
    if args.vault:
        config["vault"] = str(Path(args.vault).resolve())
    if not config.get("vault"):
        sys.exit("First install: pass --vault with the path of your Obsidian vault.")
    vault = Path(config["vault"])
    if not (vault / ".obsidian").is_dir():
        sys.exit(f"{vault} is not an Obsidian vault (it has no .obsidian folder).")
    if args.checkout_root:
        config["checkoutRoot"] = str(Path(args.checkout_root).resolve())
    for pair in args.checkout:
        name, _, folder = pair.partition("=")
        config.setdefault("checkouts", {})[name] = folder or name
    if args.linear:
        workspace, _, prefix = args.linear.partition(":")
        config["linear"] = {"workspace": workspace, "prefix": prefix.upper()}
    config["python"] = sys.executable
    config.setdefault("claude", shutil.which("claude.exe") or str(LAUNCHERS / "claude.exe"))
    config.setdefault("checkoutRoot", str(vault.parent))
    config.setdefault("checkouts", {})
    config.setdefault("otherDir", str(STATE / "other"))
    config.setdefault("homeDir", str(vault / "Home"))
    return config


def planned_files(vault):
    targets = (
        ("bin", STATE / "bin"),
        ("plugins", vault / ".obsidian" / "plugins"),
        ("skills", HOME / ".claude" / "skills"),
        ("templates", vault / "Tasks" / "_templates"),
    )
    for folder, target in targets:
        for source in sorted((ROOT / folder).rglob("*")):
            if source.is_file() and "__pycache__" not in source.parts:
                yield folder, source, target / source.relative_to(ROOT / folder)


def with_hooks(settings):
    python = Path(sys.executable).as_posix()
    scripts = (STATE / "bin").as_posix()
    hooks = settings.setdefault("hooks", {})
    for event, matcher, script, argument, guard in HOOKS:
        kept = []
        for group in hooks.get(event, []):
            others = [hook for hook in group.get("hooks", []) if script not in hook.get("command", "")]
            if others:
                kept.append({**group, "hooks": others})
        command = f'[ -z "{guard}" ] || "{python}" -I -S "{scripts}/{script}" {argument}'.rstrip()
        entry = {"hooks": [{"type": "command", "command": f"{command} 2>/dev/null || true", "timeout": 5}]}
        hooks[event] = [*kept, {"matcher": matcher, **entry} if matcher else entry]
    settings.setdefault("statusLine", {"type": "command", "command": f'"{python}" -I -S "{scripts}/tsk-statusline.py"'})
    return settings


def main():
    parser = argparse.ArgumentParser(description="Install or update the Obsidian + Claude Code task workspace.")
    parser.add_argument("--vault", help="your Obsidian vault (needed the first time)")
    parser.add_argument("--checkout-root", help="folder that holds your project folders (default: the vault's parent)")
    parser.add_argument("--checkout", action="append", default=[], metavar="NAME=FOLDER", help="a project folder tasks can work in; call the default one main")
    parser.add_argument("--linear", metavar="WORKSPACE:PREFIX", help="turn issue keys such as ABC-12 into Linear links")
    parser.add_argument("--dry-run", action="store_true", help="show what would change and write nothing")
    parser.add_argument("--force", action="store_true", help="also replace files that differ from what was last installed")
    args = parser.parse_args()

    if os.name != "nt":
        sys.exit("This version only works on Windows.")
    missing = [package for module, package in (("yaml", "pyyaml"), ("winpty", "pywinpty")) if not importlib.util.find_spec(module)]
    if missing:
        sys.exit(f'Missing Python packages. Run: "{sys.executable}" -m pip install {" ".join(missing)}')

    config = settings_from(args)
    vault = Path(config["vault"])
    installed = read_json(INSTALLED_FILE, {})
    original_settings = read_json(CLAUDE_SETTINGS, {})
    claude_settings = with_hooks(json.loads(json.dumps(original_settings)))

    changes, edited = [], []
    for folder, source, target in planned_files(vault):
        if target.exists():
            if digest(target) == digest(source) or folder == "templates":
                continue
            if installed.get(str(target)) != digest(target):
                edited.append(target)
        changes.append((source, target))

    for _, target in changes:
        print(("replace  " if target.exists() else "add      ") + str(target))
    if claude_settings != original_settings:
        print(f"update   {CLAUDE_SETTINGS} (hooks, and a status line if you have none)")
    if edited and not args.force:
        print("\nThese differ from what this installer last put there, so they may hold your own changes:")
        for target in edited:
            print(f"  {target}")
        print("Compare them with this repo first. Then run again with --force; the old files are backed up.")
        if not args.dry_run:
            sys.exit("Nothing was installed.")
    if args.dry_run:
        print("\nDry run: nothing was written.")
        return

    backup = STATE / "backup" / datetime.datetime.now().strftime("%Y-%m-%d_%H%M%S")
    for number, (source, target) in enumerate(changes):
        if target.exists():
            saved = backup / f"{number:03d}_{target.parent.name}_{target.name}"
            saved.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(target, saved)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, target)
    if claude_settings != original_settings:
        if CLAUDE_SETTINGS.exists():
            backup.mkdir(parents=True, exist_ok=True)
            shutil.copy2(CLAUDE_SETTINGS, backup / "settings.json")
        write_json(CLAUDE_SETTINGS, claude_settings)
    write_json(CONFIG_FILE, config)
    write_json(INSTALLED_FILE, {str(target): digest(source) for folder, source, target in planned_files(vault) if folder != "templates"})
    for folder in (config["otherDir"], config["homeDir"], vault / "Tasks"):
        Path(folder).mkdir(parents=True, exist_ok=True)
    LAUNCHERS.mkdir(parents=True, exist_ok=True)
    script = STATE / "bin" / "tsk.py"
    (LAUNCHERS / "tsk.cmd").write_text(f'@"{sys.executable}" "{script}" %*\n', encoding="utf-8")
    (LAUNCHERS / "tsk").write_text(f'#!/bin/sh\nexec "{Path(sys.executable).as_posix()}" "{script.as_posix()}" "$@"\n', encoding="utf-8", newline="\n")

    print(f"\nInstalled. Settings: {CONFIG_FILE}")
    if backup.exists():
        print(f"Replaced files were saved in {backup}")
    print("In Obsidian, turn on 'Tasks & terminals' and 'Task colors' under Settings > Community plugins.")
    print("If they were already on, reload Obsidian. That closes every Claude running inside it.")


if __name__ == "__main__":
    main()
