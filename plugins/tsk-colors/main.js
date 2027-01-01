// Task colors: tints tabs and sidebar entries of notes inside Tasks/<task>/ with that
// task's colour, read from the `color:` frontmatter of Tasks/<task>/0. Summary.md (the same
// colour tsk gives the task's Tabby tab). Finished tasks live in Tasks/Archive/<task>/ and are
// tinted the same way. Plain JS, no build step.
const { Plugin } = require("obsidian");

// Group 1: the task folder's path, group 2: its name.
const TASK_PATH = /^(Tasks\/(?:Archive\/)?([^/]+))\//;

module.exports = class TaskColors extends Plugin {
  onload() {
    this.styleEl = document.head.createEl("style", { attr: { id: "tsk-colors-css" } });
    const refresh = () => this.refresh();
    this.app.workspace.onLayoutReady(refresh);
    this.registerEvent(this.app.workspace.on("layout-change", refresh));
    this.registerEvent(this.app.workspace.on("file-open", refresh));
    this.registerEvent(this.app.metadataCache.on("resolved", refresh));
    this.registerEvent(this.app.metadataCache.on("changed", refresh));
    this.registerEvent(this.app.vault.on("rename", refresh));
  }

  onunload() {
    this.styleEl?.remove();
    this.app.workspace.iterateAllLeaves((leaf) => {
      leaf.tabHeaderEl?.classList.remove("tsk-colored");
      leaf.tabHeaderEl?.style.removeProperty("--tsk-color");
      leaf.tabHeaderInnerTitleEl?.setText(leaf.getDisplayText());
    });
  }

  colorOf(taskPath) {
    const summary = this.app.vault.getAbstractFileByPath(`${taskPath}/0. Summary.md`)
      ?? this.app.vault.getAbstractFileByPath(`${taskPath}/Summary.md`);
    const color = summary && this.app.metadataCache.getFileCache(summary)?.frontmatter?.color;
    return typeof color === "string" && /^#[0-9a-fA-F]{3,8}$/.test(color) ? color : null;
  }

  // Short tab label from the folder name "<icon> <KEY> - <title>": "<icon> <KEY>",
  // or "<icon> <title>" when there's no key (e.g. "🧭 Bug triage").
  labelOf(taskName) {
    const parts = taskName.split(" - ");
    return parts[0];
  }

  refresh() {
    // Tabs: tint the header of every open note that lives in a task folder, and title it
    // "<icon> <KEY or title> · <note>" (e.g. "📝 SCP-2212 · Summary") instead of just "Summary".
    this.app.workspace.iterateAllLeaves((leaf) => {
      const el = leaf.tabHeaderEl;
      // Tabs not shown yet are placeholders with no view.file, so read the saved view state.
      const vs = leaf.getViewState();
      if (!el || vs.type === "tsk-terminal" || vs.type === "tsk-reader") return; // the tsk plugin tints its own tabs
      const filePath = leaf.view?.file?.path ?? vs.state?.file;
      const file = typeof filePath === "string" ? { path: filePath, basename: filePath.split("/").pop().replace(/\.md$/, "") } : null;
      const m = file?.path.match(TASK_PATH);
      const task = m && !m[2].startsWith("_") && m[1] !== "Tasks/Archive" ? m[2] : null;
      const color = task ? this.colorOf(m[1]) : null;
      el.classList.toggle("tsk-colored", !!color);
      if (color) el.style.setProperty("--tsk-color", color);
      else el.style.removeProperty("--tsk-color");
      const titleEl = leaf.tabHeaderInnerTitleEl;
      if (titleEl && task) {
        const label = this.labelOf(task);
        const day = file.path.match(/\/Days\/([^/]+)\//);
        const note = day ? day[1] : file.basename.replace(/^\d+\.\s*/, "");
        const text = label ? `${label} · ${note}` : note;
        if (titleEl.textContent !== text) titleEl.setText(text);
      }
    });

    // Sidebar: one rule per task folder, generated from the colours.
    const rules = [];
    const dirs = ["Tasks", "Tasks/Archive"].flatMap((p) => this.app.vault.getAbstractFileByPath(p)?.children ?? []);
    for (const child of dirs) {
      if (!child.children || child.name.startsWith("_") || child.path === "Tasks/Archive") continue;
      const color = this.colorOf(child.path);
      if (!color) continue;
      const p = child.path.replace(/["\\]/g, "\\$&");
      rules.push(
        `.nav-folder-title[data-path="${p}"] { --tsk-color: ${color}; background: color-mix(in srgb, ${color} 22%, transparent); box-shadow: inset 3px 0 0 ${color}; }`,
        `.nav-file-title[data-path^="${p}/"], .nav-folder-title[data-path^="${p}/"] { background: color-mix(in srgb, ${color} 10%, transparent); }`
      );
    }
    rules.push(
      // Every task tab carries its colour; the selected one is the same colour, brighter.
      `.workspace-tab-header.tsk-colored .workspace-tab-header-inner { background: color-mix(in srgb, var(--tsk-color) 28%, transparent) !important; box-shadow: inset 0 -2px 0 color-mix(in srgb, var(--tsk-color) 70%, transparent); border-radius: var(--radius-s) var(--radius-s) 0 0; }`,
      `.workspace-tab-header.tsk-colored:hover .workspace-tab-header-inner { background: color-mix(in srgb, var(--tsk-color) 38%, transparent) !important; }`,
      `.workspace-tab-header.tsk-colored.is-active .workspace-tab-header-inner { background: color-mix(in srgb, var(--tsk-color) 58%, transparent) !important; box-shadow: inset 0 -3px 0 var(--tsk-color); }`,
      `.workspace-tab-header.tsk-colored.is-active .workspace-tab-header-inner-title { color: var(--text-normal); font-weight: var(--font-semibold); }`
    );
    const css = rules.join("\n");
    if (this.styleEl.textContent !== css) this.styleEl.textContent = css;
  }
};
