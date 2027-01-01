# Obsidian + Claude Code task workspace

Run Claude Code inside Obsidian. Each task gets its own notes folder, its own Claude conversation and its own layout.

- **Tasks sidebar:** click a task to switch to its notes and its Claude. Claudes keep running in the background, and a dot shows when one is waiting for you.
- **Reader:** the conversation as formatted, selectable text, with a message box. It opens with the last 20 messages and loads older ones when you ask.
- **Side threads:** select text in a reply and ask about it without adding to the main conversation.
- **`/task` skill:** tell Claude what you're working on, and it creates the folder and notes.

This is a personal setup shared as is. **Windows only.** The Reader depends on Claude Code's transcript files, whose format is undocumented, so a Claude Code update can break it.

## Requirements

- Obsidian, [Claude Code](https://claude.com/claude-code) and Git for Windows
- Python 3.10 or newer, with `pip install pyyaml pywinpty`

## Install

```
git clone <this repo>
cd obsidian-claude-tasks
python install.py --vault "C:\path\to\your vault" --dry-run
python install.py --vault "C:\path\to\your vault"
```

Then turn on **Tasks & terminals** and **Task colors** under Settings > Community plugins in Obsidian.

Optional settings:

- `--checkout-root "C:\Projects" --checkout main=MyProject` lets tasks work in a project folder.
- `--linear your-workspace:ABC` turns keys such as ABC-12 into Linear links.

The installer adds hooks to `~/.claude/settings.json`. It keeps your other settings and backs the file up first.

## Update

```
git pull
python install.py --dry-run
python install.py
```

Then reload Obsidian. **Reloading closes every Claude running inside it**, so finish what they're doing first. Conversations are kept.

Your settings live in `~/.local/share/tsk/config.json`, which updates keep. Replaced files are saved in `~/.local/share/tsk/backup`. Existing note templates are never replaced.

## For Claude: updating a setup that wasn't installed from this repo

Older copies have their paths written directly in `main.js` and `tsk.py`. To move one over:

1. Find the vault, and read these from the installed files: `VAULT`, `CHECKOUT_ROOT`, `CHECKOUTS`, `OTHER_DIR` and `LINEAR_ISSUE` in `tsk.py`; `WORKTREE_ROOT`, `OTHER_DIR`, `FEEDBACK_DIR` and `PYTHON` in `.obsidian/plugins/tsk/main.js`.
2. Write them to `~/.local/share/tsk/config.json`, in the form of `config.example.json`. Keep `otherDir` exactly as it was: the "Other" conversation is found by that folder's path. If the old setup has a Home or Feedback Claude, set `homeDir` to its folder for the same reason.
3. Run `python install.py --dry-run` and compare each file it lists with the one in this repo. Tell the user about any changes of their own that would be lost.
4. Once they agree, run `python install.py --force`.
5. Ask the user to reload Obsidian. Don't do it yourself: it closes every running Claude, possibly including you.

To take only a bug fix, compare the files in `plugins/tsk` and carry over just that change. Don't copy `reader.js` next to an older `main.js` without checking that they still match.

## What's where

| Folder | Installed to |
|---|---|
| `plugins/` | `<vault>/.obsidian/plugins/` |
| `bin/` | `~/.local/share/tsk/bin/` |
| `skills/task/` | `~/.claude/skills/task/` |
| `templates/` | `<vault>/Tasks/_templates/` |

`plugins/tsk/lib/` is [xterm.js](https://github.com/xtermjs/xterm.js) and its addons, under the MIT licence.
