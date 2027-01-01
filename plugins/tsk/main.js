// tsk: tasks and their terminals in Obsidian. Plain JS, no build step.
//
// - A "Tasks" sidebar lists the task folders under Tasks/ (the ones `tsk` creates).
// - Each task has its own layout of the main area: its notes on the left, its terminals
//   on the right. Clicking a task in the sidebar swaps the main area to that task's
//   layout. Terminals keep running in the background while another task is shown.
// - A task's Claude runs `tsk launch <task folder>` (the same as its Tabby profile did), so it
//   starts or resumes the task's Claude session in its worktree. The plugin starts it in the
//   background: you talk to it through its "Reader" (reader.js), its conversation as selectable
//   markdown, where you can also ask side questions about any line in threads docked under that
//   line. Its terminal opens only when you click "Claude n" in the sidebar.
// - Terminals are xterm.js, driven by pty-helper.py (pywinpty, Windows ConPTY), because
//   node-pty needs a native build for Obsidian's Electron.
const { Plugin, ItemView, Menu, Notice, Modal, FuzzySuggestModal, PluginSettingTab, Setting, MarkdownRenderer, loadPrism, setIcon, debounce } = require("obsidian");
const path = require("path");
const os = require("os");
const fs = require("fs");
const cp = require("child_process");
const nodeCrypto = require("crypto");

const VIEW_TASKS = "tsk-tasks";
const VIEW_TERM = "tsk-terminal";
const VIEW_READER = "tsk-reader";
const VIEW_AGENT = "tsk-agent";
const TASKS_DIR = "Tasks";
const HOME = os.homedir();
const TSK = path.join(HOME, ".local", "share", "tsk", "bin", "tsk.py");
const CONFIG_FILE = path.join(HOME, ".local", "share", "tsk", "config.json");
const CONFIG = (() => {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8").replace(/^\uFEFF/, ""));
  } catch (e) {
    new Notice(`tsk: cannot read ${CONFIG_FILE} (${e.message}). Run install.py first.`, 0);
    return {};
  }
})();
const WORKTREE_ROOT = CONFIG.checkoutRoot || CONFIG.vault || HOME;
const PYTHON = CONFIG.python || "python.exe";
const STATE_DIR = path.join(HOME, ".local", "share", "tsk", "state");
const SHELL = ["powershell.exe", "-NoLogo"];
const HOME_ID = "home";   // the layout shown when no task is selected
const OTHER_COLOR = "#e8749c";
const OTHER_ID = "other"; // plain Claude with no task (`tsk other`)
const DONE_ID = "done";   // the collapsible "Done" group of finished tasks in the sidebar
const HIDDEN_ID = "hidden"; // the collapsible "Hidden" group: parked tasks (`hidden: true` in the summary)
const MY_NOTES = "3. My notes.md"; // your own ad hoc notes for a task, made on first use
const ICONS = { Bug: "🐞", Task: "🔧", Feature: "🚀", Epic: "🚀", Triage: "🧭", Project: "🧜‍♀️", Other: "🎀" };
const isPinnedProject = (t) => t.meta.type === "Project" && t.meta.status !== "done" && !t.meta.hidden;

// Layouts from before terminals and notes shared one tab group: if the main area is just
// side-by-side tab groups and one of them has a terminal, merge them all into that group
// (Claude first, then My notes, then the rest). Returns the new layout, or null if unchanged.
function mergeIntoClaudeGroup(main) {
  const kids = main?.children;
  if (!main || main.type !== "split" || !Array.isArray(kids) || kids.length < 2 || !kids.every((k) => k.type === "tabs")) return null;
  const target = kids.find((k) => k.children?.some((l) => l.state?.type === VIEW_TERM));
  if (!target) return null;
  const leaves = kids.flatMap((k) => k.children || []);
  const sid = (l) => l.state?.state?.sid || "";
  const rank = (l) => l.state?.type === VIEW_TERM
    ? (isClaudeSid(sid(l)) ? 0 : 2)
    : String(l.state?.state?.file || "").endsWith("/" + MY_NOTES) ? 1 : 3;
  const ordered = leaves.map((l, i) => [l, i]).sort((x, y) => rank(x[0]) - rank(y[0]) || x[1] - y[1]).map((x) => x[0]);
  const copy = JSON.parse(JSON.stringify(main));
  copy.children = [{ ...JSON.parse(JSON.stringify(target)), children: JSON.parse(JSON.stringify(ordered)), currentTab: 0 }];
  return copy;
}

// Claudes run in the background and you talk to them through their Readers, so a layout never
// opens a Claude terminal by itself: each one becomes its Reader (dedupeLeaves drops a second copy).
// Shell terminals stay. Returns a new layout, or null if there was no Claude terminal.
function readerize(main) {
  let changed = false;
  const walk = (n) => {
    if (n?.type === "leaf" && n.state?.type === VIEW_TERM && isClaudeSid(n.state.state?.sid)) {
      n.state = { type: VIEW_READER, state: { sid: n.state.state.sid } };
      changed = true;
    }
    for (const c of n?.children || []) walk(c);
  };
  const copy = main && JSON.parse(JSON.stringify(main));
  walk(copy);
  return changed ? copy : null;
}

// A task's Claude terminals: "claude:<task>" (the task's own session) and "claude:<task>:<n>"
// for extra parallel sessions (n >= 2), each resuming its own conversation via `tsk launch --slot n`.
// 🎀 Other works the same way: "other" is its main Claude, "claude:other:<n>" its extras
// (`tsk other --slot n`).
// Each Claude in a task (1, 2, 3…) has its own colour, shared by its terminal tab, its Reader and
// their sidebar entries, so you can tell "Claude 1" from "Claude 3" at a glance.
const SLOT_COLORS = ["#4f9dff", "#ff9f43", "#2ecc71", "#b57bff", "#ff6b9a", "#22c3d6"];
const slotColorOf = (n) => SLOT_COLORS[(n - 1) % SLOT_COLORS.length];

const isClaudeSid = (sid) => isHub(sid) || String(sid).startsWith("claude:");
const claudeNum = (sid) => String(sid).startsWith("claude:") ? Number(sid.split(":")[2] || 1) : 1;
const PAIR_SHELL = /^shell:([^:]+):claude(\d+)$/;
const isPairShellSid = (sid) => PAIR_SHELL.test(String(sid));

const CLAUDE_BIN = CONFIG.claude || path.join(HOME, ".local", "bin", "claude.exe");
const OTHER_DIR = CONFIG.otherDir || path.join(HOME, ".local", "share", "tsk", "other");
const SESSIONS_FILE = path.join(HOME, ".local/share/tsk/sessions.json"); // task session -> newest after /clear (tsk-session hook)
const SESSION_START_GRACE_MS = 120000;
// Extra Other Claudes: slot n starts as session uuid5(OTHER_NS, "claude-n") (same as `tsk other --slot n`),
// and every session they run is listed in OTHER_SLOTS_FILE (tsk-session hook).
const OTHER_NS = "8f1ae558-81ae-469b-8fbc-7d63f0bfd72c";
const OTHER_SLOTS_FILE = path.join(HOME, ".local/share/tsk/other-slots.json");
const HOME_DIR = CONFIG.homeDir || path.join(CONFIG.vault || HOME, "Home");
const HOME_NS = "37803489-2721-41bd-a40b-015454a7cf94";
const HOME_COLOR = "#f0883e";
const HUBS = {
  [OTHER_ID]: { dir: OTHER_DIR, ns: OTHER_NS, cmd: "other", name: "🎀 Other", color: OTHER_COLOR },
  [HOME_ID]: { dir: HOME_DIR, ns: HOME_NS, cmd: "home", name: "🏠 Home", color: HOME_COLOR },
};
const isHub = (id) => Object.prototype.hasOwnProperty.call(HUBS, String(id));
const THREAD_CWD = path.join(HOME, ".local/share/tsk/threads-cwd");     // where Reader thread forks run
const LINEAR = CONFIG.linear?.workspace && /^\w+$/.test(CONFIG.linear?.prefix || "") ? CONFIG.linear : null;
const ISSUE_REF = LINEAR ? new RegExp(`(?<![\\w&/#-])(${LINEAR.prefix}-\\d+)(?![\\w-])`, "g") : /(?!)/g;
const ISSUE_URL = (key) => `https://linear.app/${LINEAR?.workspace}/issue/${key}`;

// Python's uuid.uuid5, which `tsk launch` uses for the ids of extra Claude slots and triage days.
function uuid5(ns, name) {
  const h = nodeCrypto.createHash("sha1").update(Buffer.concat([Buffer.from(ns.replace(/-/g, ""), "hex"), Buffer.from(name, "utf8")])).digest();
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

const rid = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("");

// ---------------------------------------------------------------- terminal sessions

// Click-able "ABC-12" Linear issue keys in a terminal. Maps string positions back to cell
// columns, since emoji and other wide characters take two cells.
function issueLinkProvider(term) {
  return {
    provideLinks(y, done) {
      const line = term.buffer.active.getLine(y - 1);
      if (!line) return done(undefined);
      let text = "";
      const col = []; // col[i]: 1-based cell column of text[i]
      for (let x = 0; x < line.length; x++) {
        const cell = line.getCell(x);
        if (!cell || cell.getWidth() === 0) continue;
        const ch = cell.getChars() || " ";
        for (let k = 0; k < ch.length; k++) col.push(x + 1);
        text += ch;
      }
      const links = [];
      for (const m of text.matchAll(ISSUE_REF)) {
        const end = m.index + m[0].length - 1;
        links.push({
          text: m[0],
          range: { start: { x: col[m.index], y }, end: { x: col[end], y } },
          activate: () => require("electron").shell.openExternal(ISSUE_URL(m[1])),
        });
      }
      done(links.length ? links : undefined);
    },
  };
}

function pathLinkProvider(term) {
  return {
    provideLinks(y, done) {
      const line = term.buffer.active.getLine(y - 1);
      if (!line) return done(undefined);
      let text = "";
      const col = [];
      for (let x = 0; x < line.length; x++) {
        const cell = line.getCell(x);
        if (!cell || cell.getWidth() === 0) continue;
        const ch = cell.getChars() || " ";
        for (let k = 0; k < ch.length; k++) col.push(x + 1);
        text += ch;
      }
      const links = [];
      const fs = require("fs");
      for (const m of text.matchAll(/[A-Za-z]:[\\/][^<>"|?*]*/g)) {
        let candidate = m[0].replace(/\s+$/, "");
        for (let tries = 0; tries < 60 && candidate.length > 3; tries++) {
          const file = candidate.replace(/[\s.,;:!)\]'`]+$/, "");
          let exists = false;
          try { exists = file.length > 3 && fs.existsSync(file); } catch (_) {}
          if (exists) {
            links.push({
              text: file,
              range: { start: { x: col[m.index], y }, end: { x: col[m.index + file.length - 1], y } },
              activate: (e) => (e && (e.ctrlKey || e.metaKey) ? require("electron").shell.showItemInFolder(file) : require("electron").shell.openPath(file)),
            });
            break;
          }
          const cut = Math.max(candidate.lastIndexOf(" "), candidate.lastIndexOf(":"), candidate.lastIndexOf(")"), candidate.lastIndexOf(","));
          if (cut <= 2) break;
          candidate = candidate.slice(0, cut);
        }
      }
      done(links.length ? links : undefined);
    },
  };
}

class Session {
  // sid: "claude:<task session uuid>[:<n>]", "claude:other:<n>", "shell:<task uuid or other>:<n>" or "other".
  constructor(plugin, sid) {
    this.plugin = plugin;
    this.sid = sid;
    this.title = "";
    this.proc = null;
    this.exited = false;
    this.listeners = new Set();
    this.el = createDiv({ cls: "tsk-term-host" });
    const { Terminal } = plugin.lib.xterm;
    this.term = new Terminal({
      allowProposedApi: true,
      fontFamily: plugin.settings.fontFamily,
      fontSize: plugin.termFontSize(),
      lineHeight: 1, // above 1, block characters (Claude's logo, bars) get gaps between rows
      scrollback: 20000,
      cursorBlink: true,
      macOptionIsMeta: plugin.settings.optionIsMeta,
      macOptionClickForcesSelection: true,
      theme: plugin.theme(),
      // Hyperlinks programs embed in their output (OSC 8, e.g. Claude's [text](url) links): open them
      // straight away like plain URLs, instead of xterm's default "could be dangerous" confirm().
      // Only web, mail and Obsidian links; anything else is ignored.
      linkHandler: {
        allowNonHttpProtocols: true,
        activate: (_e, uri) => {
          if (/^(https?|mailto|obsidian):/i.test(uri)) require("electron").shell.openExternal(uri);
        },
      },
    });
    this.fit = new plugin.lib.fit.FitAddon();
    this.term.loadAddon(this.fit);
    const u11 = new plugin.lib.unicode11.Unicode11Addon();
    this.term.loadAddon(u11);
    this.term.unicode.activeVersion = "11";
    this.term.loadAddon(new plugin.lib.webLinks.WebLinksAddon((_e, uri) => require("electron").shell.openExternal(uri)));
    this.term.registerLinkProvider(issueLinkProvider(this.term));
    this.term.registerLinkProvider(pathLinkProvider(this.term));
    this.waitFlag = false;
    this.busy = false;
    this.stateFile = isClaudeSid(sid) ? path.join(STATE_DIR, `${sid.replace(/[^\w.-]/g, "_")}.txt`) : null;
    this.stateSeen = "";
    this.el.addEventListener("focusin", () => this.seen());
    this.term.onTitleChange((t) => { this.title = t; this.changed(); });
    this.term.onData((d) => this.input(d));
    this.term.onBinary((d) => this.proc?.stdin.write(Buffer.from(d, "binary")));
    // Tell the program the new size once resizing settles: a burst of resizes while Obsidian
    // lays out a pane makes Claude redraw for widths that don't last, which garbles the screen.
    this.term.onResize(() => {
      clearTimeout(this.resizeTimer);
      this.resizeTimer = setTimeout(() => this.proc?.stdio[3]?.write(`${this.term.cols} ${this.term.rows}\n`), 60);
    });
    this.term.attachCustomKeyEventHandler((e) => this.key(e));
    this.opened = false;
    // The program starts once the terminal has been fitted to its pane (see refit), so it
    // never draws its first screen at xterm's default 80x24 and then gets resized.
    this.pendingStart = true;
  }

  get waiting() { return this.waitFlag || this.title.startsWith("●"); }

  focused() { return document.hasFocus() && (this.el.contains(document.activeElement) || this.plugin.readerInFront(this.sid)); }

  seen() {
    if (!this.waitFlag) return;
    this.waitFlag = false;
    this.changed();
  }

  pollState() {
    if (!this.stateFile || !this.proc) return;
    let text = "";
    try { text = fs.readFileSync(this.stateFile, "utf8"); } catch (_) { return; }
    if (text === this.stateSeen) return;
    this.stateSeen = text;
    const wait = text.startsWith("waiting") && !this.focused();
    const busy = text.startsWith("clear");
    if (wait === this.waitFlag && busy === this.busy) return;
    this.waitFlag = wait;
    this.busy = busy;
    this.changed();
  }

  resetState() {
    this.waitFlag = false;
    this.busy = false;
    this.stateSeen = "";
    if (!this.stateFile) return;
    try { fs.mkdirSync(STATE_DIR, { recursive: true }); fs.writeFileSync(this.stateFile, ""); } catch (_) {}
  }

  spec() { return this.plugin.specFor(this.sid); }

  start() {
    this.pendingStart = false;
    clearTimeout(this.startTimer);
    if (this.proc) return;
    const spec = this.spec();
    if (!spec) {
      this.term.write(`\x1b[31mtsk: no task for ${this.sid}\x1b[0m\r\n`);
      this.exited = true;
      return;
    }
    const env = { ...this.plugin.childEnv(), TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: "tsk-obsidian" };
    // A Claude that exits ends the session (instead of `tsk` dropping to a shell, which would keep
    // running unseen in the background): a Reader message or Enter in the terminal starts it again.
    if (isClaudeSid(this.sid)) env.TSK_NO_SHELL = "1";
    if (this.stateFile) env.TSK_STATE_FILE = this.stateFile;
    this.resetState();
    const helper = path.join(this.plugin.dir, "pty-helper.py");
    const cwd = fs.existsSync(spec.cwd) ? spec.cwd : HOME;
    this.exited = false;
    this.ready = false;
    this.startedAt = Date.now();
    this.proc = cp.spawn(PYTHON, [helper, String(this.term.cols), String(this.term.rows), ...spec.argv],
      { cwd, env, stdio: ["pipe", "pipe", "pipe", "pipe"], windowsHide: true });
    this.proc.stdout.on("data", (b) => {
      this.lastOutput = Date.now();
      this.term.write(b);
    });
    this.proc.stderr.on("data", (b) => this.term.write(b));
    this.proc.stdin.on("error", () => {});
    this.proc.stdio[3].on("error", () => {});
    this.proc.on("exit", (code) => {
      this.proc = null;
      this.exited = true;
      this.waitFlag = false;
      this.busy = false;
      if (this.disposed) return;
      this.term.write(`\r\n\x1b[2m[exited${code ? ` with code ${code}` : ""}; press Enter to start again]\x1b[0m\r\n`);
      this.changed();
    });
    this.proc.on("error", (e) => this.term.write(`\x1b[31mtsk: ${e.message}\x1b[0m\r\n`));
    this.changed();
  }

  input(d) {
    if (this.exited) {
      if (d === "\r") { this.term.reset(); this.start(); }
      return;
    }
    this.proc?.stdin.write(d);
  }

  key(e) {
    // Shift+Enter: newline in Claude's prompt (sent as Esc+Enter, like Claude's /terminal-setup).
    if (e.key === "Enter" && e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
      if (e.type === "keydown") this.input("\x1b\r");
      e.preventDefault();
      return false;
    }
    if (e.type !== "keydown" || !e.ctrlKey || e.altKey || e.metaKey) return true;
    const k = e.key.toLowerCase();
    if (k === "c" && (e.shiftKey || this.term.hasSelection())) {
      if (this.term.hasSelection()) navigator.clipboard.writeText(this.term.getSelection());
      this.term.clearSelection();
      e.preventDefault();
      return false;
    }
    if (k === "v") return false;
    if (k === "k" && e.shiftKey) { this.term.clear(); e.preventDefault(); return false; }
    if (e.key === "=" || e.key === "+") { this.plugin.setFontSize(this.plugin.termFontSize() + 1); e.preventDefault(); return false; }
    if (e.key === "-") { this.plugin.setFontSize(this.plugin.termFontSize() - 1); e.preventDefault(); return false; }
    if (e.key === "0") { this.plugin.setFontSize(0); e.preventDefault(); return false; }
    return true;
  }

  attach(container) {
    container.appendChild(this.el);
    this.refit();
    // The pane may still be getting its final size; fit again once layout has settled.
    requestAnimationFrame(() => requestAnimationFrame(() => this.refit()));
    setTimeout(() => this.refit(), 250);
  }

  // xterm measures the font when it opens, so open only once the element is on screen.
  open() {
    this.term.open(this.el);
    this.opened = true;
    if (this.plugin.settings.webgl) {
      try {
        const gl = new this.plugin.lib.webgl.WebglAddon();
        gl.onContextLoss(() => gl.dispose());
        this.term.loadAddon(gl);
      } catch (e) { console.warn("tsk: WebGL renderer unavailable, using DOM renderer", e); }
    }
  }

  detach() { this.el.detach(); }

  refit() {
    if (!this.el.isConnected || this.el.clientWidth === 0 || this.el.clientHeight === 0) return;
    if (!this.opened) this.open();
    try { this.fit.fit(); } catch (_) {}
    if (this.away) this.settleEnd();
    if (this.pendingStart) {
      // Wait until the pane's size has stopped changing (a new layout takes a few frames).
      clearTimeout(this.startTimer);
      this.startTimer = setTimeout(() => {
        if (!this.pendingStart || this.disposed) return;
        try { this.fit.fit(); } catch (_) {}
        this.pendingStart = false;
        this.start();
      }, 120);
    }
  }

  focus() { this.term.focus(); }

  showPlace(place) {
    if (this.disposed || !this.opened || !place) return;
    if (place.atEnd) { this.term.scrollToBottom(); return; }
    const line = lineOfText(this.term, place.texts);
    if (line >= 0) this.term.scrollToLine(Math.max(0, line - 1));
  }

  settleEnd() {
    if (this.disposed || !this.opened) return;
    if (!this.el.isConnected || !this.el.clientHeight) { this.away = true; return; }
    if (this.away && this.atEnd !== false) this.term.scrollToBottom();
    this.away = false;
    const buffer = this.term.buffer.active;
    this.atEnd = buffer.viewportY >= buffer.baseY;
  }

  repairView() {
    if (this.disposed || !this.opened || this.pendingStart || !this.el.clientHeight) return;
    if (Date.now() - (this.lastOutput || 0) < 400) return;
    const want = this.fit.proposeDimensions();
    const viewport = this.el.querySelector(".xterm-viewport"), screen = this.el.querySelector(".xterm-screen");
    if (!want || !viewport || !screen?.clientHeight) return;
    const wrongSize = want.cols !== this.term.cols || want.rows !== this.term.rows;
    const cell = screen.clientHeight / this.term.rows;
    const shortBy = this.term.buffer.active.length * cell - viewport.scrollHeight;
    if (!wrongSize && shortBy < cell * 1.5) { this.badViews = 0; return; }
    this.badViews = (this.badViews || 0) + 1;
    if (this.badViews < 2 || Date.now() - (this.repairedAt || 0) < 10000) return;
    this.repairedAt = Date.now();
    if (!wrongSize && this.term.rows > 2) this.term.resize(this.term.cols, this.term.rows - 1);
    this.refit();
  }

  onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }

  changed() {
    for (const fn of this.listeners) fn();
    this.plugin.sessionsChanged();
  }

  kill() {
    this.disposed = true;
    clearTimeout(this.startTimer);
    clearTimeout(this.resizeTimer);
    if (this.proc) { try { this.proc.kill("SIGTERM"); } catch (_) {} }
    this.term.dispose();
    this.el.remove();
  }
}

function lineOfText(term, texts) {
  const plain = (s) => String(s || "").replace(/[^\p{L}\p{N}]+/gu, "").toLowerCase();
  const buffer = term.buffer.active, starts = [];
  let all = "";
  for (let i = 0; i < buffer.length; i++) {
    starts.push(all.length);
    all += plain(buffer.getLine(i)?.translateToString(true));
  }
  for (const length of [90, 40]) {
    for (const text of texts) {
      const key = plain(text).slice(0, length);
      if (key.length < 12) continue;
      const at = all.lastIndexOf(key);
      if (at < 0) continue;
      let low = 0, high = starts.length - 1;
      while (low < high) { const mid = (low + high + 1) >> 1; if (starts[mid] <= at) low = mid; else high = mid - 1; }
      return low;
    }
  }
  return -1;
}

// ---------------------------------------------------------------- terminal view (a tab)

class TerminalView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.sid = null;
    this.session = null;
    this.navigation = false;
  }

  getViewType() { return VIEW_TERM; }
  getIcon() { return isClaudeSid(this.sid) ? "bot" : "terminal-square"; }
  getDisplayText() { return this.sid ? this.plugin.sessionLabel(this.sid) : "Terminal"; }
  getState() { return { sid: this.sid }; }

  async setState(state, result) {
    if (state?.sid && state.sid !== this.sid) {
      this.unbind();
      this.sid = state.sid;
      this.bind();
    }
    await super.setState(state, result);
  }

  async onOpen() {
    this.contentEl.addClass("tsk-term-view");
    this.contentEl.empty();
    this.registerDomEvent(this.contentEl, "mousedown", () => this.session?.focus());
    const ro = new ResizeObserver(() => requestAnimationFrame(() => this.session?.refit()));
    ro.observe(this.contentEl);
    this.register(() => ro.disconnect());
    this.bind();
  }

  bind() {
    if (!this.sid || this.session) return;
    this.session = this.plugin.session(this.sid);
    this.session.attach(this.contentEl);
    this.offChange = this.session.onChange(() => this.updateHeader());
    this.updateHeader();
  }

  unbind() {
    this.offChange?.();
    if (this.session?.el.parentElement === this.contentEl) this.session.detach(); // not if another tab has it now
    this.session = null;
  }

  onResize() { this.session?.refit(); }

  focus() { this.session?.focus(); }

  onPaneMenu(menu, source) {
    super.onPaneMenu(menu, source);
    if (isClaudeSid(this.sid)) menu.addItem((i) => i.setTitle("Rename Claude…").setIcon("pencil").setSection("action").onClick(() => this.plugin.renameClaude(this.sid)));
  }

  updateHeader() {
    const text = this.getDisplayText();
    this.leaf.tabHeaderInnerTitleEl?.setText(text);
    if (this.leaf.tabHeaderEl) this.leaf.tabHeaderEl.ariaLabel = text;
    this.plugin.tint(this.leaf, this.sid);
  }

  async onClose() {
    const sid = this.sid;
    this.unbind();
    // Closing the tab yourself ends the terminal; swapping task layouts only hides it, and closing a
    // duplicate tab of it (see dedupeLeaves) leaves it running in the other one.
    const p = this.plugin;
    if (sid && !p.switching && !p.unloading && !p.deduping && !p.shownElsewhere(sid, this.leaf)) p.killSession(sid);
  }
}

// ---------------------------------------------------------------- tasks sidebar

class TasksView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.navigation = false;
  }

  getViewType() { return VIEW_TASKS; }
  getDisplayText() { return "Tasks"; }
  getIcon() { return "list-checks"; }

  async onOpen() {
    // The list redraws often (Claude's terminal title changes several times a second while it
    // works). A redraw between pressing and releasing the mouse replaces the row you pressed, so
    // the click is lost and you'd have to click twice. Hold redraws while the button is down or a
    // note is being dragged, and do them right after.
    const release = () => {
      this.pressed = false;
      if (this.pendingRender) setTimeout(() => { if (!this.pressed && !this.dragFile && this.pendingRender) this.render(); }, 0);
    };
    this.registerDomEvent(this.contentEl, "pointerdown", () => { this.pressed = true; });
    this.registerDomEvent(window, "pointerup", release);
    this.registerDomEvent(window, "pointercancel", release); // a drag starting cancels the pointer
    this.registerDomEvent(window, "dragend", () => { this.dragFile = null; release(); });
    this.render();
  }

  render() {
    if (this.pressed || this.dragFile) { this.pendingRender = true; return; }
    this.pendingRender = false;
    const p = this.plugin;
    const root = this.contentEl;
    root.empty();
    root.addClass("tsk-tasks");

    const bar = root.createDiv({ cls: "tsk-bar" });
    bar.createSpan({ cls: "tsk-bar-title", text: "Tasks" });
    // Your name, shown on your messages in the Reader. Click to change it.
    const who = bar.createDiv({ cls: "tsk-bar-name", attr: { "aria-label": "Your name, shown on your messages in the Reader. Click to change." } });
    setIcon(who.createSpan({ cls: "tsk-bar-name-icon" }), "user");
    who.createSpan({ text: p.userName() });
    who.onclick = () => new NameModal(p.app, "Your name", p.data.userName || p.userName(), (name) => p.setUserName(name),
      { placeholder: "Your name", allowEmpty: true }).open();
    const btn = (icon, label, fn) => {
      const b = bar.createDiv({ cls: "clickable-icon", attr: { "aria-label": label } });
      setIcon(b, icon);
      b.onclick = fn;
      return b;
    };
    btn("plus", "New task (asks Claude in the Other tab)", () => p.newTaskPrompt());

    const list = root.createDiv({ cls: "tsk-list" });
    this.row(list, { id: HOME_ID, icon: "🏠", label: "Home", sub: "a general Claude", color: HOME_COLOR, boxed: true });
    this.row(list, { id: OTHER_ID, icon: "🎀", label: "Other", sub: "Claude without a task", color: OTHER_COLOR, boxed: true });
    for (const t of p.tasks.filter(isPinnedProject)) this.taskRow(list, t, { boxed: true, sub: "project notes & Claude" });
    list.createDiv({ cls: "tsk-sep" });

    const tasks = p.tasks.filter((t) => t.meta.status !== "done" && !t.meta.hidden && !isPinnedProject(t));
    if (!tasks.length) list.createDiv({ cls: "tsk-empty", text: "No active tasks. Start one with /task in Claude." });
    for (const t of tasks) this.taskRow(list, t);

    const hidden = p.tasks.filter((t) => t.meta.status !== "done" && t.meta.hidden);
    if (hidden.length) this.hiddenGroup(list, hidden);

    const finished = p.tasks.filter((t) => t.meta.status === "done");
    if (finished.length) this.doneGroup(list, finished);
  }

  taskRow(list, t, extra = {}) {
    this.row(list, {
      id: t.id, icon: t.icon, label: t.key || t.title, sub: t.key ? t.title : "",
      color: t.color, task: t,
      detail: [t.meta.worktree, t.meta.status && t.meta.status !== "active" ? t.meta.status : null].filter(Boolean).join(" · "),
      ...extra,
    });
  }

  // Parked tasks (still active, just out of the way): a collapsible "Hidden" group. Their rows
  // work like any active task's; right-click → "Unhide" puts one back in the list.
  hiddenGroup(list, hidden) {
    list.createDiv({ cls: "tsk-sep" });
    const open = this.isExpanded(HIDDEN_ID);
    const g = list.createDiv({ cls: "tsk-row tsk-group" });
    setIcon(g.createSpan({ cls: "tsk-chevron" }), open ? "chevron-down" : "chevron-right");
    g.createSpan({ cls: "tsk-icon", text: "🙈" });
    g.createSpan({ cls: "tsk-label tsk-group-label", text: "Hidden" });
    g.createSpan({ cls: "tsk-group-count", text: String(hidden.length) });
    g.onclick = () => this.setExpanded(HIDDEN_ID, !open);
    if (!open) return;
    const box = list.createDiv({ cls: "tsk-done-list" });
    for (const t of hidden) this.taskRow(box, t);
  }

  // Finished tasks (in Tasks/Archive/): a collapsible "Done" group. Each task expands into its
  // folder tree; files open in the Home layout so the task's Claude session isn't restarted.
  doneGroup(list, finished) {
    list.createDiv({ cls: "tsk-sep" });
    const open = this.isExpanded(DONE_ID);
    const g = list.createDiv({ cls: "tsk-row tsk-group" });
    setIcon(g.createSpan({ cls: "tsk-chevron" }), open ? "chevron-down" : "chevron-right");
    g.createSpan({ cls: "tsk-icon", text: "📦" });
    g.createSpan({ cls: "tsk-label tsk-group-label", text: "Done" });
    g.createSpan({ cls: "tsk-group-count", text: String(finished.length) });
    g.onclick = () => this.setExpanded(DONE_ID, !open);
    if (!open) return;
    const box = list.createDiv({ cls: "tsk-done-list" });
    for (const t of finished) this.doneRow(box, t);
  }

  doneRow(list, t) {
    const p = this.plugin;
    const open = this.isExpanded(t.id);
    const el = list.createDiv({ cls: "tsk-row is-done" });
    if (t.color) el.style.setProperty("--tsk-color", t.color);
    setIcon(el.createSpan({ cls: "tsk-chevron" }), open ? "chevron-down" : "chevron-right");
    el.createSpan({ cls: "tsk-icon", text: t.icon });
    const text = el.createDiv({ cls: "tsk-text" });
    text.createDiv({ cls: "tsk-label", text: t.key || t.title });
    if (t.key) text.createDiv({ cls: "tsk-sub", text: t.title });
    if (t.meta.finished) text.createDiv({ cls: "tsk-detail", text: `finished ${t.meta.finished}` });
    el.onclick = () => this.setExpanded(t.id, !open);
    el.oncontextmenu = (e) => {
      e.preventDefault();
      const m = new Menu();
      m.addItem((i) => i.setTitle("Open summary").setIcon("file-text").onClick(() => {
        const f = p.app.vault.getAbstractFileByPath(t.summary);
        if (f) p.openArchived(f);
      }));
      m.addItem((i) => i.setTitle("Reveal notes in file explorer").setIcon("folder-open").onClick(() => {
        const f = p.app.vault.getAbstractFileByPath(t.folder);
        const fe = p.app.internalPlugins?.getPluginById?.("file-explorer")?.instance;
        if (f && fe?.revealInFolder) fe.revealInFolder(f);
      }));
      m.showAtMouseEvent(e);
    };
    if (!open) return;
    const kids = list.createDiv({ cls: "tsk-children" });
    if (t.color) kids.style.setProperty("--tsk-color", t.color);
    this.tree(kids, p.app.vault.getAbstractFileByPath(t.folder));
  }

  // A folder's contents: subfolders first (expandable), then files, each sorted by name.
  tree(box, folder) {
    const p = this.plugin;
    const active = p.data.current === HOME_ID ? p.activeItemKey() : null;
    const kids = [...(folder?.children ?? [])].sort((a, b) =>
      (!!b.children - !!a.children) || a.name.localeCompare(b.name, undefined, { numeric: true }));
    for (const f of kids) {
      const c = box.createDiv({ cls: "tsk-child" });
      if (f.children) {
        const key = `dir:${f.path}`;
        const open = this.isExpanded(key);
        c.createSpan({ cls: "tsk-child-icon tsk-folder-emoji", text: open ? "📂" : "📁" });
        c.createSpan({ cls: "tsk-child-label", text: f.name });
        c.onclick = () => this.setExpanded(key, !open);
        if (open) this.tree(box.createDiv({ cls: "tsk-tree" }), f);
      } else {
        c.toggleClass("is-active", active === f.path);
        setIcon(c.createSpan({ cls: "tsk-child-icon tsk-icon-file" }), f.extension === "md" ? "file-text" : "file");
        c.createSpan({ cls: "tsk-child-label", text: f.extension === "md" ? f.basename : f.name });
        c.onclick = () => p.openArchived(f);
      }
    }
    if (!kids.length) box.createDiv({ cls: "tsk-empty", text: "Empty folder" });
  }

  isExpanded(id) {
    const e = this.plugin.data.expanded?.[id];
    return e === undefined ? this.plugin.data.current === id : e;
  }

  setExpanded(id, on) {
    const p = this.plugin;
    p.data.expanded = { ...(p.data.expanded || {}), [id]: on };
    p.save();
    this.render();
  }

  row(list, r) {
    const p = this.plugin;
    const hasKids = true;
    const open = hasKids && this.isExpanded(r.id);
    const el = list.createDiv({ cls: "tsk-row" });
    el.toggleClass("is-boxed", !!(r.task || r.boxed)); // a task: tinted in its colour, together with its notes
    el.toggleClass("is-current", p.data.current === r.id);
    el.toggleClass("is-done", !!r.done);
    if (r.color) el.style.setProperty("--tsk-color", r.color);
    const chev = el.createSpan({ cls: "tsk-chevron" });
    if (hasKids) {
      setIcon(chev, open ? "chevron-down" : "chevron-right");
      chev.onclick = (e) => { e.stopPropagation(); this.setExpanded(r.id, !open); };
    }
    el.createSpan({ cls: "tsk-icon", text: r.icon });
    const text = el.createDiv({ cls: "tsk-text" });
    text.createDiv({ cls: "tsk-label", text: r.label });
    if (r.sub) text.createDiv({ cls: "tsk-sub", text: r.sub });
    if (r.detail) text.createDiv({ cls: "tsk-detail", text: r.detail });
    const st = p.statusOf(r.id);
    const dot = el.createSpan({ cls: "tsk-state" });
    if (st === "waiting") { dot.setText("●"); dot.addClass("is-waiting"); dot.ariaLabel = "Claude is waiting for you"; }
    else if (st === "running") { dot.setText("●"); dot.addClass("is-running"); dot.ariaLabel = "Claude is running"; }
    const fresh = r.id === HOME_ID ? p.freshFeedback() : 0;
    if (fresh && st !== "waiting") { dot.setText("●"); dot.removeClass("is-running"); dot.addClass("is-waiting"); dot.ariaLabel = fresh === 1 ? "1 new feedback" : `${fresh} new feedback`; }
    el.onclick = async () => {
      if (hasKids && !open) this.setExpanded(r.id, true);
      await p.switchTo(r.id);
    };
    el.oncontextmenu = (e) => this.menu(e, r);
    if (r.task) this.dropTarget(el, r.task.folder); // drop a note on the task: back to its top level

    if (!open) return;
    const kids = list.createDiv({ cls: "tsk-children" });
    kids.toggleClass("is-boxed", !!(r.task || r.boxed));
    if (r.color) kids.style.setProperty("--tsk-color", r.color);
    const active = p.data.current === r.id ? p.activeItemKey() : null;
    const items = p.itemsOf(r.id);
    // The task's folders and notes (group 2) fold in and out on their own: "▾ Files · 14". Open by default.
    const filesKey = `files:${r.id}`;
    const filesShown = p.data.expanded?.[filesKey] !== false;
    const fileCount = items.filter((x) => x.group === 2).length;
    items.forEach((it, i) => {
      const group = (x) => x.group ?? x.kind;
      if (it.group === 2 && r.task) {
        if (i === 0 || items[i - 1].group !== 2) {
          const head = kids.createDiv({ cls: "tsk-files-head" });
          setIcon(head.createSpan({ cls: "tsk-chevron" }), filesShown ? "chevron-down" : "chevron-right");
          head.createSpan({ cls: "tsk-folder-emoji", text: filesShown ? "📂" : "📁" });
          head.createSpan({ text: `Files · ${fileCount}` });
          head.onclick = () => this.setExpanded(filesKey, !filesShown);
          this.dropTarget(head, r.task.folder); // drop a note here: back to the task's top level
        }
        if (!filesShown) return;
      } else if (i > 0 && group(items[i - 1]) !== group(it)) kids.createDiv({ cls: "tsk-subsep" });
      if (it.kind === "folder") { this.noteFolder(kids, r, it.folder); return; }
      if (it.kind === "note") { this.noteRow(kids, r, it); return; }
      if (it.kind === "pair") { this.pairRow(kids, r, it, active); return; }
      const c = kids.createDiv({ cls: "tsk-child" });
      c.toggleClass("is-active", active === it.key);
      c.toggleClass("is-missing", !!it.missing);
      const icon = c.createSpan({ cls: "tsk-child-icon" });
      setIcon(icon, it.icon);
      const slotOf = it.reader || (it.sid && isClaudeSid(it.sid) ? it.sid : null); // this Claude's colour
      if (slotOf) icon.style.color = p.slotColor(slotOf);
      c.createSpan({ cls: "tsk-child-label", text: it.label });
      if (it.sid) {
        const s = p.sessions.get(it.sid);
        const d = c.createSpan({ cls: "tsk-state" });
        if (s?.waiting) { d.setText("●"); d.addClass("is-waiting"); }
        else if (s && !s.exited) { d.setText("●"); d.addClass("is-running"); }
      }
      c.onclick = () => p.openItem(r.id, it);
      if (it.sid) c.oncontextmenu = (e) => this.termMenu(e, r, it);
    });
    if (r.task || isHub(r.id)) {
      const addC = kids.createDiv({ cls: "tsk-child tsk-add" });
      setIcon(addC.createSpan({ cls: "tsk-child-icon" }), "plus");
      addC.createSpan({ cls: "tsk-child-label", text: "New Claude" });
      addC.setAttr("aria-label", "Starts a new Claude in the background and opens its Reader");
      addC.onclick = () => p.newClaude(r.id);
    }
    const add = kids.createDiv({ cls: "tsk-child tsk-add" });
    setIcon(add.createSpan({ cls: "tsk-child-icon" }), "plus");
    add.createSpan({ cls: "tsk-child-label", text: "New shell" });
    add.onclick = () => p.newShell(r.id);
  }

  // Right-click menu of a shell, or of a Claude (its "Claude n" half).
  termMenu(e, r, it) {
    const p = this.plugin;
    e.preventDefault();
    const m = new Menu();
    if (it.sid.startsWith("shell:")) m.addItem((i) => i.setTitle(isPairShellSid(it.sid) ? "Close terminal" : "Close shell").setIcon("x").onClick(() => p.closeItem(it)));
    else {
      m.addItem((i) => i.setTitle("Rename…").setIcon("pencil").onClick(() => p.renameClaude(it.sid)));
      m.addItem((i) => i.setTitle("Restart Claude").setIcon("rotate-ccw").onClick(() => p.restartClaude(r.id, it.sid)));
      this.stopItem(m, it.sid);
      if (claudeNum(it.sid) > 1) m.addItem((i) => i.setTitle("Close this Claude").setIcon("x").onClick(() => p.closeItem(it)));
    }
    m.showAtMouseEvent(e);
  }

  // "Stop Claude", if it's running.
  stopItem(m, sid) {
    const s = this.plugin.sessions.get(sid);
    if (s?.proc && !s.exited) m.addItem((i) => i.setTitle("Stop Claude").setIcon("square").onClick(() => this.plugin.stopClaude(sid)));
  }

  // One Claude as one row: "📖 Reader n | 🤖 Claude n ●". The row (or "Reader n") opens the
  // Reader; "Claude n" opens its terminal, showing the Claude that's been running in the background.
  pairRow(box, r, it, active) {
    const p = this.plugin;
    const sid = it.sid;
    const reader = { kind: "reader", key: `reader:${sid}`, reader: sid };
    const term = { kind: "term", key: sid, sid };
    const color = p.slotColor(sid);
    const c = box.createDiv({ cls: "tsk-child tsk-pair" });
    const half = (cls, icon, label, item, tip) => {
      const h = c.createDiv({ cls: `tsk-pair-half ${cls}`, attr: { "aria-label": tip } });
      h.toggleClass("is-active", active === item.key);
      const ic = h.createSpan({ cls: "tsk-child-icon" });
      setIcon(ic, icon);
      ic.style.color = color;
      h.createSpan({ cls: "tsk-child-label", text: label });
      h.onclick = (e) => { e.stopPropagation(); p.openItem(r.id, item); };
      return h;
    };
    const rd = half("tsk-pair-reader", "book-open-text", p.readerName(sid), reader, "Open the Reader");
    c.createSpan({ cls: "tsk-pair-sep", text: "|" });
    const tm = half("tsk-pair-term", "bot", p.claudeName(sid), term, "Open the Claude terminal");
    c.createSpan({ cls: "tsk-pair-sep", text: "|" });
    const shellSid = p.pairShellOf(sid);
    const shell = { kind: "term", key: shellSid, sid: shellSid };
    const sh = half("tsk-pair-shell", "terminal-square", p.terminalName(sid), shell, `Open a terminal in ${p.specFor(shellSid)?.cwd || "its folder"}`);
    sh.oncontextmenu = (e) => this.termMenu(e, r, shell);
    const s = p.sessions.get(sid);
    const d = c.createSpan({ cls: "tsk-state" });
    if (s?.waiting && !s.exited) { d.setText("●"); d.addClass("is-waiting"); d.ariaLabel = "Claude is waiting for you"; }
    else if (s?.proc && !s.exited) { d.setText("●"); d.addClass("is-running"); d.ariaLabel = "Claude is running"; }
    c.onclick = () => p.openItem(r.id, reader);
    rd.oncontextmenu = (e) => {
      e.preventDefault();
      const m = new Menu();
      m.addItem((i) => i.setTitle("Rename…").setIcon("pencil").onClick(() => p.renameClaude(sid)));
      this.stopItem(m, sid);
      m.showAtMouseEvent(e);
    };
    tm.oncontextmenu = (e) => this.termMenu(e, r, term);
  }

  // ------------------------------------------------ note folders (real subfolders of the task folder)

  noteRow(box, r, it) {
    const p = this.plugin;
    const c = box.createDiv({ cls: "tsk-child" });
    c.toggleClass("is-active", p.data.current === r.id && p.activeItemKey() === it.key);
    c.toggleClass("is-missing", !!it.missing);
    setIcon(c.createSpan({ cls: `tsk-child-icon ${it.icon === "pencil" ? "tsk-icon-mynotes" : "tsk-icon-file"}` }), it.icon);
    c.createSpan({ cls: "tsk-child-label", text: it.label });
    c.onclick = () => p.openItem(r.id, it);
    if (!r.task || it.missing || !p.movable(r.task, it.file)) return;
    this.draggable(c, it.file);
    c.oncontextmenu = (e) => this.noteMenu(e, r, it.file);
  }

  noteFolder(box, r, dir) {
    const p = this.plugin;
    const f = p.app.vault.getAbstractFileByPath(dir);
    if (!f?.children) return;
    const key = `dir:${dir}`;
    const open = this.isExpanded(key);
    const c = box.createDiv({ cls: "tsk-child tsk-folder" });
    c.createSpan({ cls: "tsk-child-icon tsk-folder-emoji", text: open ? "📂" : "📁" });
    c.createSpan({ cls: "tsk-child-label", text: f.name });
    const n = p.notesIn(f).length;
    if (n) c.createSpan({ cls: "tsk-folder-count", text: String(n) });
    c.onclick = () => this.setExpanded(key, !open);
    c.oncontextmenu = (e) => this.folderMenu(e, r, f);
    this.draggable(c, dir); // folders move like notes: drop one on another folder to nest it
    this.dropTarget(c, dir);
    if (!open) return;
    const sub = box.createDiv({ cls: "tsk-tree" });
    const kids = [...f.children].filter((x) => x.extension === "md" || (x.children && p.showFolder(x)))
      .sort((a, b) => (!!b.children - !!a.children) || a.name.localeCompare(b.name, undefined, { numeric: true }));
    for (const x of kids) {
      if (x.children) this.noteFolder(sub, r, x.path);
      else this.noteRow(sub, r, { kind: "note", key: x.path, file: x.path, label: x.basename.replace(/^\d+\.\s*/, ""), icon: "file-text" });
    }
    if (!kids.length) sub.createDiv({ cls: "tsk-empty", text: "Empty. Drag notes here." });
  }

  // A note or folder you can drag onto a folder (or onto the task itself) to move it there.
  draggable(el, file) {
    el.draggable = true;
    el.addEventListener("dragstart", (e) => {
      e.stopPropagation();
      this.dragFile = file;
      e.dataTransfer.setData("text/plain", file);
      e.dataTransfer.effectAllowed = "move";
      el.addClass("is-dragging");
    });
    el.addEventListener("dragend", () => { this.dragFile = null; el.removeClass("is-dragging"); });
  }

  // Notes and folders dragged onto a folder (or onto the task itself) move there. Not into the
  // folder they're already in, and a folder not into itself or one of its own subfolders.
  dropTarget(el, dir) {
    const ok = () => {
      const f = this.dragFile;
      return f && f.slice(0, f.lastIndexOf("/")) !== dir && dir !== f && !dir.startsWith(f + "/");
    };
    el.addEventListener("dragover", (e) => {
      if (!ok()) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      el.addClass("is-drop");
    });
    el.addEventListener("dragleave", () => el.removeClass("is-drop"));
    el.addEventListener("drop", (e) => {
      el.removeClass("is-drop");
      if (!ok()) return;
      e.preventDefault();
      const file = this.dragFile;
      this.dragFile = null;
      this.plugin.moveNote(file, dir);
    });
  }

  noteMenu(e, r, file) {
    e.preventDefault();
    const p = this.plugin;
    const root = r.task.folder;
    const parent = file.slice(0, file.lastIndexOf("/"));
    const rel = (d) => d.slice(root.length + 1);
    const m = new Menu();
    for (const d of p.noteFolders(root)) {
      if (d !== parent) m.addItem((i) => i.setTitle(`Move to ${rel(d)}`).setIcon("folder-input").onClick(() => p.moveNote(file, d)));
    }
    m.addItem((i) => i.setTitle("Move to new folder…").setIcon("folder-plus").onClick(() =>
      new NameModal(p.app, "New folder", "", async (name) => {
        const d = await p.newNoteFolder(root, name);
        if (d) await p.moveNote(file, d);
      }).open()));
    if (parent !== root) {
      const up = parent.slice(0, parent.lastIndexOf("/"));
      m.addItem((i) => i.setTitle(up === root ? "Move out of folder" : `Move up to ${rel(up)}`).setIcon("folder-output")
        .onClick(() => p.moveNote(file, up)));
    }
    m.addSeparator();
    m.addItem((i) => i.setTitle("Reveal in file explorer").setIcon("folder-open").onClick(() => p.reveal(file)));
    m.showAtMouseEvent(e);
  }

  folderMenu(e, r, f) {
    e.preventDefault();
    const p = this.plugin;
    const m = new Menu();
    m.addItem((i) => i.setTitle("New folder inside…").setIcon("folder-plus").onClick(() =>
      new NameModal(p.app, `New folder in ${f.name}`, "", (name) => p.newNoteFolder(f.path, name)).open()));
    m.addItem((i) => i.setTitle("Rename folder…").setIcon("pencil").onClick(() =>
      new NameModal(p.app, "Rename folder", f.name, (name) => p.renameNoteFolder(f, name)).open()));
    m.addSeparator();
    const root = r.task.folder;
    const rel = (d) => d.slice(root.length + 1);
    for (const d of p.noteFolders(root)) {
      if (d === f.path || d.startsWith(f.path + "/") || d === f.parent?.path) continue; // not into itself or where it is
      m.addItem((i) => i.setTitle(`Move to ${rel(d)}`).setIcon("folder-input").onClick(() => p.moveNote(f.path, d)));
    }
    m.addItem((i) => i.setTitle("Move into new folder…").setIcon("folder-plus").onClick(() =>
      new NameModal(p.app, `New folder to put ${f.name} in`, "", async (name) => {
        const d = await p.newNoteFolder(f.parent.path, name); // next to it, then move it in
        if (d && d !== f.path) await p.moveNote(f.path, d);
      }).open()));
    if (f.parent?.path !== root) {
      const up = f.parent.parent.path;
      m.addItem((i) => i.setTitle(up === root ? "Move out of folder" : `Move up to ${rel(up)}`).setIcon("folder-output")
        .onClick(() => p.moveNote(f.path, up)));
    }
    m.addSeparator();
    m.addItem((i) => i.setTitle("Remove folder (keeps its notes)").setIcon("folder-minus").onClick(() => p.removeNoteFolder(f)));
    m.addSeparator();
    m.addItem((i) => i.setTitle("Reveal in file explorer").setIcon("folder-open").onClick(() => p.reveal(f.path)));
    m.showAtMouseEvent(e);
  }

  menu(e, r) {
    const p = this.plugin;
    e.preventDefault();
    const m = new Menu();
    m.addItem((i) => i.setTitle("Open").setIcon("arrow-right").onClick(() => p.switchTo(r.id)));
    {
      if (r.task || isHub(r.id)) m.addItem((i) => i.setTitle("New Claude session").setIcon("bot").onClick(() => p.newClaude(r.id)));
      m.addItem((i) => i.setTitle("New shell").setIcon("terminal-square").onClick(() => p.newShell(r.id)));
      m.addItem((i) => i.setTitle(isHub(r.id) ? "Restart Claude" : "Restart Claude session")
        .setIcon("rotate-ccw").onClick(() => p.restartClaude(r.id)));
      m.addItem((i) => i.setTitle("Reset layout").setIcon("layout-dashboard").onClick(() => p.resetLayout(r.id)));
    }
    if (r.task) {
      m.addSeparator();
      m.addItem((i) => i.setTitle("New folder…").setIcon("folder-plus").onClick(() =>
        new NameModal(p.app, "New folder", "", (name) => p.newNoteFolder(r.task.folder, name)).open()));
      // "UUM-123 Crash on reload": the ticket key and title, for pasting into a commit, PR or message.
      // Without a title in the frontmatter: the folder's name without its icon ("UUM-123 - Crash on reload").
      const name = r.task.meta.title ? [r.task.meta.key, r.task.meta.title].filter(Boolean).join(" ") : r.task.name.replace(/^\S+\s+/, "");
      m.addItem((i) => i.setTitle(`Copy name (${name})`).setIcon("copy").onClick(() => {
        navigator.clipboard.writeText(name);
        new Notice(`Copied: ${name}`);
      }));
      m.addItem((i) => i.setTitle("Reveal notes in file explorer").setIcon("folder-open").onClick(() => p.reveal(r.task.folder)));
      if (r.task.meta.worktree) m.addItem((i) => i.setTitle(`Copy checkout path (${r.task.meta.worktree})`).setIcon("copy")
        .onClick(() => navigator.clipboard.writeText(path.join(WORKTREE_ROOT, r.task.meta.worktree))));
      m.addItem((i) => i.setTitle(r.task.meta.hidden ? "Unhide (back to the task list)" : "Hide (move to the Hidden group)")
        .setIcon(r.task.meta.hidden ? "eye" : "eye-off").onClick(() => p.setHidden(r.task, !r.task.meta.hidden)));
      if (!r.done) m.addItem((i) => i.setTitle("Mark done…").setIcon("check").onClick(() => p.markDone(r.task)));
    }
    m.showAtMouseEvent(e);
  }
}

class TaskSwitcher extends FuzzySuggestModal {
  constructor(plugin) {
    super(plugin.app);
    this.plugin = plugin;
    this.setPlaceholder("Switch to task…");
  }
  getItems() {
    return [{ id: HOME_ID, name: HUBS[HOME_ID].name }, { id: OTHER_ID, name: HUBS[OTHER_ID].name },
      ...this.plugin.tasks.filter((t) => t.meta.status !== "done").map((t) => ({ id: t.id, name: t.name }))];
  }
  getItemText(i) { return i.name; }
  onChooseItem(i) { this.plugin.switchTo(i.id); }
}

class ConfirmModal extends Modal {
  constructor(app, title, body, cta, onOk) {
    super(app);
    this.setTitle(title);
    this.contentEl.createEl("p", { text: body });
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()))
      .addButton((b) => b.setButtonText(cta).setCta().onClick(() => { this.close(); onOk(); }));
  }
}

// Ask for a name (new or renamed folder, renamed Claude). allowEmpty: an empty name is OK too
// (for a Claude it means "back to its number").
class NameModal extends Modal {
  constructor(app, title, value, onOk, { placeholder = "Folder name", allowEmpty = false } = {}) {
    super(app);
    this.setTitle(title);
    const input = this.contentEl.createEl("input", { type: "text", value, attr: { placeholder, style: "width: 100%" } });
    const ok = () => {
      const v = input.value.trim();
      if (!v && !allowEmpty) return;
      this.close();
      onOk(v);
    };
    input.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); ok(); } });
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()))
      .addButton((b) => b.setButtonText("OK").setCta().onClick(ok));
    this.input = input;
  }
  onOpen() { setTimeout(() => { this.input.focus(); this.input.select(); }, 0); }
}

// ---------------------------------------------------------------- plugin

// fontSize 0: match the size Obsidian uses for code in notes (follows its font size and zoom).
const SIDEBAR_MIN = 90; // narrowest the left (tasks) sidebar can be dragged; Obsidian's own minimum is 200px
const DEFAULTS = { fontFamily: "'Cascadia Mono', Consolas, 'Courier New', monospace", fontSize: 0, optionIsMeta: false, webgl: false, readerMono: false, railHidden: false };

class TskSettingTab extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  display() {
    const p = this.plugin;
    const el = this.containerEl;
    el.empty();
    new Setting(el).setName("Match Obsidian's text size").setDesc("Use the size Obsidian uses for code in notes. Ctrl+0 in a terminal turns this back on.")
      .addToggle((t) => t.setValue(p.settings.fontSize === 0).onChange((v) => {
        p.setFontSize(v ? 0 : p.termFontSize());
        this.display();
      }));
    if (p.settings.fontSize !== 0) new Setting(el).setName("Terminal font size").setDesc("Also Ctrl+= / Ctrl+- inside a terminal.")
      .addSlider((s) => s.setLimits(8, 32, 1).setValue(p.settings.fontSize).setDynamicTooltip()
        .onChange((v) => p.setFontSize(v)));
    new Setting(el).setName("Terminal font").setDesc("A CSS font-family list.")
      .addText((t) => t.setValue(p.settings.fontFamily).onChange((v) => {
        p.settings.fontFamily = v || DEFAULTS.fontFamily;
        p.applyTermOptions();
      }));
    new Setting(el).setName("GPU rendering (WebGL)").setDesc("Faster. Applies to terminals opened after the change; turn off if text looks blurry or glitches.")
      .addToggle((t) => t.setValue(p.settings.webgl).onChange((v) => { p.settings.webgl = v; p.save(); }));
    new Setting(el).setName("Reader uses the terminal font").setDesc("Off: the Reader uses Obsidian's reading font, with code in monospace. On: everything in the terminal font.")
      .addToggle((t) => t.setValue(p.settings.readerMono).onChange((v) => { p.settings.readerMono = v; p.applyTermOptions(); }));
  }
}

const BADGE_SIZE = 32;
const BADGE_FRAMES = 24;
const BADGE_FRAME_MS = 50;
const BADGE_MAX = 4;
const BADGE_FALLBACK_COLOR = "#a78bfa";
const BADGE_SLOTS = {
  1: [[24, 24, 6]],
  2: [[8, 24, 6], [24, 24, 6]],
  4: [[8, 8, 6], [24, 8, 6], [8, 24, 6], [24, 24, 6]],
};

class TaskbarBadge {
  constructor(plugin) {
    this.plugin = plugin;
    this.frame = 0;
    this.signature = "";
    this.images = new Map();
    this.shown = false;
    this.broken = false;
  }

  connect() {
    if (this.win) return true;
    const electron = require("electron");
    this.remote = electron.remote || require("@electron/remote");
    const win = this.remote.getCurrentWindow();
    if (typeof win.setOverlayIcon !== "function") { this.broken = true; return false; }
    this.win = win;
    return true;
  }

  start() {
    try {
      this.workerUrl = URL.createObjectURL(new Blob([`setInterval(() => postMessage(0), ${BADGE_FRAME_MS});`], { type: "text/javascript" }));
      this.worker = new Worker(this.workerUrl);
      this.worker.onmessage = () => this.tick();
      this.worker.onerror = () => { this.stopWorker(); this.startTimer(); };
    } catch (_) {
      this.stopWorker();
      this.startTimer();
    }
  }

  startTimer() {
    if (!this.timer) this.timer = window.setInterval(() => this.tick(), BADGE_FRAME_MS);
  }

  stopWorker() {
    this.worker?.terminate();
    this.worker = null;
    if (this.workerUrl) URL.revokeObjectURL(this.workerUrl);
    this.workerUrl = null;
  }

  stop() {
    this.stopWorker();
    window.clearInterval(this.timer);
    this.timer = null;
    this.clear();
  }

  tick() {
    if (this.broken) return;
    try { this.update(); } catch (e) { this.broken = true; console.error("tsk: taskbar badge failed", e); }
  }

  update() {
    const entries = this.plugin.badgeEntries();
    if (!entries.length) { this.clear(); return; }
    if (!this.connect()) return;
    const signature = entries.map((e) => `${e.color}:${e.state}`).join("|");
    if (signature !== this.signature) { this.signature = signature; this.images.clear(); }
    this.frame = (this.frame + 1) % BADGE_FRAMES;
    let image = this.images.get(this.frame);
    if (!image) {
      image = this.remote.nativeImage.createFromDataURL(this.draw(entries, this.frame));
      this.images.set(this.frame, image);
    }
    const waiting = entries.filter((e) => e.state === "waiting").length;
    const working = entries.length - waiting;
    this.win.setOverlayIcon(image, [waiting && `${waiting} waiting for you`, working && `${working} working`].filter(Boolean).join(", "));
    this.shown = true;
  }

  clear() {
    if (!this.shown) return;
    this.shown = false;
    this.signature = "";
    this.images.clear();
    try { this.win?.setOverlayIcon(null, ""); } catch (_) {}
  }

  draw(entries, frame) {
    const canvas = document.createElement("canvas");
    canvas.width = BADGE_SIZE;
    canvas.height = BADGE_SIZE;
    const ctx = canvas.getContext("2d");
    const slots = BADGE_SLOTS[entries.length > 2 ? 4 : entries.length];
    const turn = (frame / BADGE_FRAMES) * Math.PI * 2;
    const pulse = 0.5 + 0.5 * Math.cos(turn);
    entries.forEach((entry, i) => {
      const [x, y, r] = slots[i];
      if (entry.state === "waiting") this.drawWaiting(ctx, x, y, r, entry.color, pulse);
      else this.drawWorking(ctx, x, y, r, entry.color, turn);
    });
    return canvas.toDataURL("image/png");
  }

  drawWaiting(ctx, x, y, r, color, pulse) {
    ctx.globalAlpha = 0.35 + 0.65 * pulse;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(x, y, r * (0.75 + 0.25 * pulse), 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = 1;
  }

  drawWorking(ctx, x, y, r, color, turn) {
    const width = r * 0.45;
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.lineCap = "round";
    ctx.globalAlpha = 0.25;
    ctx.beginPath();
    ctx.arc(x, y, r - width / 2, 0, Math.PI * 2);
    ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.beginPath();
    ctx.arc(x, y, r - width / 2, turn, turn + Math.PI * 0.9);
    ctx.stroke();
  }
}

module.exports = class TskPlugin extends Plugin {
  async onload() {
    this.dir = path.join(this.app.vault.adapter.getBasePath(), this.manifest.dir);
    this.lib = {
      xterm: require(path.join(this.dir, "lib/xterm.js")),
      fit: require(path.join(this.dir, "lib/addon-fit.js")),
      unicode11: require(path.join(this.dir, "lib/addon-unicode11.js")),
      webLinks: require(path.join(this.dir, "lib/addon-web-links.js")),
      webgl: require(path.join(this.dir, "lib/addon-webgl.js")),
    };
    this.data = Object.assign({ current: HOME_ID, layouts: {}, shells: {}, claudes: {} }, await this.loadData());
    delete this.data.showDone; // replaced by the "Done" group
    this.settings = Object.assign({}, DEFAULTS, this.data.settings);
    if (!this.data.settingsVersion) { // 1.0.0 saved its 13px default; it was too small
      if (this.settings.fontSize === 13) this.settings.fontSize = DEFAULTS.fontSize;
      this.data.settingsVersion = 2;
    }
    if (this.data.settingsVersion < 3) { // text rendered too small with WebGL on; use the DOM renderer
      this.settings.webgl = false;
      this.data.settingsVersion = 3;
    }
    if (this.data.settingsVersion < 4) { // match Obsidian's text size instead of a fixed size
      this.settings.fontSize = 0;
      this.data.settingsVersion = 4;
    }
    this.sessions = new Map();
    this.tasks = [];
    this.switching = false;

    this.registerView(VIEW_TASKS, (leaf) => new TasksView(leaf, this));
    this.registerView(VIEW_TERM, (leaf) => new TerminalView(leaf, this));
    const freshRequire = (file) => {
      const cache = window.require?.cache || require.cache;
      const wanted = path.resolve(file).toLowerCase();
      for (const key of Object.keys(cache || {})) if (path.resolve(key).toLowerCase() === wanted) delete cache[key];
      return require(file);
    };
    const ReaderView = freshRequire(path.join(this.dir, "reader.js"))({ ItemView, Menu, MarkdownRenderer, loadPrism, setIcon, VIEW_READER, CLAUDE_BIN, THREAD_CWD, rid, ISSUE_REF, ISSUE_URL });
    this.registerView(VIEW_READER, (leaf) => new ReaderView(leaf, this));
    const { AgentView, AgentStrip } = freshRequire(path.join(this.dir, "agents.js"))(ReaderView, { setIcon, VIEW_AGENT });
    this.readerViewType = VIEW_READER;
    this.AgentStrip = AgentStrip;
    this.registerView(VIEW_AGENT, (leaf) => new AgentView(leaf, this));

    this.addSettingTab(new TskSettingTab(this.app, this));
    this.addRibbonIcon("list-checks", "Tasks", () => this.revealSidebar());
    this.addCommand({ id: "switch", name: "Switch task…", callback: () => new TaskSwitcher(this).open() });
    this.addCommand({ id: "show-sidebar", name: "Show tasks sidebar", callback: () => this.revealSidebar() });
    this.addCommand({ id: "new-claude", name: "New Claude session in current task", callback: () => this.newClaude(this.data.current) });
    this.addCommand({ id: "new-shell", name: "New shell in current task", callback: () => this.newShell(this.data.current) });
    this.addCommand({ id: "focus-claude", name: "Focus Claude (its Reader) in current task", callback: () => this.focusClaude() });
    this.addCommand({ id: "home", name: "Go to Home layout", callback: () => this.switchTo(HOME_ID) });
    this.addCommand({ id: "open-reader", name: "Open Reader for this Claude (select text to ask about it)", callback: () => this.openReader() });

    this.registerObsidianProtocolHandler("tsk", (params) => this.onUri(params));

    const refresh = debounce(() => this.scanTasks(), 300, true);
    this.registerEvent(this.app.metadataCache.on("changed", refresh));
    this.registerEvent(this.app.metadataCache.on("resolved", refresh));
    this.registerEvent(this.app.vault.on("create", refresh));
    this.registerEvent(this.app.vault.on("delete", refresh));
    this.registerEvent(this.app.vault.on("rename", refresh));
    this.registerEvent(this.app.vault.on("rename", (file, old) => this.renamePaths(old, file.path)));
    this.saveLayoutSoon = debounce(() => this.saveCurrentLayout(), 500, true);
    this.registerEvent(this.app.workspace.on("layout-change", () => {
      if (!this.switching) this.saveLayoutSoon();
      this.refreshTabs();
      this.sessionsChanged();
    }));
    this.registerEvent(this.app.workspace.on("active-leaf-change", (leaf) => {
      if (document.hasFocus() && leaf?.view?.getViewType?.() === VIEW_READER) this.sessions.get(leaf.view.sid)?.seen();
      this.followReader(leaf);
      this.sessionsChanged();
    }));
    this.registerInterval(window.setInterval(() => { for (const s of this.sessions.values()) { s.pollState(); s.repairView(); s.settleEnd(); } }, 500));
    this.badge = new TaskbarBadge(this);
    this.badge.start();
    // One tab per note: opening a note that a tab in the same group already shows focuses that tab.
    // One tab per note/terminal/Reader: opening something another tab already shows focuses that tab.
    this.leafStates = new WeakMap();
    this.leafSeqs = new WeakMap();
    this.nextLeafSeq = 0;
    this.registerEvent(this.app.workspace.on("file-open", () => this.dedupeSoon()));
    this.registerEvent(this.app.workspace.on("feedback-board:fresh", () => this.renderSidebar()));
    this.registerEvent(this.app.workspace.on("layout-change", () => this.dedupeSoon()));
    // Every open Reader's Claude runs, in the background if it has no terminal tab.
    this.registerEvent(this.app.workspace.on("layout-change", () => this.ensureReaderClaudes()));
    this.registerEvent(this.app.workspace.on("css-change", () => {
      for (const s of this.sessions.values()) s.term.options.theme = this.theme();
      this.codeSize = null; // Obsidian's font size may have changed
      if (this.settings.fontSize === 0) for (const s of this.sessions.values()) {
        if (s.term.options.fontSize !== this.termFontSize()) { s.term.options.fontSize = this.termFontSize(); s.refit(); }
      }
    }));

    // Layouts saved before notes and terminals shared one tab group: merge them (once).
    if (!(this.data.layoutVersion >= 3)) {
      for (const id of Object.keys(this.data.layouts)) {
        const m = id === HOME_ID ? null : mergeIntoClaudeGroup(this.data.layouts[id]);
        if (m) this.data.layouts[id] = m;
      }
      this.fixShownLayout = this.data.current !== HOME_ID;
      this.data.layoutVersion = 3;
      this.save();
    }
    // Layouts saved when tasks opened with their Claude terminal: show its Reader instead (once).
    // Terminals you open yourself afterwards stay.
    if (!(this.data.layoutVersion >= 4)) {
      for (const id of Object.keys(this.data.layouts)) {
        const r = readerize(this.data.layouts[id]);
        if (r) this.data.layouts[id] = r;
      }
      this.readerizeShown = true;
      this.data.layoutVersion = 4;
      this.save();
    }
    if (!(this.data.layoutVersion >= 5)) {
      delete this.data.layouts[HOME_ID];
      this.feedbackHubShown = this.data.current === HOME_ID;
      this.data.layoutVersion = 5;
      this.save();
    }

    this.app.workspace.onLayoutReady(async () => {
      if (this.fixShownLayout) {
        this.fixShownLayout = false;
        const layout = this.app.workspace.getLayout();
        const m = mergeIntoClaudeGroup(layout.main);
        if (m) {
          layout.main = m;
          this.switching = true;
          try { await this.app.workspace.changeLayout(layout); } finally { this.switching = false; }
          this.saveCurrentLayout();
        }
      }
      // The same for the layout Obsidian opened with: Claude terminals → their Readers.
      if (this.readerizeShown) {
        this.readerizeShown = false;
        const shown = this.app.workspace.getLayout();
        const r = readerize(shown.main);
        if (r) {
          shown.main = r;
          this.switching = true;
          try { await this.app.workspace.changeLayout(shown); } finally { this.switching = false; }
          this.saveCurrentLayout();
        }
      }
      if (this.feedbackHubShown) {
        this.feedbackHubShown = false;
        await this.switchTo(HOME_ID, { fresh: true });
      }
      this.scanTasks(); // also starts the open Readers' Claudes, now that their tasks are known
      this.dedupeLeaves({ fresh: true });
      if (!this.app.workspace.getLeavesOfType(VIEW_TASKS).length) {
        this.app.workspace.getLeftLeaf(false)?.setViewState({ type: VIEW_TASKS, active: true });
      }
    });
    this.narrowerSidebar();
  }

  // Obsidian won't let the left sidebar be narrower than 200px: dragging its edge further in snaps it
  // shut. Take over that drag (before Obsidian's own handler sees it) and do the same thing Obsidian
  // does, with SIDEBAR_MIN as the narrowest instead. Dragging under 50px still collapses it.
  narrowerSidebar() {
    this.registerDomEvent(document, "pointerdown", (e) => {
      const ws = this.app.workspace, split = ws.leftSplit;
      if (e.button !== 0 || !split?.resizeHandleEl || e.target !== split.resizeHandleEl) return;
      // Obsidian internals, not its public API: if they ever change, leave the drag to Obsidian.
      if (![split.setSize, split.collapse, split.expand].every((f) => typeof f === "function")) return;
      e.stopPropagation();
      const win = e.view || window;
      this.app.disableCssTransition?.();
      const move = (ev) => {
        const w = ev.clientX - split.containerEl.getBoundingClientRect().x + split.resizeHandleEl.offsetWidth / 2;
        if (!split.collapsed && w < 50) split.collapse();
        else if (split.collapsed && w >= SIDEBAR_MIN) split.expand();
        else if (!split.collapsed) split.setSize(Math.min(Math.max(w, SIDEBAR_MIN), Math.max(SIDEBAR_MIN, ws.containerEl.clientWidth * 0.8)));
        ev.preventDefault();
      };
      const stop = new AbortController();
      const end = () => {
        stop.abort();
        document.body.removeClass("is-grabbing");
        this.app.enableCssTransition?.();
        ws.requestSaveLayout();
        ws.requestResize?.();
      };
      win.addEventListener("pointermove", move, { signal: stop.signal });
      win.addEventListener("pointerup", end, { signal: stop.signal });
      win.addEventListener("pointercancel", end, { signal: stop.signal });
      split.resizeHandleEl.setPointerCapture(e.pointerId);
      document.body.addClass("is-grabbing");
    }, { capture: true });
  }

  onunload() {
    this.unloading = true;
    this.badge?.stop();
    for (const s of this.sessions.values()) s.kill();
    this.sessions.clear();
  }

  save() { return this.saveData({ ...this.data, settings: this.settings }); }

  // The terminal's font size: your fixed size, or the size of code in Obsidian's notes.
  termFontSize() {
    if (this.settings.fontSize > 0) return this.settings.fontSize;
    if (!this.codeSize) {
      const probe = document.body.createDiv({ cls: "markdown-rendered", attr: { style: "position:absolute;visibility:hidden;font-size:var(--font-text-size)" } });
      const size = parseFloat(getComputedStyle(probe.createEl("code", { text: "x" })).fontSize);
      probe.remove();
      this.codeSize = size > 0 ? Math.round(size) : 14;
    }
    return this.codeSize;
  }

  setFontSize(n) {
    this.settings.fontSize = n === 0 ? 0 : Math.max(8, Math.min(32, Math.round(n)));
    this.applyTermOptions();
  }

  applyTermOptions() {
    for (const s of this.sessions.values()) {
      s.term.options.fontSize = this.termFontSize();
      s.term.options.fontFamily = this.settings.fontFamily;
      s.term.options.macOptionIsMeta = this.settings.optionIsMeta;
      s.refit();
    }
    for (const l of this.app.workspace.getLeavesOfType(VIEW_READER)) l.view?.applyFont?.();
    this.save();
  }

  // Environment for programs we start (terminals, Reader threads).
  childEnv() {
    const env = { ...process.env, TSK_HOST: "obsidian" };
    for (const k of Object.keys(env)) if (k.startsWith("ELECTRON_") || k === "CLAUDECODE") delete env[k];
    const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH") || "PATH";
    const extra = [path.join(HOME, ".local", "bin"), path.dirname(PYTHON)];
    const rest = String(env[pathKey] || "").split(path.delimiter).filter((p) => p && !extra.some((x) => x.toLowerCase() === p.toLowerCase()));
    env[pathKey] = [...extra, ...rest].join(path.delimiter);
    return env;
  }

  // ------------------------------------------------ Reader

  // The transcript a Claude terminal is writing: { file, sessionId, cwd }, or null before its
  // first message. Mirrors how `tsk launch` picks the session (task id, triage day, slot, /clear).
  transcriptFor(sid) {
    return this.runningTranscript(sid) || this.resumableTranscript(sid);
  }

  runningTranscript(sid) {
    const s = this.sessions.get(sid);
    const cwd = this.claudeCwd(sid);
    if (!s?.stateFile || !s.startedAt || !cwd) return null;
    let rec;
    try { rec = JSON.parse(fs.readFileSync(s.stateFile.replace(/\.txt$/, ".session"), "utf8")); } catch (_) { return null; }
    const sinceStart = rec?.at - s.startedAt;
    if (!rec?.session || !rec.transcript || !(sinceStart >= 0)) return null;
    if (rec.source === "startup" && sinceStart > SESSION_START_GRACE_MS) return null;
    return { file: rec.transcript, sessionId: rec.session, cwd };
  }

  claudeCwd(sid) {
    if (isHub(sid)) return HUBS[sid].dir;
    const [kind, id] = sid.split(":");
    if (kind !== "claude") return null;
    if (isHub(id)) return HUBS[id].dir;
    const t = this.task(id);
    return t ? this.workDir(t) : null;
  }

  resumableTranscript(sid) {
    const projects = path.join(HOME, ".claude/projects");
    if (isHub(sid)) { // `tsk other` continues the newest conversation in OTHER_DIR not owned by an extra Other Claude
      const hubDir = HUBS[sid].dir;
      const want = hubDir.replace(/[^A-Za-z0-9]/g, "-");
      let dir = path.join(projects, want);
      try { dir = path.join(projects, fs.readdirSync(projects).find((d) => d.toLowerCase() === want.toLowerCase()) || want); } catch (_) {}
      let taken = new Set();
      try { taken = new Set(JSON.parse(fs.readFileSync(OTHER_SLOTS_FILE, "utf8"))); } catch (_) {}
      let best = null;
      try {
        for (const f of fs.readdirSync(dir)) {
          if (!f.endsWith(".jsonl") || taken.has(f.slice(0, -6))) continue;
          const m = fs.statSync(path.join(dir, f)).mtimeMs;
          if (!best || m > best.m) best = { f, m };
        }
      } catch (_) {}
      return best && { file: path.join(dir, best.f), sessionId: best.f.slice(0, -6), cwd: hubDir };
    }
    const [kind, id] = sid.split(":");
    const other = kind === "claude" && isHub(id); // an extra Other Claude: `tsk other --slot n`
    const t = kind === "claude" && !other && this.task(id);
    if (!t && !other) return null;
    let base;
    if (other) base = uuid5(HUBS[id].ns, `claude-${claudeNum(sid)}`);
    else {
      base = String(t.meta.session);
      if (t.meta.type === "Triage") base = uuid5(base, new Date().toLocaleDateString("sv"));
      if (claudeNum(sid) > 1) base = uuid5(base, `claude-${claudeNum(sid)}`);
    }
    let latest = base;
    try { latest = JSON.parse(fs.readFileSync(SESSIONS_FILE, "utf8"))[base] || base; } catch (_) {}
    const find = (sessionId) => {
      try {
        for (const d of fs.readdirSync(projects)) {
          const f = path.join(projects, d, `${sessionId}.jsonl`);
          if (fs.existsSync(f)) return f;
        }
      } catch (_) {}
      return null;
    };
    const file = find(latest) || (latest !== base ? find(base) : null);
    return file && { file, sessionId: path.basename(file, ".jsonl"), cwd: other ? HUBS[id].dir : this.workDir(t) };
  }

  // Links opened from a Reader, so they show as visited (kept across restarts, newest 500).
  markVisited(href) {
    const v = this.data.visitedLinks || [];
    if (v.includes(href)) return;
    this.data.visitedLinks = [...v, href].slice(-500);
    this.save();
  }

  // The number a Claude is shown with: its place among the task's open Claudes (1, 2, 3…), not its
  // slot. Slots are fixed (each resumes its own conversation) and skip numbers once one is closed,
  // so Claudes in slots 1 and 3 show as Claude 1 and Claude 2. A Reader shows its Claude's number.
  claudeOrdinal(sid) {
    // leaf.getViewState() below calls the view's getDisplayText(), which calls back in here via
    // sessionLabel. Answer that inner call with the slot number instead of recursing forever.
    if (this.inOrdinal) return claudeNum(sid);
    this.inOrdinal = true;
    try { return this.claudeOrdinalOf(sid); } finally { this.inOrdinal = false; }
  }

  claudeOrdinalOf(sid) {
    const owner = this.ownerOf(sid);
    const sids = new Set([isHub(owner) ? owner : `claude:${owner}`]); // the task's own Claude is always listed
    for (const s of this.sessions.keys()) if (isClaudeSid(s) && this.ownerOf(s) === owner) sids.add(s);
    const add = (vs) => { if ((vs?.type === VIEW_TERM || vs?.type === VIEW_READER) && isClaudeSid(vs.state?.sid)) sids.add(vs.state.sid); };
    if (owner === this.data.current) this.mainLeaves().forEach((l) => add(l.getViewState()));
    else (function walk(n) { if (!n) return; if (n.type === "leaf") add(n.state); (n.children || []).forEach(walk); })(this.data.layouts[owner]);
    const slots = [...new Set([...sids].map(claudeNum))].sort((a, b) => a - b);
    const i = slots.indexOf(claudeNum(sid));
    return i >= 0 ? i + 1 : claudeNum(sid);
  }

  slotColor(sid) { return slotColorOf(this.claudeOrdinal(sid)); }

  isVisited(href) { return (this.data.visitedLinks || []).includes(href); }

  sourcePathFor(sid) { return this.task(this.ownerOf(sid))?.summary || ""; }

  // A Claude's name: the one you gave it (Rename…), else "Claude <n>". Its Reader goes by the same
  // name: "Reader <n>" by default, "<name> (Reader)" once renamed.
  customName(sid) { return (this.data.claudeNames || {})[sid] || ""; }
  claudeName(sid) { return this.customName(sid) || `Claude ${this.claudeOrdinal(sid)}`; }
  readerName(sid) { const n = this.customName(sid); return n ? `${n} (Reader)` : `Reader ${this.claudeOrdinal(sid)}`; }
  terminalName(sid) { const n = this.customName(sid); return n ? `${n} (Terminal)` : `Terminal ${this.claudeOrdinal(sid)}`; }

  pairShellOf(claudeSid) { return `shell:${this.ownerOf(claudeSid)}:claude${claudeNum(claudeSid)}`; }

  claudeOfPairShell(sid) {
    const [, owner, slot] = String(sid).match(PAIR_SHELL);
    if (slot !== "1") return `claude:${owner}:${slot}`;
    return isHub(owner) ? owner : `claude:${owner}`;
  }

  followReader(leaf) {
    const view = leaf?.view;
    if (view?.getViewType?.() !== VIEW_TERM || !view.session) return;
    const reader = this.app.workspace.getLeavesOfType(VIEW_READER).map((l) => l.view).find((v) => v?.sid === view.sid && v.place);
    if (!reader) return;
    reader.notePlace();
    const place = reader.place, session = view.session;
    if (session.followed === place.key) return;
    session.followed = place.key;
    requestAnimationFrame(() => requestAnimationFrame(() => session.showPlace(place)));
    setTimeout(() => { if (session.followed === place.key) session.showPlace(place); }, 350);
  }

  readerInFront(sid) {
    const view = this.app.workspace.getMostRecentLeaf()?.view;
    return view?.getViewType?.() === VIEW_READER && view.sid === sid && view.containerEl.isShown();
  }

  // With its Claude in the background, the Reader's tab is the one that shows the ● when it waits.
  readerLabel(sid) {
    return this.sessionLabel(sid).replace(this.claudeName(sid), this.readerName(sid));
  }

  // Your name on your messages in the Reader: the one you set in the sidebar, else your login's
  // first part ("jane.doe" → "Jane"). An empty name goes back to that.
  userName() {
    if (this.data.userName) return this.data.userName;
    const login = String(os.userInfo().username || "").split(/[._-]/)[0];
    return login ? login[0].toUpperCase() + login.slice(1) : "You";
  }

  setUserName(name) {
    this.data.userName = name.trim();
    this.save();
    this.renderSidebar();
    for (const el of document.querySelectorAll(".tsk-msg-who")) el.setText(this.userName());
  }

  // Rename a Claude (and with it its Reader). An empty name goes back to "Claude <n>".
  renameClaude(sid) {
    new NameModal(this.app, "Rename Claude", this.customName(sid), (name) => {
      const names = { ...(this.data.claudeNames || {}) };
      if (name) names[sid] = name; else delete names[sid];
      this.data.claudeNames = names;
      this.save();
      this.renderSidebar();
      this.refreshTabs();
    }, { placeholder: `Claude ${this.claudeOrdinal(sid)}`, allowEmpty: true }).open();
  }

  // ------------------------------------------------ Claudes in the background

  // Start a Claude in the background (no terminal tab needed), e.g. for its Reader. Opening its
  // terminal later shows the same running session. An exited or stopped Claude is only started
  // again with `restart` (you may have quit it on purpose).
  ensureClaude(sid, { restart = false } = {}) {
    if (!isClaudeSid(sid) || !this.specFor(sid)) return null;
    const s = this.session(sid);
    if (s.proc || (s.exited && !restart)) return s;
    if (s.exited) s.term.reset();
    // Not on screen: give it a roomy size instead of xterm's 80x24; a terminal tab refits it.
    if (!s.el.isConnected) { try { s.term.resize(120, 40); } catch (_) {} }
    s.start();
    return s;
  }

  // The Claude of every Reader in the shown layout runs.
  ensureReaderClaudes() {
    if (this.switching || this.unloading) return;
    for (const l of this.mainLeaves()) {
      const vs = l.getViewState();
      if (vs.type === VIEW_READER && isClaudeSid(vs.state?.sid)) this.ensureClaude(vs.state.sid);
    }
  }

  // Has this Claude's prompt come up since it started? Claude turns on bracketed paste right away,
  // so also wait for its first screen to settle (0.8 s with no output; the login shell and tsk
  // print first). Once true it stays true, so messages sent while Claude works go straight in.
  isReady(s) {
    if (!s?.proc || s.exited) return false;
    if (!s.ready && s.term.modes?.bracketedPasteMode &&
        (Date.now() - (s.lastOutput || 0) > 800 || Date.now() - (s.startedAt || 0) > 15000)) s.ready = true;
    return !!s.ready;
  }

  // Resolves once isReady (or the Claude stopped, or after 30 s).
  whenReady(s) {
    return new Promise((resolve) => {
      const t0 = Date.now();
      const tick = () => {
        if (!s.proc || s.exited || this.isReady(s) || Date.now() - t0 > 30000) return resolve();
        setTimeout(tick, 200);
      };
      tick();
    });
  }

  // Stop a Claude (e.g. one running in the background for a Reader) but keep its session, so it
  // counts as exited: Readers don't start it again by themselves; a Reader message or Enter in its
  // terminal does, resuming the same conversation.
  stopClaude(sid) {
    const s = this.sessions.get(sid);
    if (!s?.proc || s.exited) return;
    try { s.proc.kill("SIGTERM"); } catch (_) {}
  }

  // Type a message into a Claude terminal and submit it (multi-line text as one bracketed paste).
  // If that Claude isn't running, it's started in the background and gets the message when ready.
  sendToTerminal(sid, text, images = []) {
    const type = async (s) => {
      for (const [i, file] of images.entries()) {
        if (i) s.input(" ");
        await this.attachImage(s, file);
      }
      const words = images.length && text ? ` ${text}` : text;
      if (words) s.input(words.includes("\n") ? `\x1b[200~${words}\x1b[201~` : words);
      setTimeout(() => s.input("\r"), 80);
    };
    let s = this.sessions.get(sid);
    if (this.isReady(s)) { type(s); return true; }
    if (!s?.proc || s.exited) s = this.ensureClaude(sid, { restart: true });
    if (!s?.proc) { new Notice("tsk: couldn't start that Claude"); return false; }
    this.whenReady(s).then(() => { if (s.proc && !s.exited) type(s); });
    return true;
  }

  attachImage(s, file) {
    const { inputBoxText } = require(path.join(this.dir, "reader.js"));
    const tags = () => { try { return (inputBoxText(s.term).match(/\[Image #\d+\]/g) || []).length; } catch (_) { return 0; } };
    const before = tags();
    s.input(`\x1b[200~${file}\x1b[201~`);
    return new Promise((resolve) => {
      const t0 = Date.now();
      const tick = () => {
        if (!s.proc || s.exited || tags() > before || Date.now() - t0 > 5000) return resolve();
        setTimeout(tick, 50);
      };
      setTimeout(tick, 50);
    });
  }

  // The Reader for the Claude terminal you're in (or the current task's main Claude).
  openReader() {
    const id = this.data.current;
    const vs = this.app.workspace.getMostRecentLeaf()?.getViewState();
    const here = vs?.type === VIEW_TERM && isClaudeSid(vs.state?.sid) ? vs.state.sid : vs?.type === VIEW_READER ? vs.state?.sid : null;
    const sid = here || (isHub(id) ? id : `claude:${id}`);
    this.openItem(id, { kind: "reader", key: `reader:${sid}`, reader: sid });
  }

  // ------------------------------------------------ tasks

  scanTasks() {
    const out = [];
    // Active tasks live in Tasks/<task>/, finished ones in Tasks/Archive/<task>/ (tsk done moves them).
    const dirs = [TASKS_DIR, `${TASKS_DIR}/Archive`].flatMap((p) => this.app.vault.getAbstractFileByPath(p)?.children ?? []);
    for (const f of dirs) {
      if (!f.children || f.name.startsWith("_") || f.path === `${TASKS_DIR}/Archive`) continue;
      const summary = this.app.vault.getAbstractFileByPath(`${f.path}/0. Summary.md`)
        ?? this.app.vault.getAbstractFileByPath(`${f.path}/Summary.md`);
      if (!summary) continue;
      const meta = this.app.metadataCache.getFileCache(summary)?.frontmatter;
      if (!meta?.session) continue;
      out.push({
        id: String(meta.session),
        name: f.name,
        folder: f.path,
        summary: summary.path,
        abs: path.join(this.app.vault.adapter.getBasePath(), f.path),
        meta,
        key: meta.key || "",
        title: meta.title || f.name,
        icon: (typeof meta.icon === "string" && meta.icon.trim()) || ICONS[meta.type] || ICONS.Other,
        color: typeof meta.color === "string" && /^#[0-9a-fA-F]{3,8}$/.test(meta.color) ? meta.color : null,
      });
    }
    out.sort((a, b) => (a.meta.status === "done") - (b.meta.status === "done") ||
      String(b.meta.created || "").localeCompare(String(a.meta.created || "")) || a.name.localeCompare(b.name));
    const known = new Set(this.tasks.map((t) => t.id));
    const fresh = this.tasks.length ? out.filter((t) => !known.has(t.id) && t.meta.status !== "done") : [];
    this.tasks = out;
    this.ensureReaderClaudes(); // Readers opened before their task was known (Obsidian starting up)
    this.renderSidebar();
    for (const t of fresh) this.announce(t);
  }

  task(id) { return this.tasks.find((t) => t.id === id); }

  announce(t) {
    const n = new Notice(`New task ${t.name}. Click to open it.`, 15000);
    n.noticeEl.addClass("mod-clickable");
    n.noticeEl.onclick = () => { n.hide(); this.switchTo(t.id); };
  }

  onUri(params) {
    // obsidian://tsk?task=<session uuid, key or folder name>  (used by `tsk new`)
    const q = String(params.task || "").toLowerCase();
    if (!q) return;
    this.scanTasks();
    const t = this.tasks.find((x) => x.id === q || x.key.toLowerCase() === q || x.name.toLowerCase().includes(q));
    if (t) this.switchTo(t.id);
    else new Notice(`tsk: no task matches ${params.task}`);
  }

  workDir(t) { return t.meta.worktree ? path.join(WORKTREE_ROOT, t.meta.worktree) : t.abs; }

  // What a terminal runs, from its session id.
  specFor(sid) {
    const tsk = (...args) => [PYTHON, TSK, ...args];
    if (isHub(sid)) return { argv: tsk(HUBS[sid].cmd), cwd: HUBS[sid].dir };
    const [kind, id] = sid.split(":");
    if (kind === "claude" && isHub(id)) return { argv: tsk(HUBS[id].cmd, "--slot", String(claudeNum(sid))), cwd: HUBS[id].dir };
    if (kind === "claude") {
      const t = this.task(id);
      const n = claudeNum(sid);
      return t && { argv: tsk("launch", t.abs, ...(n > 1 ? ["--slot", String(n)] : [])), cwd: t.abs };
    }
    if (kind === "shell") {
      const t = this.task(id);
      return { argv: SHELL, cwd: t ? this.workDir(t) : isHub(id) ? HUBS[id].dir : HOME };
    }
    return null;
  }

  colorOf(id) { return isHub(id) ? HUBS[id].color : this.task(id)?.color || null; }

  ownerOf(sid) { return isHub(sid) ? sid : sid.split(":")[1]; }

  sessionLabel(sid) {
    const owner = this.ownerOf(sid);
    const t = this.task(owner);
    const who = t ? (t.key ? `${t.icon} ${t.key}` : `${t.icon} ${t.title}`) : isHub(owner) ? HUBS[owner].name : "";
    // What it is first ("Claude 3"), so it's still readable when a narrow tab cuts the title off.
    const what = isClaudeSid(sid) ? this.claudeName(sid)
      : isPairShellSid(sid) ? this.terminalName(this.claudeOfPairShell(sid))
      : `Shell ${sid.split(":")[2] || ""}`.trim();
    const s = this.sessions.get(sid);
    return `${s?.waiting ? "● " : ""}${what} · ${who}`;
  }

  tint(leaf, sid) {
    const el = leaf.tabHeaderEl;
    if (!el) return;
    const color = this.colorOf(this.ownerOf(sid || ""));
    el.toggleClass("tsk-colored", !!color);
    if (color) el.style.setProperty("--tsk-color", color);
    else el.style.removeProperty("--tsk-color");
    const claudeSid = isPairShellSid(sid) ? this.claudeOfPairShell(sid) : sid;
    const slot = claudeSid && isClaudeSid(claudeSid);
    el.toggleClass("tsk-slot", !!slot);
    if (slot) el.style.setProperty("--tsk-slot", this.slotColor(claudeSid));
    else el.style.removeProperty("--tsk-slot");
  }

  // Tint and title every terminal tab, including ones not shown yet (Obsidian loads a tab's
  // view only when you first show it, so those have no TerminalView to do it themselves).
  refreshTabs() {
    this.app.workspace.iterateAllLeaves((leaf) => {
      const vs = leaf.getViewState();
      if (![VIEW_TERM, VIEW_READER].includes(vs.type) || !vs.state?.sid) return;
      this.tint(leaf, vs.state.sid);
      const text = vs.type === VIEW_READER ? this.readerLabel(vs.state.sid) : this.sessionLabel(vs.state.sid);
      const t = leaf.tabHeaderInnerTitleEl;
      if (t && t.textContent !== text) t.setText(text);
    });
  }

  // ------------------------------------------------ sidebar items (a task's terminals and notes)

  itemsOf(id) {
    const claude = isHub(id) ? id : `claude:${id}`;
    const sids = new Set([claude]);
    for (const sid of this.sessions.keys()) if (this.ownerOf(sid) === id) sids.add(sid);
    const addFrom = (vs) => {
      if (vs?.type === VIEW_TERM && vs.state?.sid) sids.add(vs.state.sid);
      if (vs?.type === VIEW_READER && isClaudeSid(vs.state?.sid)) sids.add(vs.state.sid); // a Claude running in the background
    };
    if (id === this.data.current) this.mainLeaves().forEach((l) => addFrom(l.getViewState()));
    else (function walk(n) { if (!n) return; if (n.type === "leaf") addFrom(n.state); (n.children || []).forEach(walk); })(this.data.layouts[id]);
    const num = (sid) => Number(String(sid.split(":")[2] || 0).replace(/^claude/, ""));
    // Claude terminals first (the task's own, then extras by number), then shells.
    const rank = (sid) => sid === claude ? 0 : isClaudeSid(sid) ? 1 : isPairShellSid(sid) ? 2 : 3;
    const inItsPair = (sid) => isPairShellSid(sid) && sids.has(this.claudeOfPairShell(sid));
    const terms = [...sids].filter((sid) => !inItsPair(sid)).sort((a, b) => rank(a) - rank(b) || num(a) - num(b)).map((sid) => ({
      kind: "term", key: sid, sid,
      label: isClaudeSid(sid) ? this.claudeName(sid) : isPairShellSid(sid) ? this.terminalName(this.claudeOfPairShell(sid)) : `Shell ${num(sid)}`,
      icon: isClaudeSid(sid) ? "bot" : "terminal-square",
    }));
    // Each Claude is one row with its Reader: "Reader n | Claude n" (see TasksView.pairRow).
    const withReaders = (xs) => xs.map((x) => isClaudeSid(x.sid) ? { ...x, kind: "pair", group: x.group ?? "term" } : x);
    const t = this.task(id);
    if (!t) return withReaders(terms);
    const folder = this.app.vault.getAbstractFileByPath(t.folder);
    // Date-named notes (e.g. "2026-11-23 Triage.md") go last, newest first; the rest sort by name.
    const isDated = (p) => /^\d{4}-\d{2}-\d{2}/.test(p.split("/").pop());
    const files = (folder?.children ?? []).filter((f) => f.extension === "md").map((f) => f.path)
      .sort((a, b) => (isDated(a) - isDated(b)) || (isDated(a) ? b.localeCompare(a) : a.localeCompare(b)));
    if (!files.includes(`${t.folder}/${MY_NOTES}`)) files.push(`${t.folder}/${MY_NOTES}`);
    const notes = files.map((file) => {
      const base = file.split("/").pop().replace(/\.md$/, "");
      return { kind: "note", key: file, file, label: base.replace(/^\d+\.\s*/, ""),
        icon: base === MY_NOTES.replace(/\.md$/, "") ? "pencil" : "file-text",
        missing: !this.app.vault.getAbstractFileByPath(file) };
    });
    if (t.meta.type === "Triage") {
      const today = new Date().toLocaleDateString("sv");
      const day = `${t.folder}/${today} Triage.md`;
      const i = notes.findIndex((n) => n.file === day);
      if (i >= 0) notes.splice(1, 0, { ...notes.splice(i, 1)[0], label: `Today (${today})`, icon: "calendar" });
    }
    // Folders you made to group notes, before the loose notes (like the file explorer).
    const folders = (folder?.children ?? []).filter((f) => f.children && this.showFolder(f))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
      .map((f) => ({ kind: "folder", key: `dir:${f.path}`, folder: f.path, label: f.name, icon: "folder" }));
    // Order: Claude terminals and My notes first, then shells, then the task's folders and other notes.
    const mine = notes.filter((n) => n.file === `${t.folder}/${MY_NOTES}`);
    const rest = notes.filter((n) => !mine.includes(n));
    const claudes = terms.filter((x) => isClaudeSid(x.sid));
    const shells = terms.filter((x) => !isClaudeSid(x.sid));
    for (const x of [...claudes, ...mine]) x.group = 0;
    for (const x of shells) x.group = 1;
    for (const n of [...folders, ...rest]) n.group = 2;
    return [...withReaders(claudes), ...mine, ...shells, ...folders, ...rest];
  }

  // ------------------------------------------------ note folders

  // A subfolder is shown in the sidebar if it holds notes (at any depth) or is still empty (just
  // made, waiting for notes). Folders of other files (scripts, perf captures) and ".x"/"_x" aren't.
  showFolder(f) {
    if (/^[._]/.test(f.name)) return false;
    return !f.children.length || this.notesIn(f).length > 0;
  }

  notesIn(f) {
    return f.children.flatMap((c) => c.extension === "md" ? [c] : c.children && !/^[._]/.test(c.name) ? this.notesIn(c) : []);
  }

  noteFolders(root) {
    const out = [];
    const walk = (f) => { for (const c of f.children ?? []) if (c.children && this.showFolder(c)) { out.push(c.path); walk(c); } };
    walk(this.app.vault.getAbstractFileByPath(root));
    return out;
  }

  // Summary and My notes stay at the top of the task folder: tsk and Claude's instructions expect them there.
  movable(t, file) {
    return file !== t.summary && file !== `${t.folder}/${MY_NOTES}`;
  }

  folderName(name) { return String(name).replace(/[\\/:*?"<>|#^[\]]/g, " ").replace(/\s+/g, " ").trim(); }

  // Move a note or folder into another folder. Uses Obsidian's rename, so links to it are updated
  // and open tabs follow it.
  async moveNote(from, dir) {
    const vault = this.app.vault;
    const f = vault.getAbstractFileByPath(from);
    const d = vault.getAbstractFileByPath(dir);
    if (!f || !d?.children || f.parent?.path === dir || dir === from || dir.startsWith(from + "/")) return;
    const to = `${dir}/${f.name}`;
    if (vault.getAbstractFileByPath(to)) { new Notice(`tsk: ${d.name} already has a ${f.name}`); return; }
    try {
      await this.app.fileManager.renameFile(f, to);
      this.data.expanded = { ...(this.data.expanded || {}), [`dir:${dir}`]: true }; // show where it went
      this.save();
    } catch (e) { new Notice(`tsk: could not move ${f.name}: ${e.message}`); }
  }

  async newNoteFolder(parent, name) {
    name = this.folderName(name);
    if (!name) return null;
    const p = `${parent}/${name}`;
    try {
      if (!this.app.vault.getAbstractFileByPath(p)) await this.app.vault.createFolder(p);
    } catch (e) { new Notice(`tsk: could not make ${name}: ${e.message}`); return null; }
    this.data.expanded = { ...(this.data.expanded || {}), [`dir:${p}`]: true };
    this.save();
    this.renderSidebar();
    return p;
  }

  async renameNoteFolder(f, name) {
    name = this.folderName(name);
    if (!name || name === f.name) return;
    const to = `${f.parent.path}/${name}`;
    if (this.app.vault.getAbstractFileByPath(to)) { new Notice(`tsk: there's already a ${name}`); return; }
    try { await this.app.fileManager.renameFile(f, to); } catch (e) { new Notice(`tsk: could not rename: ${e.message}`); }
  }

  // Remove a folder but keep what's in it: its contents move up a level first.
  async removeNoteFolder(f) {
    const up = f.parent.path;
    for (const c of [...f.children]) await this.moveNote(c.path, up);
    if (f.children.length) { new Notice(`tsk: kept ${f.name}: some of its files have the same name as files in ${f.parent.name}`); return; }
    try { await this.app.vault.delete(f); } catch (e) { new Notice(`tsk: could not remove ${f.name}: ${e.message}`); }
  }

  reveal(p) {
    const f = this.app.vault.getAbstractFileByPath(p);
    const fe = this.app.internalPlugins?.getPluginById?.("file-explorer")?.instance;
    if (f && fe?.revealInFolder) fe.revealInFolder(f);
  }

  // A note or folder was moved or renamed: Obsidian updates the tabs on screen; update the other
  // tasks' saved layouts and the sidebar's open folders too.
  renamePaths(from, to) {
    const moved = (p) => p === from || String(p).startsWith(from + "/");
    const fix = (n) => {
      const st = n?.type === "leaf" ? n.state?.state : null;
      if (st?.file && moved(st.file)) st.file = to + st.file.slice(from.length);
      (n?.children || []).forEach(fix);
    };
    for (const [id, l] of Object.entries(this.data.layouts)) if (id !== this.data.current) fix(l);
    const ex = this.data.expanded || {};
    for (const k of Object.keys(ex)) {
      if (k.startsWith("dir:") && moved(k.slice(4))) { ex[`dir:${to}${k.slice(4 + from.length)}`] = ex[k]; delete ex[k]; }
    }
    this.save();
  }

  activeItemKey() {
    const leaf = this.app.workspace.getMostRecentLeaf();
    const vs = leaf?.getViewState();
    if (vs?.type === VIEW_READER) return `reader:${vs.state?.sid}`;
    return vs?.type === VIEW_TERM ? vs.state?.sid : vs?.state?.file ?? null;
  }

  async ensureNote(file) {
    if (this.app.vault.getAbstractFileByPath(file)) return;
    try { await this.app.vault.create(file, "# My notes\n\n"); } catch (e) { console.warn("tsk: could not create", file, e); }
  }

  matches(leaf, it) {
    const vs = leaf.getViewState();
    if (it.reader) return vs.type === VIEW_READER && vs.state?.sid === it.reader;
    return it.sid ? vs.type === VIEW_TERM && vs.state?.sid === it.sid : vs.state?.file === it.file;
  }

  // Show a task's terminal or note: switch to the task, then focus its tab, opening it
  // (next to the other terminals or notes) if it isn't in the layout.
  async openItem(id, it) {
    if (it.file && it.missing) await this.ensureNote(it.file);
    if (id !== this.data.current) await this.switchTo(id);
    if (it.reader) this.ensureClaude(it.reader);
    const ws = this.app.workspace;
    let leaf = this.mainLeaves().find((l) => this.matches(l, it));
    if (!leaf && it.reader) {
      // A Reader opens as a tab next to the other Readers; else beside its terminal if that's open
      // (to watch both); else as a tab with the notes.
      const reader = this.mainLeaves().find((l) => l.getViewState().type === VIEW_READER);
      const term = !reader && this.mainLeaves().find((l) => l.getViewState().type === VIEW_TERM && l.getViewState().state?.sid === it.reader);
      const kin = !reader && !term && this.mainLeaves().find((l) => ["markdown", VIEW_TERM, "empty"].includes(l.getViewState().type));
      if (reader) { ws.setActiveLeaf(reader, { focus: false }); leaf = ws.getLeaf("tab"); }
      else if (term) leaf = ws.createLeafBySplit(term, "vertical");
      else if (kin) { ws.setActiveLeaf(kin, { focus: false }); leaf = kin.getViewState().type === "empty" ? kin : ws.getLeaf("tab"); }
      else leaf = ws.getLeaf("split", "vertical");
      await leaf.setViewState({ type: VIEW_READER, state: { sid: it.reader }, active: true });
    }
    if (!leaf) {
      // Not open: add it as a tab in the Claude terminal's group (or next to any terminal or note).
      const kin = this.claudeLeaf() || this.mainLeaves().find((l) => [VIEW_TERM, "markdown"].includes(l.getViewState().type));
      const empty = this.mainLeaves().find((l) => l.getViewState().type === "empty");
      if (kin) { ws.setActiveLeaf(kin, { focus: false }); leaf = ws.getLeaf("tab"); }
      else leaf = empty || ws.getLeaf("split", "vertical");
      await leaf.setViewState(it.sid
        ? { type: VIEW_TERM, state: { sid: it.sid }, active: true }
        : { type: "markdown", state: { file: it.file, mode: "source", source: false }, active: true });
    }
    await leaf.loadIfDeferred?.();
    ws.setActiveLeaf(leaf, { focus: true });
    if (it.reader && leaf.view?.input) leaf.view.input.focus();
    else if (it.sid) leaf.view?.focus?.();
    this.renderSidebar();
  }

  // Open a file from a finished task in the Home layout (reusing its tab if it's already open).
  async openArchived(file) {
    if (this.data.current !== HOME_ID) await this.switchTo(HOME_ID);
    const ws = this.app.workspace;
    let leaf = this.mainLeaves().find((l) => l.getViewState().state?.file === file.path);
    if (!leaf) {
      const empty = this.mainLeaves().find((l) => l.getViewState().type === "empty");
      const kin = this.mainLeaves().find((l) => l.getViewState().type !== "empty");
      if (empty) leaf = empty;
      else { if (kin) ws.setActiveLeaf(kin, { focus: false }); leaf = ws.getLeaf("tab"); }
      await leaf.openFile(file);
    }
    await leaf.loadIfDeferred?.();
    ws.setActiveLeaf(leaf, { focus: true });
    this.renderSidebar();
  }

  closeItem(it) {
    if (this.data.claudeNames?.[it.sid]) { delete this.data.claudeNames[it.sid]; this.save(); }
    if (isClaudeSid(it.sid)) {
      // The Claude stops and its terminal tab closes; its Reader stays open (saying Claude has
      // exited; a message there starts it again). Stopped, not removed, so the Reader doesn't
      // start it again by itself.
      this.stopClaude(it.sid);
      const isTerm = (vs) => vs?.type === VIEW_TERM && vs.state?.sid === it.sid;
      for (const l of this.mainLeaves()) if (isTerm(l.getViewState())) l.detach();
      const strip = (n) => { if (n?.children) n.children = n.children.filter((c) => !(c.type === "leaf" && isTerm(c.state))).map((c) => (strip(c), c)); };
      for (const l of Object.values(this.data.layouts)) strip(l);
      this.save();
      this.renderSidebar();
      return;
    }
    const leaf = this.mainLeaves().find((l) => this.matches(l, it));
    if (leaf) { leaf.detach(); return; } // closing the tab ends the terminal
    this.killSession(it.sid);
    const strip = (n) => { if (n?.children) n.children = n.children.filter((c) => !(c.type === "leaf" && c.state?.state?.sid === it.sid)).map((c) => (strip(c), c)); };
    for (const l of Object.values(this.data.layouts)) strip(l);
    this.save();
    this.renderSidebar();
  }

  // A task's dot: waiting if any of its Claude terminals waits for you, else running if any runs.
  freshFeedback() {
    try { return this.app.plugins.plugins["feedback-board"]?.freshCount?.() || 0; } catch (_) { return 0; }
  }

  statusOf(id) {
    const live = [...this.sessions.values()].filter((s) => isClaudeSid(s.sid) && this.ownerOf(s.sid) === id && !s.exited);
    if (!live.length) return null;
    return live.some((s) => s.waiting) ? "waiting" : "running";
  }

  badgeEntries() {
    const pinned = this.tasks.filter(isPinnedProject);
    const order = [HOME_ID, OTHER_ID, ...pinned.map((t) => t.id), ...this.tasks.filter((t) => !pinned.includes(t)).map((t) => t.id)];
    const states = new Map();
    for (const s of this.sessions.values()) {
      if (!isClaudeSid(s.sid) || s.exited || !s.proc) continue;
      if (s.waitFlag && s.focused()) s.seen();
      const state = s.waiting ? "waiting" : s.busy ? "working" : null;
      if (!state) continue;
      const owner = this.ownerOf(s.sid);
      if (states.get(owner) !== "waiting") states.set(owner, state);
    }
    const entries = order.filter((id) => states.has(id)).map((id) => ({ id, state: states.get(id), color: this.colorOf(id) || BADGE_FALLBACK_COLOR }));
    if (entries.length <= BADGE_MAX) return entries;
    const kept = new Set([...entries.filter((e) => e.state === "waiting"), ...entries.filter((e) => e.state === "working")].slice(0, BADGE_MAX));
    return entries.filter((e) => kept.has(e));
  }

  // ------------------------------------------------ sessions

  session(sid) {
    let s = this.sessions.get(sid);
    if (!s) {
      s = new Session(this, sid);
      this.sessions.set(sid, s);
    }
    return s;
  }

  killSession(sid) {
    const s = this.sessions.get(sid);
    if (!s) return;
    this.sessions.delete(sid);
    s.kill();
    this.renderSidebar();
  }

  sessionsChanged() {
    if (this.sidebarTimer) return;
    this.sidebarTimer = setTimeout(() => { this.sidebarTimer = null; this.renderSidebar(); this.refreshTabs(); }, 100);
  }

  renderSidebar() {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TASKS)) if (leaf.view instanceof TasksView) leaf.view.render();
  }

  theme() {
    const cs = getComputedStyle(document.body);
    const v = (n) => cs.getPropertyValue(n).trim();
    const dark = document.body.hasClass("theme-dark");
    return {
      background: v("--background-primary"),
      foreground: v("--text-normal"),
      cursor: v("--text-accent") || v("--text-normal"),
      cursorAccent: v("--background-primary"),
      selectionBackground: v("--text-selection") || (dark ? "#3a4a6080" : "#b4d5fe80"),
      ...(dark ? {
        // GitHub Dark-style palette, readable on Obsidian's dark background.
        black: "#484f58", red: "#ff7b72", green: "#3fb950", yellow: "#d29922", blue: "#58a6ff", magenta: "#bc8cff",
        cyan: "#39c5cf", white: "#b1bac4", brightBlack: "#6e7681", brightRed: "#ffa198", brightGreen: "#56d364",
        brightYellow: "#e3b341", brightBlue: "#79c0ff", brightMagenta: "#d2a8ff", brightCyan: "#56d4dd", brightWhite: "#f0f6fc",
      } : {
        black: "#24292f", red: "#cf222e", green: "#116329", yellow: "#4d2d00", blue: "#0969da", magenta: "#8250df",
        cyan: "#1b7c83", white: "#6e7781", brightBlack: "#57606a", brightRed: "#a40e26", brightGreen: "#1a7f37",
        brightYellow: "#633c01", brightBlue: "#218bff", brightMagenta: "#a475f9", brightCyan: "#3192aa", brightWhite: "#8c959f",
      }),
    };
  }

  // ------------------------------------------------ one tab per note / terminal / Reader

  // What a main-area tab shows, as a key: two tabs with the same key are duplicates.
  leafKey(l) {
    const vs = l.getViewState();
    if (vs.type === "markdown" && vs.state?.file) return `file:${vs.state.file}`;
    if ((vs.type === VIEW_TERM || vs.type === VIEW_READER) && vs.state?.sid) return `${vs.type}:${vs.state.sid}`;
    return null;
  }

  // Order in which tabs were first seen, so the tab that was there first is the one kept.
  leafSeq(l) {
    if (!this.leafSeqs.has(l)) this.leafSeqs.set(l, this.nextLeafSeq++);
    return this.leafSeqs.get(l);
  }

  dedupeSoon() {
    if (this.dedupeTimer) return;
    this.dedupeTimer = setTimeout(() => { this.dedupeTimer = null; this.dedupeLeaves(); }, 30);
  }

  // Keep one tab per note, terminal and Reader in the main area (all panes, not just one tab group).
  // For each duplicate: the tab you just opened it in is undone (closed, or, if it navigated there
  // from another note via a link or the file explorer, sent back to that note); otherwise the newer
  // copy is closed. The tab that already had it is focused if you were on a copy.
  // fresh: a layout was just loaded, so no tab was "just opened"; only older copies are kept.
  async dedupeLeaves({ fresh = false } = {}) {
    if (this.switching || this.deduping) return;
    const ws = this.app.workspace;
    const leaves = this.mainLeaves();
    for (const l of leaves) this.leafSeq(l); // tabs seen for the first time get the newest numbers
    // The tab you just opened something in: it's new, or shows something else than last time.
    const recent = ws.getMostRecentLeaf();
    const before = recent && this.leafStates.get(recent);
    const active = !fresh && recent && (!before || before.type !== recent.getViewState().type ||
      JSON.stringify(before.state?.file ?? before.state?.sid) !== JSON.stringify(recent.getViewState().state?.file ?? recent.getViewState().state?.sid)) ? recent : null;
    const byKey = new Map();
    for (const l of leaves) {
      const k = this.leafKey(l);
      if (k) byKey.set(k, [...(byKey.get(k) || []), l]);
    }
    const dupes = [...byKey.values()].filter((ls) => ls.length > 1);
    if (dupes.length) {
      this.deduping = true;
      let focus = null;
      try {
        for (const ls of dupes) {
          ls.sort((a, b) => this.leafSeq(a) - this.leafSeq(b));
          // Keep the oldest copy, unless the oldest is the tab you just navigated in: then keep the
          // copy that was already there and send this tab back.
          let keep = ls[0];
          if (keep === active && ls.length > 1) keep = ls[1];
          for (const l of ls) {
            if (l === keep) continue;
            const prev = this.leafStates.get(l);
            const vs = l.getViewState();
            if (l === active || l === recent) focus = keep;
            if (vs.type === "markdown" && prev?.type === "markdown" && prev.state?.file && prev.state.file !== vs.state?.file) {
              await l.setViewState(prev); // it navigated here from another note: go back to that one
            } else {
              l.detach();
            }
          }
          // A terminal shown in two tabs lives in one element; make sure it's in the tab we kept.
          const v = keep.view;
          if (v instanceof TerminalView && v.session && v.session.el.parentElement !== v.contentEl) v.session.attach(v.contentEl);
        }
        if (focus) {
          await focus.loadIfDeferred?.();
          ws.setActiveLeaf(focus, { focus: true });
        }
      } catch (e) {
        console.warn("tsk: could not close a duplicate tab", e);
      } finally {
        this.deduping = false;
      }
    }
    // Remember what each tab shows now, for sending a tab back next time.
    for (const l of this.mainLeaves()) this.leafStates.set(l, l.getViewState());
  }

  // Another tab still shows this terminal (so closing one copy mustn't end it).
  // Its Reader counts too: with the Reader open, the Claude keeps running in the background.
  shownElsewhere(sid, leaf) {
    return this.mainLeaves().some((l) => l !== leaf && [VIEW_TERM, VIEW_READER].includes(l.getViewState().type) && l.getViewState().state?.sid === sid);
  }

  // ------------------------------------------------ layouts

  mainLeaves() {
    const out = [];
    // Not `(l) => out.push(l)`: Obsidian stops iterating when the callback returns something truthy,
    // and push returns the new length, so that only ever saw the first tab.
    this.app.workspace.iterateRootLeaves((l) => { out.push(l); });
    return out;
  }

  saveCurrentLayout() {
    if (this.switching) return;
    this.data.layouts[this.data.current] = this.app.workspace.getLayout().main;
    this.save();
  }

  defaultLayout(id) {
    const leaf = (state) => ({ id: rid(), type: "leaf", state });
    const tabs = (children, extra = {}) => ({ id: rid(), type: "tabs", children, ...extra });
    // The Claude runs in the background; its Reader is what you see (the terminal never opens by itself).
    const term = leaf({ type: VIEW_READER, state: { sid: isHub(id) ? id : `claude:${id}` } });
    if (id === HOME_ID) return { main: { id: rid(), type: "split", direction: "vertical", children: [tabs([term])] }, active: term.id };
    if (id === OTHER_ID) return { main: { id: rid(), type: "split", direction: "vertical", children: [tabs([term])] }, active: term.id };
    const t = this.task(id);
    const files = [`${t.folder}/${MY_NOTES}`, t.summary];
    for (const n of ["1. Research.md", "1. Instructions.md", "1. Notes.md", "2. Execution.md", "2. Log.md", "Research.md", "Execution.md"]) {
      const p = `${t.folder}/${n}`;
      if (this.app.vault.getAbstractFileByPath(p)) files.push(p);
    }
    if (t.meta.type === "Triage") {
      const today = new Date().toLocaleDateString("sv"); // YYYY-MM-DD
      const day = `${t.folder}/Days/${today}/0. Summary.md`;
      if (this.app.vault.getAbstractFileByPath(day)) files.push(day);
    }
    const notes = files.map((file) => leaf({ type: "markdown", state: { file, mode: "source", source: false } }));
    return {
      main: { id: rid(), type: "split", direction: "vertical", children: [tabs([term, ...notes], { currentTab: 0 })] },
      active: term.id,
    };
  }

  async switchTo(id, { fresh = false } = {}) {
    if (this.switching) return;
    if (id !== HOME_ID && id !== OTHER_ID && !this.task(id)) { new Notice("tsk: that task no longer exists"); return; }
    if (id === this.data.current && !fresh) { this.focusClaude(); return; }
    this.saveCurrentLayout();
    this.switching = true;
    try {
      const layout = this.app.workspace.getLayout();
      const saved = !fresh && this.data.layouts[id];
      if (!saved && this.task(id)) await this.ensureNote(`${this.task(id).folder}/${MY_NOTES}`);
      if (saved) {
        layout.main = saved;
        delete layout.active;
      } else {
        const d = this.defaultLayout(id);
        layout.main = d.main;
        if (d.active) layout.active = d.active; else delete layout.active;
      }
      this.data.current = id;
      await this.app.workspace.changeLayout(layout);
    } catch (e) {
      console.error("tsk: switching layout failed", e);
      new Notice(`tsk: could not open the layout (${e.message}). Try "Reset layout" from the task's menu.`);
    } finally {
      this.switching = false;
    }
    await this.dedupeLeaves({ fresh: true }); // tidy layouts saved with duplicate tabs
    this.saveCurrentLayout();
    this.ensureReaderClaudes();
    this.renderSidebar();
    this.focusClaude();
  }

  resetLayout(id) {
    delete this.data.layouts[id];
    this.save();
    if (id === this.data.current) this.switchTo(id, { fresh: true });
  }

  // The current task's main Claude as shown: its Reader, or its terminal if you opened that.
  claudeLeaf() {
    const id = this.data.current;
    const want = isHub(id) ? id : `claude:${id}`;
    const is = (type) => (l) => l.getViewState().type === type && l.getViewState().state?.sid === want;
    return this.mainLeaves().find(is(VIEW_READER)) || this.mainLeaves().find(is(VIEW_TERM));
  }

  async focusClaude() {
    const leaf = this.claudeLeaf();
    if (!leaf) return;
    await leaf.loadIfDeferred?.();
    this.app.workspace.setActiveLeaf(leaf, { focus: true });
    if (leaf.view?.input) leaf.view.input.focus(); else leaf.view?.focus?.();
  }

  // An extra Claude session for a task (or 🎀 Other): started in the background, with its Reader
  // opened as a tab next to the other Readers.
  async newClaude(id) {
    if (!isHub(id) && !this.task(id)) { new Notice("tsk: that task no longer exists"); return; }
    if (id !== this.data.current) await this.switchTo(id);
    const n = Math.max(1, this.data.claudes[id] || 1) + 1;
    this.data.claudes[id] = n;
    this.save();
    const sid = `claude:${id}:${n}`;
    await this.openItem(id, { kind: "reader", key: `reader:${sid}`, reader: sid });
  }

  async newShell(id) {
    if (id !== this.data.current) await this.switchTo(id);
    const n = (this.data.shells[id] || 0) + 1;
    this.data.shells[id] = n;
    const sid = `shell:${id}:${n}`;
    // Open it as a tab next to the task's Claude terminal.
    const anchor = this.claudeLeaf();
    let leaf;
    if (anchor) {
      this.app.workspace.setActiveLeaf(anchor, { focus: false });
      leaf = this.app.workspace.getLeaf("tab");
    } else {
      leaf = this.app.workspace.getLeaf("split", "vertical");
    }
    await leaf.setViewState({ type: VIEW_TERM, state: { sid }, active: true });
    this.app.workspace.setActiveLeaf(leaf, { focus: true });
    leaf.view?.focus?.();
  }

  async restartClaude(id, which) {
    const sid = which || (isHub(id) ? id : `claude:${id}`);
    const s = this.sessions.get(sid);
    if (s?.proc) { s.proc.removeAllListeners("exit"); s.proc.kill("SIGTERM"); s.proc = null; s.exited = true; }
    this.ensureClaude(sid, { restart: true }); // in the background; its terminal and Reader show it
    if (id !== this.data.current) await this.switchTo(id);
    else if (!this.claudeLeaf()) this.resetLayout(id);
  }

  async revealSidebar() {
    let leaf = this.app.workspace.getLeavesOfType(VIEW_TASKS)[0];
    if (!leaf) {
      leaf = this.app.workspace.getLeftLeaf(false);
      await leaf.setViewState({ type: VIEW_TASKS, active: true });
    }
    this.app.workspace.revealLeaf(leaf);
  }

  newTaskPrompt() {
    new Notice("Start a task by telling Claude about it, e.g. \"/task I took UUM-123\", to any Claude (the 🎀 Other one works).", 8000);
    this.switchTo(OTHER_ID);
  }

  // Park a task in the sidebar's "Hidden" group, or bring it back: sets or removes `hidden: true`
  // in its summary's frontmatter (the metadata change rescans the task list).
  async setHidden(t, on) {
    const f = this.app.vault.getAbstractFileByPath(t.summary);
    if (!f) { new Notice(`tsk: can't find ${t.summary}`); return; }
    await this.app.fileManager.processFrontMatter(f, (fm) => { if (on) fm.hidden = true; else delete fm.hidden; });
  }

  markDone(t) {
    new ConfirmModal(this.app, `Finish ${t.name}?`,
      "Runs `tsk done`: stops its Claudes and terminals, marks the task done and moves its folder to Tasks/Archive/. " +
      "To have Claude write the final status into the notes first, ask the task's Claude instead.",
      "Mark done", () => {
        for (const sid of [...this.sessions.keys()]) if (this.ownerOf(sid) === t.id) this.killSession(sid);
        setTimeout(() => cp.execFile(PYTHON, [TSK, "done", t.name], { env: this.childEnv(), windowsHide: true }, async (err, stdout, stderr) => {
          if (err) { new Notice(`tsk done failed: ${stderr || err.message}`, 10000); return; }
          new Notice(stdout.trim() || `done: ${t.name}`);
          delete this.data.layouts[t.id];
          if (this.data.current === t.id) await this.switchTo(HOME_ID, { fresh: true });
          this.save();
        }), 1500);
      }).open();
  }
};
