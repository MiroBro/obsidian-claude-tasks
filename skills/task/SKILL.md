---
name: task
description: Start, list, open or finish a work task (an issue, a bug, a feature, triage, research, anything) with its own Obsidian notes folder and its own Claude session in Obsidian's Tasks sidebar. Use when the user says they took on / started / picked up a task, issue or piece of research, asks to finish or close one, or runs /task.
---

# /task

The task system is driven by `tsk`. Run it as `tsk …` in Git Bash or PowerShell; `tsk --help` lists the commands. If `tsk` isn't on the PATH, it is `~/.local/bin/tsk`.

Its settings are in `~/.local/share/tsk/config.json`: the Obsidian vault, the folder that holds the project folders (`checkoutRoot`), the named project folders a task can work in (`checkouts`), and optionally a Linear workspace and issue prefix. Read it when you need a path.

Each task is a folder `<vault>/Tasks/<icon> <KEY> - <Title>/` with `0. Summary.md` (very short index + frontmatter), `1. Research.md` and `2. Execution.md`.

tsk never creates worktrees or branches and never switches a checkout's branch. Don't do that yourself either unless the user asks.

## Starting a task ("/task ABC-12", "/task I'm fixing the login bug", "new research task about …")

1. Work out from the user's words:
   - **type**: the kind of work, never its status: Bug, Task, Feature, Epic, Triage, Project or Other (research, planning, a question to look into).
   - **key**: the issue's identifier, if there is one.
   - **title**: short, 3 to 7 words.
   - **worktree**: a name from `checkouts`. Leave it out for the default (`main` if it exists). Use `none` for work that needs no code.
   - **branch**: only if the user names one. tsk records it and says if the checkout is on another branch.
   - **Triage** is one long-lived task. If `tsk list` already shows one, point the user to it instead of creating another. Each day it opens, tsk makes `Days/<date>/0. Summary.md` and starts a fresh session. Its standing rules are in `1. Instructions.md`, which the user edits.
   - **Project** is a long-lived hub for general work on one project, pinned in the sidebar, with `0. Summary.md`, `1. Notes.md` and `2. Log.md`. Only create one when the user asks for it.
2. Read the issue and any links the user gives, with the tools you have.
3. Run `tsk new --type … --title "…" [--key ABC-12] [--worktree NAME|none] [--branch …] [--icon …]`.
4. Fill the notes from what you gathered. Keep the frontmatter in `0. Summary.md` intact.
   - **0. Summary.md**: problem (1 to 2 lines), approach if known, status, next, links. Readable in 10 seconds.
   - **1. Research.md**: findings, decisions, links, open questions.
   - **2. Execution.md**: plan as checkboxes, and a dated log.
   Don't invent facts; leave a section short rather than padding it.
5. Tell the user the folder, the checkout, and how to open it, as `tsk new` printed it.

## Other requests
- "what am I working on" → `tsk list` (`--all` includes finished ones).
- "open / continue <task>" → click it in the Tasks sidebar, or `tsk go <query>` in a terminal.
- "a second Claude in <task>" → "+ New Claude" under the task in the sidebar, or `tsk go <query> --slot 2`.
- "I'm done with <task>" → update `0. Summary.md` and add a final log line in `2. Execution.md`, then run `tsk done <query>`. It moves the folder to `Tasks/Archive/`. Don't delete anything, and don't change the issue itself unless asked.
