// tsk Reader: a Claude terminal's conversation as readable, selectable text, with side threads.
//
// - It follows the session's transcript (~/.claude/projects/<project>/<session>.jsonl), which
//   Claude Code appends to as the conversation goes, and renders your prompts and Claude's
//   replies as markdown. Tool calls show as one dim line each; thinking is left out.
// - Select text in a reply (or just right-click a paragraph) → "Ask Claude about this" opens a
//   thread right under that line. Its questions go to a fork of the session
//   (`claude -p --resume <id> --fork-session`), so the answer knows the whole conversation but
//   stays out of it. Follow-ups continue that fork, with the terminal's tools and connectors in
//   auto mode. Threads are saved in threads/<session id>.json next to this file, so they survive
//   restarts; a question still being answered keeps going when the Reader switches away (RUNS).
// - The box at the bottom types into the real Claude terminal, so you can keep the main
//   conversation going from here too. That Claude runs in the background (main.js starts it for
//   every open Reader); a message to one that has exited or was stopped starts it again.
// Plain JS; main.js passes in what it needs from Obsidian and the plugin.

const fs = require("fs");
const path = require("path");
const cp = require("child_process");

const HOLD_END_MS = 2500;
const MESSAGES_PER_LOAD = 20;
const LOAD_BUDGET_BYTES = 32 * 1024 * 1024;
const READ_CHUNK_BYTES = 4 * 1024 * 1024;
const REWIND_SEARCH_LOADS = 5;
const ENTRY_TYPES = /"type":"(user|assistant|attachment|system|queue-operation)"/;
const CLEAR_POLL_MS = 150;
const CLEAR_GIVE_UP_MS = 8000;
const CLEAR_COMMAND = /^\/(clear|reset|new)\s*$/;
const RAIL_FOOT = 26; // height of the rail's foot, where its "#" button is (keep in step with .tsk-reader-rail's padding-bottom)
const ANCHORS = "p, li, h1, h2, h3, h4, h5, h6, pre, blockquote, table";
const SIDE_PROMPT = "You are answering in a side thread about one passage of this conversation, opened from a " +
  "reader view. Answer the question about that passage directly and concisely. You have the same tools and " +
  "connectors as the main conversation. Connectors (Linear and others) finish connecting a few " +
  "seconds after this thread starts, so one may be missing from your tool list at first: before saying a " +
  "connector isn't available, load it with ToolSearch (e.g. \"+linear\"), and never start another claude " +
  "process to reach one.";

const norm = (s) => String(s || "").replace(/\s+/g, " ").trim();
const PASTE_BLOCK = /<pasted_content id="([^"]*)">\r?\n?([\s\S]*?)\r?\n?<\/pasted_content id="\1">/g;
const withoutPasteTags = (s) => s.replace(PASTE_BLOCK, "$2").trim();
const isSystemNotice = (s) => /^\s*<(?!pasted_content\b)[a-z][\w-]*[\s>\/]/i.test(s);
const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

// Side-thread questions still being answered, by thread id. Shared by every Reader, so one that
// is switched to another Claude (or closed and reopened) and back shows the live thread, still
// streaming, instead of a fresh copy from disk that doesn't know an answer is on its way.
const RUNS = new Map();

// Slash commands for the "/" menu in the Reader's box: Claude Code's built-ins, your skills and
// commands (~/.claude), enabled plugins' ones, and the checkout's .claude/commands and skills.
// Built-ins marked "terminal" open a full-screen menu, which shows in the Claude terminal.
const BUILTIN_COMMANDS = [
  ["add-dir", "Add a working directory"], ["agents", "Manage subagents (terminal)"],
  ["clear", "Clear the conversation and start fresh"], ["compact", "Summarise the conversation to free context"],
  ["config", "Open settings (terminal)"], ["context", "Show what is using the context window"],
  ["cost", "Show the session's cost and duration"], ["doctor", "Check the Claude Code install"],
  ["export", "Export the conversation"], ["fast", "Toggle fast mode"], ["help", "Show help"],
  ["hooks", "Manage hooks (terminal)"], ["init", "Write a CLAUDE.md for this codebase"],
  ["mcp", "Manage MCP servers (terminal)"], ["memory", "Edit memory files (terminal)"],
  ["model", "Pick the model (terminal)"], ["permissions", "Manage permissions (terminal)"],
  ["plugin", "Manage plugins (terminal)"], ["release-notes", "Show release notes"],
  ["resume", "Resume another conversation (terminal)"], ["review", "Review a pull request"],
  ["rewind", "Rewind the conversation (terminal)"], ["status", "Show version, model and account"],
  ["todos", "Show the todo list"], ["usage", "Show plan usage limits"],
];
const HOME = require("os").homedir();
const STATUS_DIR = path.join(HOME, ".local/share/tsk/status"); // each session's status line, saved by ~/.claude/statusline.sh
const LIVE_GRACE_MS = 1500;
const PASTES = path.join(HOME, ".local/share/tsk/pastes");
const PASTE_KEEP_MS = 7 * 24 * 3600 * 1000;
const IMAGE_EXT = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };
const WELCOME_BANNER = /[\u2580-\u259F].*Claude Code v\d/;
let slashCache = { key: "", at: 0, list: [] };
function slashCommands(projectDirs) {
  const key = projectDirs.join("|");
  if (slashCache.key === key && Date.now() - slashCache.at < 30000) return slashCache.list;
  const read = (f) => { try { return fs.readFileSync(f, "utf8"); } catch { return ""; } };
  const ls = (d) => { try { return fs.readdirSync(d); } catch { return []; } };
  const descOf = (text) => {
    const fm = /^---\n([\s\S]*?)\n---/.exec(text);
    const d = fm && /^description:\s*(.*)$/m.exec(fm[1]);
    if (d) return d[1].replace(/^["']|["']$/g, "");
    return (text.replace(/^---\n[\s\S]*?\n---/, "").split("\n").find((l) => l.trim()) || "").replace(/^#+\s*/, "");
  };
  const found = new Map();
  const add = (name, desc, source) => { if (!found.has(name)) found.set(name, { name, desc: clip(norm(desc), 140), source }); };
  const scan = (root, prefix, source) => {
    for (const d of ls(path.join(root, "skills"))) {
      const text = read(path.join(root, "skills", d, "SKILL.md"));
      if (text) add(prefix + d, descOf(text), source);
    }
    for (const f of ls(path.join(root, "commands"))) if (f.endsWith(".md")) add(prefix + f.slice(0, -3), descOf(read(path.join(root, "commands", f))), source);
  };
  for (const dir of projectDirs) scan(path.join(dir, ".claude"), "", path.basename(dir));
  scan(path.join(HOME, ".claude"), "", "");
  try {
    const enabled = JSON.parse(read(path.join(HOME, ".claude/settings.json")) || "{}").enabledPlugins || {};
    const installed = JSON.parse(read(path.join(HOME, ".claude/plugins/installed_plugins.json")) || "{}").plugins || {};
    for (const [id, installs] of Object.entries(installed)) {
      if (enabled[id] === false || !installs[0]?.installPath) continue;
      const name = id.split("@")[0];
      scan(installs[0].installPath, `${name}:`, name);
    }
  } catch { /* no plugins */ }
  for (const [name, desc] of BUILTIN_COMMANDS) add(name, desc, "");
  const list = [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
  slashCache = { key, at: Date.now(), list };
  return list;
}

module.exports = ({ ItemView, Menu, MarkdownRenderer, loadPrism, setIcon, VIEW_READER, CLAUDE_BIN, THREAD_CWD, rid, ISSUE_REF, ISSUE_URL }) => class ReaderView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.sid = null;       // the Claude terminal this reads, e.g. "claude:<task>" or "other"
    this.navigation = false;
  }

  getViewType() { return VIEW_READER; }
  getIcon() { return "book-open-text"; }
  getDisplayText() { return this.sid ? this.plugin.readerLabel(this.sid) : "Reader"; }
  getState() { return { sid: this.sid }; }

  onPaneMenu(menu, source) {
    super.onPaneMenu(menu, source);
    if (this.sid) menu.addItem((i) => i.setTitle("Rename Claude…").setIcon("pencil").setSection("action").onClick(() => this.plugin.renameClaude(this.sid)));
  }

  async setState(state, result) {
    if (state?.sid && state.sid !== this.sid) {
      this.closeMini(); // that terminal goes back before the Reader switches to another Claude
      this.sid = state.sid;
      if (this.feed) this.applyFont();
      this.reset();
      this.plugin.tint(this.leaf, this.sid);
    }
    await super.setState(state, result);
  }

  async onOpen() {
    const root = this.contentEl;
    root.empty();
    root.addClass("tsk-reader-view");
    this.applyFont();
    const main = root.createDiv({ cls: "tsk-reader-main" });
    this.scroller = main.createDiv({ cls: "tsk-reader-scroll" });
    // Your messages, numbered, down the right side: click one to jump to it.
    this.railEl = main.createDiv({ cls: "tsk-reader-rail" });
    // The scroll bar lives in the rail (the text's own is hidden), so the text gets the full width.
    this.thumb = main.createDiv({ cls: "tsk-reader-thumb" });
    // "#" at the foot of the rail: hides or shows the numbers (in every Reader).
    this.railBtn = main.createDiv({ cls: "tsk-rail-toggle clickable-icon", text: "#",
      attr: { "aria-label": "Show / hide your message numbers", "data-tooltip-position": "left" } });
    this.railBtn.toggleClass("is-off", !!this.plugin.settings.railHidden);
    this.railBtn.onclick = () => {
      this.plugin.settings.railHidden = !this.plugin.settings.railHidden;
      this.plugin.applyTermOptions(); // saves, and updates every Reader
      requestAnimationFrame(() => this.updateThumb());
    };
    this.registerDomEvent(this.scroller, "scroll", () => { this.markRail(); this.updateThumb(); this.notePlace(); });
    this.registerDomEvent(this.thumb, "mousedown", (e) => this.dragThumb(e));
    const touched = () => { this.touchedAt = Date.now(); };
    this.registerDomEvent(this.scroller, "wheel", touched, { passive: true });
    this.registerDomEvent(this.scroller, "keydown", touched);
    this.registerDomEvent(this.thumb, "mousedown", touched);
    this.earlierBtn = this.scroller.createDiv({ cls: "tsk-reader-earlier" });
    this.feed = this.scroller.createDiv({ cls: "tsk-reader-feed" });
    const ro = new ResizeObserver(() => { this.keepEnd(); this.updateThumb(); });
    this.registerDomEvent(this.scroller, "mousedown", () => { this.pressedAt = Date.now(); });
    ro.observe(this.scroller);
    ro.observe(this.feed);
    this.register(() => ro.disconnect());
    this.emptyEl = this.scroller.createDiv({ cls: "tsk-reader-empty" });
    // The reply Claude is writing right now, read off its terminal screen (the transcript only
    // gets a block once it's finished). Plain text; replaced by the rendered block when it lands.
    this.liveEl = this.scroller.createDiv({ cls: "tsk-msg tsk-msg-assistant tsk-live" });
    this.liveEl.createSpan({ cls: "tsk-msg-mark", text: "⏺" });
    this.liveBody = this.liveEl.createDiv({ cls: "tsk-msg-body" });
    this.liveEl.toggle(false);
    this.waitingEl = this.scroller.createDiv({ cls: "tsk-reader-waiting" });
    ro.observe(this.liveEl);
    ro.observe(this.waitingEl);
    this.agentStrip = this.plugin.AgentStrip ? new this.plugin.AgentStrip(this, root.createDiv({ cls: "tsk-agents" })) : null;
    this.buildFooter(root.createDiv({ cls: "tsk-reader-footer" }));
    this.registerDomEvent(this.feed, "contextmenu", (e) => this.onContextMenu(e));
    this.registerDomEvent(this.feed, "click", (e) => this.onLinkClick(e));
    const markSeen = () => this.plugin.sessions.get(this.sid)?.seen();
    this.registerDomEvent(root, "mousedown", markSeen);
    this.registerDomEvent(root, "focusin", markSeen);
    this.registerInterval(window.setInterval(() => this.poll(), 1000));
    this.reset();
  }

  async onClose() {
    this.closeMini();
    this.closed = true;
    this.liveOff?.();
    clearTimeout(this.liveTimer);
    clearTimeout(this.graceTimer);
    clearInterval(this.clearTimer);
    const p = this.plugin;
    const closedByYou = !p.switching && !p.unloading && !p.deduping;
    const isReader = this.getViewType() === VIEW_READER;
    if (isReader && this.sid && closedByYou && !p.shownElsewhere(this.sid, this.leaf)) p.killSession(this.sid);
  }

  // ------------------------------------------------ live preview of the reply being written

  // Follow the terminal's screen updates (at most every 150 ms) while this Reader is open.
  watchTerminal() {
    const s = this.plugin.sessions.get(this.sid) || null;
    if (s === this.liveSession) return;
    this.liveOff?.();
    this.liveOff = null;
    this.liveSession = s;
    if (s) {
      const d = s.term.onWriteParsed(() => {
        if (!this.liveTimer) this.liveTimer = setTimeout(() => { this.liveTimer = null; this.updateLive(); }, 150);
      });
      this.liveOff = () => { try { d.dispose(); } catch (_) {} };
    }
    this.updateLive();
  }

  updateLive() {
    if (this.closed || !this.liveEl) return;
    this.updatePrompt();
    const s = this.liveSession;
    let text = "";
    try { text = s && !s.exited && !s.disposed ? liveText(s.term) : ""; } catch (e) { console.warn("tsk: live preview", e); }
    if (this.clearing || text === this.staleLive) text = "";
    if (text && !this.liveShown && !this.inTranscript(text)) this.poll();
    if (text && this.inTranscript(text)) text = ""; // that block has landed and is rendered above
    if (!text) this.liveSince = 0;
    else if (!this.liveShown) {
      this.liveSince ||= Date.now();
      if (Date.now() - this.liveSince < LIVE_GRACE_MS) {
        clearTimeout(this.graceTimer);
        this.graceTimer = setTimeout(() => this.updateLive(), 100);
        return;
      }
    }
    if (text === this.liveShown) return;
    const nearBottom = this.scroller.scrollHeight - this.scroller.scrollTop - this.scroller.clientHeight < 120;
    this.liveShown = text;
    this.liveBody.setText(text);
    this.liveEl.toggle(!!text);
    if (text) this.emptyEl.toggle(false);
    if (nearBottom) this.scroller.scrollTop = this.scroller.scrollHeight;
  }

  // Is this on-screen text one of the last replies already in the transcript? Compared on letters
  // and digits only, since the terminal shows markdown rendered (no **, #, fences or link URLs).
  inTranscript(text) {
    const key = alnum(text).slice(0, 80);
    if (!key) return true;
    const recent = (this.items || []).filter((i) => i.role === "assistant").slice(-5);
    return recent.some((i) => alnum(i.text.replace(/^[ \t]*(```|~~~).*$/gm, "")).startsWith(key));
  }

  // Obsidian's reading font by default; the terminal's font if you turned that on in settings.
  applyFont() {
    this.contentEl.toggleClass("is-mono", !!this.plugin.settings.readerMono);
    this.contentEl.toggleClass("is-rail-hidden", !!this.plugin.settings.railHidden);
    this.railBtn?.toggleClass("is-off", !!this.plugin.settings.railHidden);
    this.contentEl.style.setProperty("--tsk-reader-font", this.plugin.settings.fontFamily);
    this.contentEl.style.setProperty("--tsk-reader-size", `${this.plugin.termFontSize()}px`);
    if (this.sid) this.contentEl.style.setProperty("--tsk-slot", this.plugin.slotColor(this.sid)); // its Claude's colour
    const color = this.sid && this.plugin.colorOf(this.plugin.ownerOf(this.sid));
    if (color) this.contentEl.style.setProperty("--tsk-color", color);
    else this.contentEl.style.removeProperty("--tsk-color");
  }

  // ------------------------------------------------ following the transcript

  reset() {
    if (!this.feed) return;
    this.file = null;
    this.sessionId = null;
    this.offset = 0;
    this.head = 0;
    this.loaded = false;
    this.items = [];
    this.queue = [];
    this.dequeued = 0;
    this.rendered = new Map(); // key -> { el, body, ready }
    this.liveGroup = null;     // the newest group of tool calls in the feed
    this.threads = [];
    this.threadEls = new Map();
    this.results = new Map(); // tool_use id -> { text, error }: what each tool call returned
    this.answers = new Map(); // AskUserQuestion id -> { question: answer }, as Claude Code saved them
    this.askCards = new Map(); // AskUserQuestion id -> { it, box }: its "✓ Answered" record in the feed
    this.openTools = new Map(); // tool_use id -> { it, box }: tool calls opened up
    this.finishedTools = new Set(); // tool_use ids that have a result (a question with one is answered)
    this.feed.empty();
    this.clearRail();
    this.endClear();
    this.staleLive = "";
    this.poll();
  }

  poll() {
    this.readTranscript();
    this.updateWaiting();
    this.refreshTimesOnNewDay();
  }

  refreshTimesOnNewDay() {
    const today = new Date().toDateString();
    if (today === this.timesDay) return;
    this.timesDay = today;
    for (const el of this.feed?.querySelectorAll(".tsk-msg-time") || []) el.setText(timeLabel(el.dataset.at));
  }

  readTranscript() {
    if (!this.sid || !this.feed || this.closed) return;
    const tr = this.plugin.transcriptFor(this.sid);
    if (this.clearing) this.followClear(tr);
    else if (tr && tr.file !== this.file) {
      if (this.file) this.staleLive = this.screenReply();
      this.switchFile(tr);
    }
    this.cwd = tr?.cwd || this.cwd;
    this.agentStrip?.follow(this.clearing ? null : this.file, this.sessionId);
    this.updateFooter();
    this.checkRewind();
    this.updatePrompt();
    this.updateInfo();
    this.contentEl.style.setProperty("--tsk-slot", this.plugin.slotColor(this.sid)); // renumbers as Claudes close
    // The task's colour: your messages, Claude's ⏺ and the borders use it.
    const color = this.plugin.colorOf(this.plugin.ownerOf(this.sid));
    if (color) this.contentEl.style.setProperty("--tsk-color", color);
    else this.contentEl.style.removeProperty("--tsk-color");
    this.watchTerminal(); // the terminal may have been opened (or restarted) since
    if (this.clearing) { this.showEmpty("Conversation cleared."); return; }
    if (!this.file) { this.showEmpty("No conversation yet. Send Claude a message below and it shows up here."); return; }
    if (!this.readEntries()) this.showEmpty("No messages yet.");
  }

  readEntries() {
    let size;
    try { size = fs.statSync(this.file).size; } catch (_) { return false; }
    if (this.loaded && (size < this.offset || size - this.offset > LOAD_BUDGET_BYTES)) {
      this.blankFeed();
      this.firstLoad = true;
    }
    if (size === this.offset) return true;
    const before = this.items.length;
    if (this.loaded) {
      const { entries, end } = entriesBetween(this.file, this.offset, size);
      this.offset = end;
      for (const e of entries) this.addEntry(e, this.itemsOf(e));
    } else {
      const end = lastLineEnd(this.file, size);
      const { start, found } = this.readBack(end);
      this.offset = end;
      this.head = start;
      this.loaded = true;
      for (const { e, items } of found) this.addEntry(e, items);
      this.numberMessages();
    }
    if (this.items.length !== before) this.renderNew(before);
    return true;
  }

  itemsOf(e) {
    const kept = this.items;
    this.items = [];
    try {
      this.take(e);
      for (const it of this.items) it.at = e.timestamp;
      return this.items;
    } finally {
      this.items = kept;
    }
  }

  addEntry(e, items) {
    this.followQueue(e);
    if (e.type === "queue-operation") return;
    const n = this.items.length;
    this.items.push(...items);
    this.followChain(e, n);
  }

  readBack(end) {
    const found = [];
    let messages = 0;
    const start = linesBack(this.file, end, (line, at) => {
      const e = parseEntry(line);
      if (!e) return false;
      const items = this.itemsOf(e);
      found.push({ e, items });
      const spoken = items.filter((it) => it.role === "user" || it.role === "assistant").length;
      messages += spoken;
      return spoken > 0 && (messages >= MESSAGES_PER_LOAD || end - at >= LOAD_BUDGET_BYTES);
    });
    return { start, found: found.reverse() };
  }

  loadEarlier() {
    const { start, found } = this.readBack(this.head);
    const newer = { items: this.items, itemsAfter: this.itemsAfter, lastUuid: this.lastUuid, forks: this.forks };
    this.items = [];
    this.itemsAfter = new Map();
    this.lastUuid = null;
    this.forks = [];
    for (const { e, items } of found) {
      if (e.type === "queue-operation") continue;
      const n = this.items.length;
      this.items.push(...items);
      this.followChain(e, n);
    }
    const added = this.items;
    const olderLast = this.lastUuid;
    this.head = start;
    this.items = [...added, ...newer.items];
    for (const [uuid, n] of newer.itemsAfter) this.itemsAfter.set(uuid, n + added.length);
    this.lastUuid = newer.lastUuid || olderLast;
    for (const fork of newer.forks) {
      if (fork.atHead && (!olderLast || fork.parent === olderLast)) {
        if (!olderLast) this.forks.push(fork);
        continue;
      }
      if (this.itemsAfter.has(fork.parent)) this.rewindItems(this.itemsAfter.get(fork.parent), this.items.indexOf(fork.item));
      else this.forks.push({ ...fork, atHead: false });
    }
    this.numberMessages();
    return added;
  }

  showEarlier() {
    this.holdFrom = 0;
    const h = this.scroller.scrollHeight;
    const box = createDiv();
    const jobs = this.loadEarlier().map((it) => this.renderItem(it, box));
    this.feed.prepend(...box.childNodes);
    this.markRewound();
    this.updateEarlier();
    this.railEl.empty();
    this.updateRail();
    Promise.all(jobs).then(() => {
      this.placeThreads();
      this.scroller.scrollTop += this.scroller.scrollHeight - h;
    });
  }

  numberMessages() {
    this.userCount = 0;
    for (const it of this.items) {
      if (it.role !== "user" || !it.n) continue;
      it.n = ++this.userCount;
      const el = this.rendered.get(it.key)?.el;
      if (!el) continue;
      el.dataset.n = String(it.n);
      el.querySelector(".tsk-msg-num")?.setText(` · ${it.n}`);
    }
    this.pinned = null;
  }

  followQueue(e) {
    const drop = (match) => { const i = this.queue.findIndex(match); if (i >= 0) this.queue.splice(i, 1); return i >= 0; };
    if (e.type === "queue-operation") {
      if (e.operation === "enqueue" && typeof e.content === "string") this.queue.push(e.content);
      else if (e.operation === "remove") drop((text) => text === e.content);
      else if (e.operation === "dequeue") this.dequeued++;
      return;
    }
    if (e.type !== "user" || e.isSidechain || !this.dequeued) return;
    const c = e.message?.content;
    const text = typeof c === "string" ? c : Array.isArray(c) ? c.filter((b) => b?.type === "text").map((b) => b.text).join("\n") : "";
    if (!text.trim()) return;
    const arrived = norm(text);
    if (!drop((waiting) => norm(waiting) && arrived.includes(norm(waiting)))) this.queue.shift();
    this.dequeued--;
  }

  keepEnd() {
    if (!this.scroller) return;
    if (!this.scroller.clientHeight) { this.away = true; return; }
    const back = this.away;
    this.away = false;
    if (back && this.stick === false && this.lastTop != null) {
      if (Math.abs(this.scroller.scrollTop - this.lastTop) > 2) this.scroller.scrollTop = this.lastTop;
      return;
    }
    if (!this.stick || (!back && Date.now() - (this.pressedAt || 0) < 600)) return;
    this.scroller.scrollTop = this.scroller.scrollHeight;
  }

  notePlace() {
    if (!this.scroller?.clientHeight || !this.feed || this.away) return;
    const view = this.scroller.getBoundingClientRect();
    const atEnd = this.scroller.scrollTop + this.scroller.clientHeight >= this.scroller.scrollHeight - 40;
    const settling = this.stick && this.holdFrom && Date.now() - this.holdFrom < HOLD_END_MS && Math.max(this.touchedAt || 0, this.pressedAt || 0) < this.holdFrom;
    if (!atEnd && settling) { this.scroller.scrollTop = this.scroller.scrollHeight; return; }
    this.stick = atEnd;
    this.lastTop = this.scroller.scrollTop;
    const texts = [];
    if (!atEnd) {
      for (const el of this.feed.querySelectorAll(".tsk-msg")) {
        const box = el.getBoundingClientRect();
        if (!box.height || box.bottom <= view.top + 8) continue;
        if (texts.length >= 8 || box.top > view.bottom + view.height) break;
        const parts = [...el.querySelectorAll(ANCHORS)].filter((part) => !part.querySelector(ANCHORS));
        for (const part of parts.length ? parts : [el.querySelector(".tsk-msg-text, .tsk-tool-what, .tsk-msg-body") || el]) {
          if (part.getBoundingClientRect().bottom <= view.top + 8) continue;
          texts.push(part.textContent);
          if (texts.length >= 8) break;
        }
      }
    }
    const key = JSON.stringify([atEnd, texts[0] || ""]);
    if (key === this.place?.key) return;
    this.place = { key, atEnd, texts };
  }

  updateWaiting() {
    if (!this.waitingEl) return;
    const s = this.plugin.sessions.get(this.sid);
    const working = s && !s.exited && s.proc && s.busy && !this.clearing;
    const mine = working ? (this.queue || []).filter((text) => text.trim() && !isSystemNotice(text)).map(withoutPasteTags) : [];
    const key = JSON.stringify(mine);
    if (key === this.waitingShown) return;
    this.waitingShown = key;
    const nearBottom = this.scroller.scrollHeight - this.scroller.scrollTop - this.scroller.clientHeight < 120;
    this.waitingEl.empty();
    for (const text of mine) {
      const card = this.waitingEl.createDiv({ cls: "tsk-waiting-msg" });
      card.createDiv({ cls: "tsk-waiting-label", text: "Waiting: Claude reads this after the current step" });
      card.createDiv({ cls: "tsk-waiting-text", text });
    }
    if (nearBottom && mine.length) this.scroller.scrollTop = this.scroller.scrollHeight;
  }

  startClear() {
    if (this.plugin.sessions.get(this.sid)?.busy) return;
    this.staleLive = this.screenReply();
    this.clearing = { from: this.sessionId, since: Date.now() };
    this.blankFeed();
    this.threads = [];
    this.updateEarlier();
    this.updateLive();
    this.showEmpty("Conversation cleared.");
    clearInterval(this.clearTimer);
    this.clearTimer = window.setInterval(() => this.poll(), CLEAR_POLL_MS);
  }

  followClear(tr) {
    if (tr && tr.sessionId !== this.clearing.from) {
      this.endClear();
      this.switchFile(tr);
      return;
    }
    const s = this.plugin.sessions.get(this.sid);
    const stillComing = s && !s.exited && (!this.plugin.isReady(s) || s.busy);
    if (stillComing) this.clearing.since = Date.now();
    if (Date.now() - this.clearing.since < CLEAR_GIVE_UP_MS) return;
    this.endClear();
    const unchanged = tr || (this.file && { file: this.file, sessionId: this.sessionId, cwd: this.cwd });
    if (unchanged) this.switchFile(unchanged);
  }

  endClear() {
    this.clearing = null;
    clearInterval(this.clearTimer);
    this.clearTimer = null;
  }

  screenReply() {
    const s = this.plugin.sessions.get(this.sid);
    try { return s && !s.exited && !s.disposed ? liveText(s.term) : ""; } catch (_) { return ""; }
  }

  switchFile(tr) {
    this.file = tr.file;
    this.sessionId = tr.sessionId;
    this.cwd = tr.cwd;
    this.blankFeed();
    this.firstLoad = true;
    this.stick = true;
    this.lastTop = null;
    this.holdFrom = Date.now();
    this.threadsPath = path.join(this.plugin.dir, "threads", `${tr.sessionId}.json`);
    try { this.threads = JSON.parse(fs.readFileSync(this.threadsPath, "utf8")); } catch (_) { this.threads = []; }
    this.threads = this.threads.map((t) => RUNS.get(t.id) || t); // a question still running: the live thread
  }

  blankFeed() {
    this.offset = 0;
    this.head = 0;
    this.loaded = false;
    this.forks = [];
    this.items = [];
    this.queue = [];
    this.dequeued = 0;
    this.rendered = new Map();
    this.liveGroup = null;
    this.itemsAfter = new Map(); // entry uuid -> how many items there were once it was read
    this.lastUuid = null;        // the newest entry of the conversation
    this.threadEls = new Map();
    this.results = new Map();
    this.answers = new Map();
    this.askCards = new Map();
    this.openTools = new Map();
    this.finishedTools = new Set();
    this.feed.empty();
    this.clearRail();
    this.updateEarlier();
  }

  // A slash command you ran ("/context") shows as a message of yours; what it printed (Claude Code
  // writes it with terminal colour codes) as an output block under it.
  takeCommand(e, text) {
    const tag = (t) => text.match(new RegExp(`<${t}>([\\s\\S]*?)</${t}>`))?.[1];
    const name = tag("command-name");
    if (name) {
      const cmd = `${name.trim()} ${(tag("command-args") || "").trim()}`.trim();
      this.items.push({ key: e.uuid, role: "user", text: cmd });
      return;
    }
    const out = [tag("local-command-stdout"), tag("local-command-stderr")].filter(Boolean).join("\n");
    const clean = out.replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, "").replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "").replace(/\s+$/, "");
    if (clean.trim()) this.items.push({ key: e.uuid, role: "output", text: clean, error: !!tag("local-command-stderr") });
  }

  // One transcript entry -> zero or more items.
  take(e) {
    if (e.type === "attachment") {
      const a = e.attachment;
      // Typed while Claude was busy. "<…>" is a subagent's report or a notification, not something you typed.
      if (a?.type === "queued_command" && typeof a.prompt === "string" && a.prompt.trim() && !isSystemNotice(a.prompt))
        this.items.push({ key: e.uuid, role: "user", text: withoutPasteTags(a.prompt), n: ++this.userCount }); // typed while Claude was busy
      return;
    }
    if (e.isSidechain || e.isMeta) return;
    // Slash commands that run in Claude Code itself (/context, /mcp, /cost…) are "system" entries
    // whose text is in e.content: one with <command-name>, then one with <local-command-stdout>.
    if (e.type === "system") { if (e.subtype === "local_command" && typeof e.content === "string") this.takeCommand(e, e.content); return; }
    const c = e.message?.content;
    if (e.type === "user") {
      // What tool calls returned, shown when you open one up.
      for (const b of Array.isArray(c) ? c : []) {
        if (b?.type !== "tool_result" || !b.tool_use_id) continue;
        const out = typeof b.content === "string" ? b.content
          : Array.isArray(b.content) ? b.content.map((x) => (x?.type === "text" ? x.text : x?.type === "image" ? "[image]" : "")).join("\n") : "";
        this.results.set(b.tool_use_id, { text: clipLong(out), error: !!b.is_error });
        const ans = e.toolUseResult?.answers;
        if (ans && typeof ans === "object") this.answers.set(b.tool_use_id, ans);
        const card = this.askCards.get(b.tool_use_id);
        if (card) this.fillAnswered(card.it, card.box);
        const open = this.openTools.get(b.tool_use_id);
        if (open) this.toolDetail(open.it, open.box);
      }
      for (const b of Array.isArray(c) ? c : []) if (b?.type === "tool_result" && b.tool_use_id) this.finishedTools.add(b.tool_use_id);
      const text = typeof c === "string" ? c : Array.isArray(c) ? c.filter((b) => b?.type === "text").map((b) => b.text).join("\n") : "";
      const images = Array.isArray(c) ? c.filter((b) => b?.type === "image" && b.source?.type === "base64" && b.source.data)
        .map((b) => `data:${b.source.media_type || "image/png"};base64,${b.source.data}`) : [];
      // Tool results have no text; slash commands (/task, /compact…) and their output are taken apart;
      // any other "<…>" is a reminder or notification.
      if (/^\s*<(command-(name|message|args)|local-command-(stdout|stderr))>/.test(text)) this.takeCommand(e, text);
      else if ((text.trim() || images.length) && !isSystemNotice(text)) this.items.push({ key: e.uuid, role: "user", text: withoutPasteTags(text), n: ++this.userCount, images });
      return;
    }
    (Array.isArray(c) ? c : []).forEach((b, i) => {
      const key = `${e.uuid}:${i}`;
      if (b?.type === "text" && b.text?.trim()) this.items.push({ key, role: "assistant", text: b.text });
      else if (b?.type === "tool_use") this.items.push({ key, role: "tool", text: toolLine(b), id: b.id, name: b.name, input: b.input || {} });
    });
  }

  // A rewind (/rewind, Esc Esc) isn't written to the transcript; the next message you send just
  // continues from an earlier entry instead of the newest one, leaving the rewound part as a dead
  // branch. Seen here as: a message of yours whose parent isn't the previous entry. (Parallel tool
  // calls fork too, but only tool results, never your messages.)
  followChain(e, before) {
    if (!e.uuid || e.isSidechain) return;
    const it = this.items[this.items.length - 1];
    const mine = this.items.length > before && it.role === "user" && it.key === e.uuid;
    if (mine && e.parentUuid && e.parentUuid !== this.lastUuid) {
      if (this.itemsAfter.has(e.parentUuid)) this.rewindItems(this.itemsAfter.get(e.parentUuid), this.items.length - 1);
      else this.forks.push({ item: it, parent: e.parentUuid, atHead: !this.lastUuid });
    }
    this.itemsAfter.set(e.uuid, this.items.length);
    this.lastUuid = e.uuid;
  }

  // Hide items [from, to) as rewound.
  rewindItems(from, to) {
    for (let i = from; i < to; i++) {
      const it = this.items[i];
      if (!it || it.rewound) continue;
      it.rewound = true;
      this.rendered.get(it.key)?.el.addClass("is-rewound");
    }
    this.markRewound();
  }

  // Rewound parts stay in the Reader, greyed out, with a "↩ Rewound" line above each run: you keep
  // the whole text, while Claude no longer has it. (A tool group whose calls were all rewound is
  // greyed out like them.) Run after rendering and after every rewind.
  markRewound() {
    if (!this.feed) return;
    for (const l of this.feed.querySelectorAll(":scope > .tsk-rewound-label")) l.remove();
    for (const g of this.feed.querySelectorAll(".tsk-tool-group"))
      g.toggleClass("is-rewound", !!g.querySelector(".tsk-msg") && !g.querySelector(".tsk-msg:not(.is-rewound)"));
    let prev = false;
    for (const el of [...this.feed.children]) {
      const now = el.hasClass("is-rewound");
      if (now && !prev) el.before(createDiv({ cls: "tsk-rewound-label", text: "↩ Rewound: Claude no longer has this part of the conversation" }));
      prev = now;
    }
  }

  // After you send /rewind from the Reader's box, Claude shows its rewind menu in the terminal. Once
  // you've picked a message there and Claude's message box is back (two polls in a row, as Claude
  // may redraw between screens), take that message into the Reader's box. Esc in the menu brings
  // the box back empty, which adoptRewound leaves alone.
  checkRewind() {
    const w = this.rewindWatch;
    if (!w) return;
    const s = this.plugin.sessions.get(this.sid);
    if (!s || s.exited || s.disposed || Date.now() - w.at > 10 * 60000) { this.rewindWatch = null; return; }
    let box = true;
    try { box = promptBoxOnScreen(s.term); } catch (_) {}
    if (!box) { w.menu = true; w.back = 0; return; }
    if (!w.menu || ++w.back < 2) return;
    this.rewindWatch = null;
    this.adoptRewound();
  }

  // After a /rewind: Claude puts the message you went back to into its own input box. Take it into
  // the Reader's box instead (and clear Claude's), and mark that message and what came after it as rewound,
  // as the transcript will once you send the next message.
  adoptRewound() {
    const s = this.plugin.sessions.get(this.sid);
    if (!s || s.exited || s.disposed || this.closed) return;
    let text = "";
    try { text = inputBoxText(s.term); } catch (_) {}
    if (!text) return;
    const want = norm(text);
    const find = () => {
      const mine = this.items.filter((it) => it.role === "user" && !it.rewound).reverse();
      return mine.find((it) => norm(it.text) === want) || mine.find((it) => want.length >= 20 && norm(it.text).startsWith(want.slice(0, 60)));
    };
    let hit = find();
    for (let i = 0; !hit && this.head > 0 && i < REWIND_SEARCH_LOADS; i++) {
      this.showEarlier();
      hit = find();
    }
    if (!hit) return; // not one of your messages (e.g. a placeholder): leave it alone
    this.rewindItems(this.items.indexOf(hit), this.items.length);
    s.input("\x7f".repeat(hit.text.length + 10)); // empty Claude's box
    this.input.value = hit.text;
    this.autosize(this.input);
    this.input.focus();
  }

  renderNew(from) {
    const nearBottom = this.firstLoad || this.scroller.scrollHeight - this.scroller.scrollTop - this.scroller.clientHeight < 120;
    const jobs = this.items.slice(from).map((it) => this.renderItem(it, this.feed));
    this.updateEarlier();
    this.updateRail();
    this.emptyEl.toggle(!this.items.length);
    if (!this.items.length) this.showEmpty("No messages yet.");
    const first = this.firstLoad;
    this.firstLoad = false;
    this.markRewound();
    Promise.all(jobs).then(() => {
      this.placeThreads();
      this.updateLive(); // the block being previewed may just have landed
      if (nearBottom) this.scroller.scrollTop = this.scroller.scrollHeight;
      if (first) { this.stick = true; this.holdFrom = Date.now(); }
      if (first) requestAnimationFrame(() => { this.scroller.scrollTop = this.scroller.scrollHeight; });
    });
  }

  // ------------------------------------------------ the rail: your messages, numbered

  clearRail() {
    this.userCount = 0; // your messages so far, for numbering them
    this.pinned = null;
    this.railEl?.empty();
  }

  // One number per message of yours, in order; hover shows how it starts.
  updateRail() {
    const mine = this.items.filter((it) => it.role === "user" && it.n);
    for (const it of mine.slice(this.railEl.childElementCount)) {
      const b = this.railEl.createDiv({ cls: "tsk-rail-num", text: String(it.n),
        attr: { "aria-label": clip(norm(it.text), 140), "data-tooltip-position": "left" } });
      b.onclick = () => this.jumpTo(it);
    }
    this.railEl.scrollTop = this.railEl.scrollHeight; // the newest number stays in view
    this.markRail();
  }

  jumpTo(it) {
    this.holdFrom = 0;
    requestAnimationFrame(() => {
      const el = this.feed.querySelector(`.tsk-msg-user[data-n="${it.n}"]`);
      if (!el) return;
      this.scroller.scrollTop += el.getBoundingClientRect().top - this.scroller.getBoundingClientRect().top - 12;
      this.pinned = { n: it.n, top: this.scroller.scrollTop }; // highlighted until you scroll yourself
      this.markRail();
      el.addClass("is-flash");
      setTimeout(() => el.removeClass("is-flash"), 1200);
    });
  }

  // Highlight the number of the message you're reading: the last one of yours whose top is above the
  // top of the view (+ a little). Scrolled to the bottom, a message can't reach the top, so there it's
  // the last one of yours whose top is on screen.
  markRail() {
    if (!this.railEl?.childElementCount) return;
    const view = this.scroller.getBoundingClientRect();
    const atBottom = this.scroller.scrollTop + this.scroller.clientHeight >= this.scroller.scrollHeight - 4;
    const line = atBottom ? view.bottom - 20 : view.top + 60;
    let cur = null;
    for (const el of this.feed.querySelectorAll(".tsk-msg-user[data-n]")) {
      if (el.getBoundingClientRect().top <= line) cur = el.dataset.n; else break;
    }
    if (!cur) cur = this.feed.querySelector(".tsk-msg-user[data-n]")?.dataset.n;
    if (this.pinned && Math.abs(this.scroller.scrollTop - this.pinned.top) < 3) cur = String(this.pinned.n);
    else this.pinned = null;
    for (const b of this.railEl.children) b.toggleClass("is-current", b.textContent === cur);
  }

  // Size and place the scroll thumb on the rail from the text's scroll position.
  updateThumb() {
    const { scrollTop, scrollHeight, clientHeight } = this.scroller;
    const fits = scrollHeight <= clientHeight + 1;
    this.thumb.toggleClass("is-hidden", fits);
    if (fits) return;
    const track = clientHeight - RAIL_FOOT; // the "#" button sits under it
    const h = Math.max(28, (track * clientHeight) / scrollHeight);
    this.thumb.style.height = `${h}px`;
    this.thumb.style.top = `${(scrollTop / (scrollHeight - clientHeight)) * (track - h)}px`;
  }

  dragThumb(e) {
    e.preventDefault();
    const y0 = e.clientY, top0 = this.scroller.scrollTop;
    const { scrollHeight, clientHeight } = this.scroller;
    const per = (scrollHeight - clientHeight) / Math.max(1, clientHeight - RAIL_FOOT - this.thumb.offsetHeight);
    this.thumb.addClass("is-dragging");
    const move = (ev) => { this.scroller.scrollTop = top0 + (ev.clientY - y0) * per; };
    const up = () => { this.thumb.removeClass("is-dragging"); document.removeEventListener("mousemove", move); document.removeEventListener("mouseup", up); };
    document.addEventListener("mousemove", move);
    document.addEventListener("mouseup", up);
  }

  showEmpty(text) {
    if (this.items?.length) { this.emptyEl.toggle(false); return; }
    this.emptyEl.setText(text);
    this.emptyEl.toggle(true);
  }

  updateEarlier() {
    this.earlierBtn.setText("Show earlier messages");
    this.earlierBtn.onclick = () => this.showEarlier();
    this.earlierBtn.toggle(this.head > 0);
  }

  // Consecutive tool calls go into one foldable group: "▸ 14 tool calls · Bash ×11, Write ×2, Read".
  // A lone tool call is shown as a plain line.
  toolGroup(parent) {
    const last = parent.lastElementChild;
    if (last?.hasClass?.("tsk-tool-group")) return last;
    const g = parent.createDiv({ cls: "tsk-tool-group" });
    const head = g.createDiv({ cls: "tsk-tool-group-head" });
    head.createSpan({ cls: "tsk-tool-group-chevron" });
    head.createSpan({ cls: "tsk-tool-group-label" });
    head.onclick = () => { g.autoOpened = false; g.toggleClass("is-open", !g.hasClass("is-open")); }; // yours from now on
    g.createDiv({ cls: "tsk-tool-group-list" });
    g.toolNames = [];
    return g;
  }

  updateToolGroup(g) {
    const n = g.toolNames.length;
    g.dataset.n = String(n);
    const counts = new Map();
    for (const name of g.toolNames) counts.set(name, (counts.get(name) || 0) + 1);
    const kinds = [...counts].map(([name, c]) => (c > 1 ? `${name} ×${c}` : name)).join(", ");
    g.querySelector(".tsk-tool-group-label").setText(`${n} tool calls · ${kinds}`);
  }

  renderItem(it, parent) {
    if (this.rendered.has(it.key)) return Promise.resolve();
    if (it.role === "tool") {
      const g = this.toolGroup(parent);
      g.toolNames.push(toolName(it.text.split("  ")[0]));
      this.updateToolGroup(g);
      // The newest group of tool calls is always open, so you can follow along. It folds once a newer
      // group starts, unless you opened or folded it yourself (then it stays as you left it).
      if (parent === this.feed && g !== this.liveGroup) {
        const prev = this.liveGroup;
        if (prev?.autoOpened) { prev.removeClass("is-open"); prev.autoOpened = false; }
        if (g.autoOpened !== false) { g.addClass("is-open"); g.autoOpened = true; }
        this.liveGroup = g;
      }
      parent = g.querySelector(".tsk-tool-group-list");
    }
    const el = parent.createDiv({ cls: `tsk-msg tsk-msg-${it.role}${it.rewound ? " is-rewound" : ""}` });
    el.dataset.key = it.key;
    el.createSpan({ cls: "tsk-msg-mark", text: it.role === "user" ? "›" : it.role === "tool" ? "·" : it.role === "output" ? "⎿" : "⏺" });
    const body = el.createDiv({ cls: "tsk-msg-body" });
    let ready = Promise.resolve();
    if (it.role === "assistant") {
      // Click ⏺ to fold the answer down to its first line (and again to unfold it).
      const mark = el.querySelector(".tsk-msg-mark");
      mark.addClass("is-toggle");
      mark.setAttr("aria-label", "Fold / unfold this answer");
      mark.onclick = (e) => { e.stopPropagation(); el.toggleClass("is-folded", !el.hasClass("is-folded")); };
      body.addClass("markdown-rendered");
      ready = MarkdownRenderer.render(this.app, it.text, body, this.plugin.sourcePathFor(this.sid), this).then(() => this.enhance(body));
      if (timeLabel(it.at)) {
        const time = el.createSpan({ cls: "tsk-msg-time", text: timeLabel(it.at), attr: { "aria-label": new Date(it.at).toLocaleString() } });
        time.dataset.at = it.at;
      }
    } else if (it.role === "tool") {
      const [name, ...what] = it.text.split("  ");
      const line = body.createDiv({ cls: "tsk-tool-line" });
      line.createSpan({ cls: `tsk-tool-name is-${toolKind(name)}`, text: toolName(name) });
      if (what.length) line.createSpan({ cls: "tsk-tool-what", text: what.join("  ") });
      // Click the line to see what Claude sent the tool and what came back (like ctrl+o in Claude Code).
      if (it.id) {
        line.addClass("is-clickable");
        line.onclick = () => {
          const open = !el.hasClass("is-open");
          el.toggleClass("is-open", open);
          if (open) {
            const box = body.createDiv({ cls: "tsk-tool-detail" });
            this.openTools.set(it.id, { it, box });
            this.toolDetail(it, box);
          } else {
            body.querySelector(".tsk-tool-detail")?.remove();
            this.openTools.delete(it.id);
          }
        };
      }
      // A question Claude asked you stays in the conversation with what you picked.
      if (it.name === "AskUserQuestion" && it.id) {
        const box = body.createDiv({ cls: "tsk-answered" });
        this.askCards.set(it.id, { it, box });
        this.fillAnswered(it, box);
      }
    } else if (it.role === "output") {
      body.createEl("pre", { cls: `tsk-cmd-output${it.error ? " is-error" : ""}`, text: it.text });
    } else {
      const who = body.createDiv({ cls: "tsk-msg-who", text: this.plugin.userName() }); // so each of your turns stands out from Claude's text
      if (it.n) { who.createSpan({ cls: "tsk-msg-num", text: ` · ${it.n}` }); el.dataset.n = String(it.n); }
      body.createDiv({ cls: "tsk-msg-text", text: it.text });
      if (it.images?.length) {
        const pics = body.createDiv({ cls: "tsk-msg-images" });
        for (const src of it.images) {
          const img = pics.createEl("img", { attr: { src, "aria-label": "Click to enlarge" } });
          img.onclick = () => img.toggleClass("is-big", !img.hasClass("is-big"));
        }
      }
    }
    this.rendered.set(it.key, { el, body, ready });
    return ready;
  }

  // A tool call opened up: its input (a command, an edit as a diff, a file written…) and its result.
  // "✓ Answered": each question of an AskUserQuestion call with its options, yours marked. Empty
  // until it has a result (while Claude waits, the card above the message box asks it).
  fillAnswered(it, box) {
    box.empty();
    const res = this.results.get(it.id);
    if (!res) return;
    const answers = this.answers.get(it.id) || answersFromText(res.text);
    const qs = it.input?.questions || [];
    if (res.error || !Object.keys(answers).length) {
      box.createDiv({ cls: "tsk-answered-head is-skipped", text: "✕ Not answered" });
      return;
    }
    box.createDiv({ cls: "tsk-answered-head", text: "✓ Answered" });
    for (const q of qs) {
      const a = answers[q.question];
      const qe = box.createDiv({ cls: "tsk-q" });
      if (q.header) qe.createDiv({ cls: "tsk-q-head" }).createSpan({ cls: "tsk-q-chip", text: q.header });
      qe.createDiv({ cls: "tsk-q-text", text: q.question });
      const opts = q.options || [];
      const parts = a == null ? [] : q.multiSelect ? String(a).split(", ") : [String(a)];
      const own = parts.filter((x) => !opts.some((o) => o.label === x)); // typed yourself
      opts.forEach((o, n) => {
        const on = parts.includes(o.label);
        const row = qe.createDiv({ cls: `tsk-q-opt is-static${on ? " is-on" : ""}` });
        row.createSpan({ cls: "tsk-q-num", text: String(n + 1) });
        row.createSpan({ cls: "tsk-q-mark", text: q.multiSelect ? (on ? "☑" : "☐") : (on ? "●" : "○") });
        const t = row.createDiv();
        t.createDiv({ cls: "tsk-q-label", text: o.label });
        if (o.description) t.createDiv({ cls: "tsk-q-desc", text: o.description });
      });
      for (const x of own) {
        const row = qe.createDiv({ cls: "tsk-q-opt is-static is-on" });
        row.createSpan({ cls: "tsk-q-num", text: "✎" });
        row.createSpan({ cls: "tsk-q-mark", text: "●" });
        row.createDiv({ cls: "tsk-q-label", text: x });
      }
      if (a == null) qe.createDiv({ cls: "tsk-q-hint", text: "No answer" });
    }
  }

  toolDetail(it, box) {
    box.empty();
    const i = it.input || {};
    if (it.name === "Agent" || it.name === "Task") this.agentStrip?.openButton(it.id, box);
    const section = (label, text, cls = "") => {
      if (text == null || text === "") return null;
      box.createDiv({ cls: "tsk-tool-detail-label", text: label });
      return box.createEl("pre", { cls: `tsk-tool-detail-pre ${cls}`, text: String(text) });
    };
    const diff = (file, edits) => {
      if (file) section("File", file);
      box.createDiv({ cls: "tsk-tool-detail-label", text: "Change" });
      const pre = box.createEl("pre", { cls: "tsk-tool-detail-pre" });
      edits.forEach((ed, n) => {
        if (n) pre.createSpan({ cls: "tsk-diff-gap", text: "⋯" });
        for (const l of String(ed.old_string ?? "").split("\n")) pre.createSpan({ cls: "tsk-diff-del", text: `- ${l}` });
        for (const l of String(ed.new_string ?? "").split("\n")) pre.createSpan({ cls: "tsk-diff-add", text: `+ ${l}` });
      });
    };
    if (it.name === "Bash") { section("Description", i.description); section("Command", i.command); }
    else if (it.name === "Edit") diff(i.file_path, [i]);
    else if (it.name === "MultiEdit") diff(i.file_path, i.edits || []);
    else if (it.name === "Write") { section("File", i.file_path); section("Content", clipLong(i.content || "")); }
    else if (it.name === "Read") section("File", [i.file_path, i.offset && `from line ${i.offset}`, i.limit && `${i.limit} lines`].filter(Boolean).join(" · "));
    else if (Object.keys(i).length) section("Input", clipLong(JSON.stringify(i, null, 2)));
    const r = this.results.get(it.id);
    if (!r) box.createDiv({ cls: "tsk-tool-detail-label", text: "Running…" });
    else section(r.error ? "Error" : "Result", r.text.trim() || "(no output)", r.error ? "is-error" : "");
  }

  // ------------------------------------------------ formatting

  // After markdown is rendered: link bare PR numbers, syntax-highlight code blocks, give each a
  // language label and a Copy button, and mark links you've already opened.
  async enhance(el) {
    el.addClass("tsk-md");
    this.linkIssues(el);
    this.linkPaths(el);
    for (const a of el.querySelectorAll("a")) {
      const href = linkOf(a);
      if (href && this.plugin.isVisited(href)) a.addClass("is-visited");
      if (href && a.hasClass("external-link")) a.setAttr("title", href);
    }
    const blocks = [...el.querySelectorAll("pre > code")];
    if (!blocks.length) return;
    let Prism = null;
    if (blocks.some((c) => /language-/.test(c.className))) { try { Prism = await loadPrism(); } catch (_) {} }
    for (const code of blocks) {
      const pre = code.parentElement;
      const lang = (code.className.match(/language-(\S+)/) || [])[1];
      if (Prism && lang && !code.querySelector(".token")) { try { Prism.highlightElement(code); } catch (_) {} }
      pre.querySelectorAll(".copy-code-button").forEach((b) => b.remove()); // ours replaces Obsidian's
      const bar = pre.createDiv({ cls: "tsk-code-bar" });
      if (lang) bar.createSpan({ cls: "tsk-code-lang", text: lang });
      const btn = bar.createEl("button", { cls: "tsk-code-copy", text: "Copy" });
      btn.onclick = (e) => {
        e.stopPropagation();
        navigator.clipboard.writeText(code.textContent);
        btn.setText("Copied");
        setTimeout(() => btn.setText("Copy"), 1200);
      };
    }
  }

  // "ABC-12" in Claude's text becomes a link to that Linear issue. Text already in a link or a code block is
  // left alone; inline code that is just "ABC-12" is linked as a whole.
  linkIssues(el) {
    const whole = new RegExp(`^${ISSUE_REF.source}$`);
    const any = new RegExp(ISSUE_REF.source);
    const mk = (n, text) => {
      const a = createEl("a", { cls: "external-link", href: ISSUE_URL(n), text });
      a.setAttr("target", "_blank");
      return a;
    };
    for (const code of el.querySelectorAll(":not(pre) > code")) {
      const m = code.textContent.trim().match(whole);
      if (m && !code.closest("a")) { const a = mk(m[1], ""); code.replaceWith(a); a.appendChild(code); }
    }
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => n.parentElement.closest("a, code, pre") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
    });
    const nodes = [];
    while (walker.nextNode()) if (any.test(walker.currentNode.nodeValue)) nodes.push(walker.currentNode);
    for (const node of nodes) {
      const s = node.nodeValue, frag = document.createDocumentFragment();
      let last = 0;
      for (const m of s.matchAll(ISSUE_REF)) {
        frag.append(s.slice(last, m.index), mk(m[1], m[0]));
        last = m.index + m[0].length;
      }
      if (!last) continue;
      frag.append(s.slice(last));
      node.replaceWith(frag);
    }
  }

  linkPaths(el) {
    const mk = (file) => {
      const a = createEl("a", { cls: "external-link tsk-path", href: require("url").pathToFileURL(file).href });
      a.setAttr("title", file);
      return a;
    };
    for (const code of el.querySelectorAll(":not(pre) > code")) {
      if (code.closest("a")) continue;
      const found = pathAtStart(code.textContent.trim());
      if (!found || found.length < code.textContent.trim().replace(/:\d+(:\d+)?$/, "").length) continue;
      const a = mk(found.file);
      code.replaceWith(a);
      a.appendChild(code);
    }
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => n.parentElement.closest("a, code, pre") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
    });
    const nodes = [];
    while (walker.nextNode()) if (PATH_START.test(walker.currentNode.nodeValue)) nodes.push(walker.currentNode);
    for (const node of nodes) {
      const s = node.nodeValue, frag = document.createDocumentFragment();
      let last = 0, at = 0;
      while (at < s.length) {
        const rest = s.slice(at);
        const next = rest.search(PATH_START);
        if (next < 0) break;
        const begin = at + next + (/^[A-Za-z]:/.test(rest.slice(next)) ? 0 : 1);
        const found = pathAtStart(s.slice(begin));
        if (!found) { at = begin + 2; continue; }
        const a = mk(found.file);
        a.setText(s.slice(begin, begin + found.length));
        frag.append(s.slice(last, begin), a);
        last = at = begin + found.length;
      }
      if (!last) continue;
      frag.append(s.slice(last));
      node.replaceWith(frag);
    }
  }

  // Links: web links open in your browser, note links in Obsidian; either way they turn "visited".
  onLinkClick(e) {
    const a = e.target.closest?.("a");
    if (!a || !this.feed.contains(a)) return;
    const href = linkOf(a);
    if (!href) return;
    e.preventDefault();
    e.stopPropagation();
    this.plugin.markVisited(href);
    for (const x of this.feed.querySelectorAll("a")) if (linkOf(x) === href) x.addClass("is-visited");
    if (a.hasClass("internal-link")) this.app.workspace.openLinkText(href, this.plugin.sourcePathFor(this.sid), e.metaKey || e.ctrlKey);
    else if (a.hasClass("tag")) this.app.internalPlugins?.getPluginById?.("global-search")?.instance?.openGlobalSearch?.(`tag:${href}`);
    else if (/^(https?|mailto|obsidian|slack):/i.test(href)) require("electron").shell.openExternal(href);
    else if (/^file:/i.test(href)) require("electron").shell.openPath(require("url").fileURLToPath(href));
  }

  // ------------------------------------------------ the main conversation box

  buildFooter(f) {
    this.promptEl = f.createDiv({ cls: "tsk-reader-prompt" });
    this.promptEl.toggle(false);
    // A menu the Reader can't show as buttons (/model, /config…): Claude's own terminal, shown here
    // until the menu closes.
    this.miniEl = f.createDiv({ cls: "tsk-mini-term" });
    this.miniEl.toggle(false);
    const mh = this.miniEl.createDiv({ cls: "tsk-mini-head" });
    mh.createSpan({ text: "Claude's terminal: answer here (closes when you're done)" });
    const mx = mh.createSpan({ cls: "tsk-mini-close clickable-icon", text: "✕", attr: { "aria-label": "Close (the menu stays open in the terminal)" } });
    mx.onclick = () => { this.miniDismissed = true; this.closeMini(); };
    this.miniBody = this.miniEl.createDiv({ cls: "tsk-mini-body" });
    this.infoEl = f.createDiv({ cls: "tsk-reader-info" });
    this.statusEl = f.createDiv({ cls: "tsk-reader-status" });
    this.imagesEl = f.createDiv({ cls: "tsk-compose-images" });
    this.images = [];
    const row = f.createDiv({ cls: "tsk-reader-compose" });
    const clearContext = row.createEl("button", { cls: "tsk-clear-btn", text: "/clear",
      attr: { "aria-label": "Clear Claude's context (sends /clear)", "data-tooltip-position": "top" } });
    clearContext.onclick = () => {
      if (!this.plugin.sendToTerminal(this.sid, "/clear")) return;
      this.startClear();
      this.input.focus();
    };
    const box = row.createDiv({ cls: "tsk-compose-box" });
    this.input = box.createEl("textarea", { attr: { rows: 1, "aria-label": "Message Claude" } });
    const imageFiles = (list) => [...(list || [])].filter((file) => file.type.startsWith("image/"));
    this.input.addEventListener("paste", (e) => {
      const files = imageFiles(e.clipboardData?.files);
      if (!files.length || e.clipboardData.types.includes("text/plain")) return;
      e.preventDefault();
      this.addImages(files);
    });
    f.addEventListener("dragover", (e) => {
      if (!e.dataTransfer?.types.includes("Files")) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
    });
    f.addEventListener("drop", (e) => {
      const files = imageFiles(e.dataTransfer?.files);
      if (!files.length) return;
      e.preventDefault();
      e.stopPropagation();
      this.addImages(files);
    });
    // While the field is empty: Claude's icon at its start (greyed out) and the placeholder after
    // it, as overlays. Both go away as soon as you type.
    box.createDiv({ cls: "tsk-compose-icon" }).appendChild(claudeIcon());
    box.createDiv({ cls: "tsk-compose-hint", text: "Message Claude · Enter to send | Shift+Enter for newline | Ctrl+V to add images" });
    this.syncHint = () => box.toggleClass("is-empty", !this.input.value);
    this.syncHint();
    this.input.addEventListener("input", this.syncHint);
    // The send button is Claude's icon, in colour.
    const send = row.createDiv({ cls: "tsk-send", attr: { "aria-label": "Send" } });
    send.appendChild(claudeIcon());
    const go = () => {
      const text = this.input.value.trim();
      const images = this.images.map((img) => img.file);
      if (!text && !images.length) return;
      if (!this.plugin.sendToTerminal(this.sid, text, images)) return;
      this.clearImages();
      if (/^\/rewind\b/.test(text)) this.rewindWatch = { at: Date.now(), menu: false, back: 0 }; // see checkRewind
      if (CLEAR_COMMAND.test(text)) this.startClear();
      if (text.startsWith("/")) this.slashAt = Date.now(); // a menu it opens is shown as the terminal
      this.input.value = "";
      this.autosize(this.input);
      this.syncHint();
      this.scroller.scrollTop = this.scroller.scrollHeight;
    };
    send.onclick = go;
    // "/" at the start: a list of slash commands, like Claude's own. ↑↓ to pick, Tab or click to
    // put it in the box (to add arguments), Enter to send it, Esc to close.
    const menu = row.createDiv({ cls: "tsk-slash" });
    menu.toggle(false);
    let matches = [], pick = 0;
    const close = () => { matches = []; menu.toggle(false); };
    const fill = (c) => { this.input.value = `/${c.name} `; close(); this.autosize(this.input); this.input.focus(); };
    const show = () => {
      const m = /^\/(\S*)$/.exec(this.input.value);
      if (!m) return close();
      const q = m[1].toLowerCase();
      const all = slashCommands(this.projectDirs());
      matches = [...all.filter((c) => c.name.toLowerCase().startsWith(q)),
        ...all.filter((c) => !c.name.toLowerCase().startsWith(q) && c.name.toLowerCase().includes(q))].slice(0, 12);
      if (!matches.length) return close();
      pick = Math.min(pick, matches.length - 1);
      menu.empty();
      matches.forEach((c, i) => {
        const r = menu.createDiv({ cls: "tsk-slash-item" + (i === pick ? " is-selected" : "") });
        r.createSpan({ cls: "tsk-slash-name", text: `/${c.name}` });
        if (c.source) r.createSpan({ cls: "tsk-slash-source", text: c.source });
        r.createSpan({ cls: "tsk-slash-desc", text: c.desc });
        r.onmousedown = (e) => { e.preventDefault(); fill(c); };
      });
      menu.toggle(true);
      menu.querySelector(".is-selected")?.scrollIntoView({ block: "nearest" });
    };
    this.input.addEventListener("input", () => { pick = 0; show(); });
    this.input.addEventListener("blur", close);
    this.input.addEventListener("keydown", (e) => {
      if (matches.length && !e.isComposing) {
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          pick = (pick + (e.key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length;
          return show();
        }
        if (e.key === "Tab") { e.preventDefault(); return fill(matches[pick]); }
        if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); return close(); }
        if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); this.input.value = `/${matches[pick].name}`; close(); return go(); }
      }
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); go(); }
    });
    this.input.addEventListener("input", () => this.autosize(this.input));
  }

  // The checkout this Claude runs in, whose .claude/commands and .claude/skills it loads.
  projectDirs() {
    const t = this.plugin.task(this.plugin.ownerOf(this.sid));
    return t ? [this.plugin.workDir(t)] : [];
  }

  autosize(t) { t.style.height = "auto"; t.style.height = `${Math.min(t.scrollHeight, 200)}px`; }

  async addImages(files) {
    for (const file of files) {
      try { this.images.push({ file: await savePaste(file), url: URL.createObjectURL(file) }); }
      catch (e) { console.warn("tsk: pasted image", e); }
    }
    this.renderImages();
    this.input.focus();
  }

  renderImages() {
    this.imagesEl.empty();
    this.images.forEach((img, i) => {
      const chip = this.imagesEl.createDiv({ cls: "tsk-compose-image" });
      chip.createEl("img", { attr: { src: img.url } });
      const remove = chip.createDiv({ cls: "tsk-compose-image-remove", text: "✕", attr: { "aria-label": "Remove image" } });
      remove.onclick = () => {
        URL.revokeObjectURL(img.url);
        fs.unlink(img.file, () => {});
        this.images.splice(i, 1);
        this.renderImages();
        this.input.focus();
      };
    });
  }

  clearImages() {
    for (const img of this.images) URL.revokeObjectURL(img.url);
    this.images = [];
    this.renderImages();
  }

  updateFooter() {
    const s = this.plugin.sessions.get(this.sid);
    const live = s && !s.exited && s.proc;
    // Each state has its own Claude icon; "Claude" in the text is shown as that icon.
    let [text, icon] = s?.exited ? ["Claude has exited. Send a message to start it again.", "bonkclaude.gif"]
      : ["Starting Claude in the background…", "claude-salut.png"];
    if (live) [text, icon] = this.promptShown
      ? (this.promptIsPermission ? ["● Claude wants your permission (above).", "claude-code-devil-horns.png"]
        : ["● Claude is asking you (above).", "claude-magic.gif"])
      : s.busy ? ["Claude is working…", "claude-jam.gif"] : [s.waiting ? "● Your turn." : "Your turn.", "claude-code-cute.png"];
    if (this.statusText !== text) {
      this.statusText = text;
      this.statusEl.empty();
      if (!text.includes("Claude")) this.statusEl.appendChild(claudeIcon(icon));
      text.split("Claude").forEach((part, i) => {
        if (i > 0) this.statusEl.appendChild(claudeIcon(icon));
        if (part) this.statusEl.appendText(part);
      });
    }
    this.syncHint?.(); // the box may have been filled or emptied by code (a /rewind, a slash command)
    this.statusEl.toggleClass("is-waiting", !!(live && (s.waiting || this.promptShown)));
    this.input.disabled = false; // a message to a stopped Claude starts it
  }

  // ------------------------------------------------ Claude's questions, answered by clicking

  // A question Claude shows in its terminal, shown above the message box so you can answer it here:
  // - a multiple-choice question (its AskUserQuestion tool): a card (questionCard), built from the
  //   transcript when the question is in it (all questions at once), otherwise from Claude's screen,
  //   one question at a time, then its review screen (reviewCard);
  // - anything else with choices (a permission, folder trust): the choices read off the screen, as
  //   buttons. A button moves Claude's ❯ to that choice with the arrow keys and presses Enter.
  // A menu the buttons can't handle, or any menu right after you sent a / command from the Reader,
  // gets Claude's terminal itself (openMini), while this Reader is on screen and the terminal's own
  // tab isn't (then answer it there).
  updatePrompt() {
    if (!this.promptEl || this.closed || this.answering) return; // keys still going in; the "Sent" note stays until they're done
    const s = this.plugin.sessions.get(this.sid);
    const live = s && !s.exited && !s.disposed;
    let menu = false, box = !live;
    try { if (live) { menu = menuOnScreen(s.term); box = promptBoxOnScreen(s.term); } } catch (_) {}
    // Claude's own message box is back and no menu footer is showing: whatever menu there was is over.
    // Both, since a menu can have a rule with its "❯" option right under it, which looks like the box.
    if (box && !menu) this.miniDismissed = false; // closed with ✕: the next menu opens here again
    if (this.miniOpen) {
      if (!this.contentEl.isShown()) { this.closeMini(); return; } // you went to another tab: back it goes
      // Close once that holds two checks in a row, as Claude may redraw between screens. Not just
      // "footer gone": a menu taller than the panel has its footer cut off.
      if (!box || menu) this.miniGone = 0; else if (++this.miniGone >= 2) this.closeMini();
      return;
    }
    let ask = live ? this.pendingQuestion() : null, review = null, q = null, key = "";
    // ... and only while it's on Claude's screen (a Claude restarted mid-question doesn't ask again).
    if (ask) { try { if (!questionOnScreen(ask, s.term)) ask = null; } catch (_) { ask = null; } }
    if (ask) key = `ask:${ask.id}`;
    else if (live) {
      let sq = null;
      try { sq = screenQuestion(s.term); } catch (e) { console.warn("tsk: question", e); }
      if (sq?.review) { review = sq; key = `review:${JSON.stringify(sq.review)}`; }
      else if (sq) {
        ask = { id: "screen", fromScreen: true, input: { questions: [{ question: sq.question, options: sq.options, multiSelect: sq.multiSelect }] } };
        key = `screen:${JSON.stringify(ask.input)}`;
      }
    }
    if (!key && live) {
      try { q = promptOf(s.term); } catch (e) { console.warn("tsk: prompt", e); }
      const slash = this.slashAt && Date.now() - this.slashAt < 60000;
      if (menu && !this.miniDismissed && this.contentEl.isShown() && !s.el.isShown() && (!q || slash)) { this.openMini(); return; }
      if (q) key = `prompt:${JSON.stringify(q)}`;
    }
    if (key === this.promptKey) return;
    this.promptKey = key;
    this.promptShown = !!key;
    this.promptIsPermission = key.startsWith("prompt:");
    const el = this.promptEl;
    el.onkeydown = null;
    el.removeClass("is-question");
    el.empty();
    el.toggle(!!key);
    if (ask) this.questionCard(ask);
    else if (review) this.reviewCard(review);
    else if (q) {
      if (q.context.length) el.createEl("pre", { cls: "tsk-prompt-context", text: q.context.join("\n") });
      const buttons = el.createDiv({ cls: "tsk-prompt-options" });
      q.options.forEach((o, i) => {
        const b = buttons.createEl("button", { text: o.label, cls: i === q.selected ? "mod-cta" : "" });
        b.onclick = () => this.answerPrompt(q, i);
      });
      if (q.canCancel) {
        const esc = buttons.createEl("button", { text: "Cancel (Esc)", cls: "tsk-prompt-cancel" });
        esc.onclick = () => this.plugin.sessions.get(this.sid)?.input("\x1b");
      }
      this.scroller.scrollTop = this.scroller.scrollHeight;
    }
    this.updateFooter();
  }

  // The newest AskUserQuestion call that has no result yet: Claude is waiting for your answer.
  pendingQuestion() {
    for (let i = (this.items?.length || 0) - 1; i >= 0; i--) {
      const it = this.items[i];
      if (it.role !== "tool") continue;
      if (it.name !== "AskUserQuestion") return null; // only the latest tool call can be waiting
      return !this.finishedTools?.has(it.id) && Array.isArray(it.input?.questions) && it.input.questions.length ? it : null;
    }
    return null;
  }

  // The card: each question with its options (number, label, description), ticks for multi-select,
  // and a field for your own answer. Clicking or a digit selects an option in the current question
  // (ticks it, for multi-select); nothing goes to Claude until Enter or the Send button.
  questionCard(ask) {
    const qs = ask.input.questions;
    const el = this.promptEl;
    el.empty();
    el.toggle(true);
    el.addClass("is-question");
    el.setAttr("tabindex", "0");
    const picks = qs.map(() => new Set()); // chosen option indexes per question
    const others = qs.map(() => "");        // your own answer per question
    const boxes = [], rowsOf = [], otherOf = [];
    let cur = 0, submit;
    const ready = () => qs.every((_, n) => picks[n].size || others[n].trim());
    const send = () => { if (ready()) this.answerQuestion(ask, picks, others); };
    const setCur = (n) => { cur = n; boxes.forEach((b, j) => b.toggleClass("is-current", j === n && qs.length > 1)); };
    const paint = (n) => rowsOf[n].forEach((r, j) => {
      const on = picks[n].has(j);
      r.toggleClass("is-on", on);
      r.querySelector(".tsk-q-mark").setText(qs[n].multiSelect ? (on ? "☑" : "☐") : (on ? "●" : "○"));
    });
    const choose = (n, i) => {
      const q = qs[n];
      if (q.multiSelect) { picks[n].has(i) ? picks[n].delete(i) : picks[n].add(i); }
      else { picks[n].clear(); picks[n].add(i); others[n] = ""; otherOf[n].value = ""; }
      paint(n);
      submit.disabled = !ready();
      // One answer given: the next unanswered question becomes current.
      if (!q.multiSelect) { const nxt = qs.findIndex((_, j) => j > n && !picks[j].size && !others[j].trim()); if (nxt >= 0) setCur(nxt); }
    };
    qs.forEach((q, n) => {
      const box = el.createDiv({ cls: "tsk-q" });
      boxes.push(box);
      box.addEventListener("mousedown", () => setCur(n));
      const head = box.createDiv({ cls: "tsk-q-head" });
      if (q.header) head.createSpan({ cls: "tsk-q-chip", text: q.header });
      head.createSpan({ cls: "tsk-q-text", text: q.question });
      if (q.multiSelect) head.createSpan({ cls: "tsk-q-hint", text: "pick any" });
      const rows = [];
      (q.options || []).forEach((o, i) => {
        const row = box.createDiv({ cls: "tsk-q-opt" });
        row.createSpan({ cls: "tsk-q-num", text: String(i + 1) });
        row.createSpan({ cls: "tsk-q-mark", text: q.multiSelect ? "☐" : "○" });
        const txt = row.createDiv({ cls: "tsk-q-opt-text" });
        txt.createDiv({ cls: "tsk-q-label", text: o.label });
        if (o.description) txt.createDiv({ cls: "tsk-q-desc", text: o.description });
        rows.push(row);
        row.onclick = () => { choose(n, i); el.focus({ preventScroll: true }); }; // selects only; Enter sends
      });
      rowsOf.push(rows);
      const other = box.createEl("input", { cls: "tsk-q-other", attr: { type: "text", placeholder: q.multiSelect ? "Add your own answer…" : "Or type your own answer…" } });
      otherOf.push(other);
      other.addEventListener("input", () => {
        others[n] = other.value;
        if (!q.multiSelect && other.value.trim()) { picks[n].clear(); paint(n); }
        submit.disabled = !ready();
      });
      other.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); e.stopPropagation(); send(); }
        else if (e.key === "Escape") { e.preventDefault(); other.blur(); el.focus(); }
      });
    });
    // Digits and Enter while the card has focus (not while typing in a field). One handler, replaced
    // with each new card.
    el.onkeydown = (e) => {
      if (e.target instanceof HTMLInputElement || e.metaKey || e.ctrlKey || e.altKey) return;
      const d = /^[1-9]$/.test(e.key) ? Number(e.key) - 1 : -1;
      if (d >= 0 && d < (qs[cur].options || []).length) { e.preventDefault(); choose(cur, d); }
      else if (e.key === "Enter") { e.preventDefault(); send(); }
      else if (e.key === "Tab" && qs.length > 1) { e.preventDefault(); setCur((cur + (e.shiftKey ? qs.length - 1 : 1)) % qs.length); }
    };
    const bar = el.createDiv({ cls: "tsk-prompt-options tsk-q-bar" });
    submit = bar.createEl("button", { text: `${qs.length > 1 ? "Send answers" : "Send answer"} (Enter)`, cls: "mod-cta" });
    submit.disabled = true;
    submit.onclick = send;
    const esc = bar.createEl("button", { text: "Cancel (Esc)", cls: "tsk-prompt-cancel" });
    esc.onclick = () => this.plugin.sessions.get(this.sid)?.input("\x1b");
    bar.createSpan({ cls: "tsk-q-keys", text: qs.length > 1 ? "1–9 pick · Tab next question · Enter send" : "1–9 pick · Enter send" });
    setCur(0);
    this.scroller.scrollTop = this.scroller.scrollHeight;
    // Take the keys unless you're typing a message.
    if (document.activeElement !== this.input || !this.input.value) el.focus({ preventScroll: true });
  }

  // Answer in the terminal with the keys you'd press there (see questionKeys for the screen layout).
  answerQuestion(ask, picks, others) {
    const s = this.plugin.sessions.get(this.sid);
    if (!s?.proc || s.exited || this.answering) return;
    const qs = ask.input.questions;
    // Check the terminal really shows this question, untouched, before pressing anything.
    let ok = false;
    try {
      if (!ask.fromScreen) ok = questionOnScreen(ask, s.term);
      else {
        const now = screenQuestion(s.term);
        ok = !!now && !now.review && now.question === qs[0].question && now.cursor === 0 && !now.ticked
          && JSON.stringify(now.options) === JSON.stringify(qs[0].options);
      }
    } catch (_) { ok = false; }
    if (!ok) {
      new (require("obsidian").Notice)("tsk: the question isn't on Claude's screen as shown here; answer it in the terminal.");
      this.promptKey = null;
      this.updatePrompt();
      return;
    }
    this.answering = ask.id;
    // The review screen after the last question gets its own card (reviewCard).
    const keys = questionKeys(qs, picks, others);
    // The card closes right away and says what was sent; the transcript catches up a moment later.
    const el = this.promptEl;
    const sent = qs.map((q, n) => [...[...picks[n]].sort((a, b) => a - b).map((i) => q.options[i]?.label), others[n].trim()].filter(Boolean).join(", "));
    el.empty();
    el.removeClass("is-question");
    el.onkeydown = null;
    el.createDiv({ cls: "tsk-q-sent", text: `Sent: ${sent.join(" · ")}` });
    let k = 0;
    const next = () => {
      if (k >= keys.length) { setTimeout(() => { this.answering = null; this.promptKey = null; this.updatePrompt(); }, 700); return; }
      const [text, wait] = keys[k++];
      s.input(text);
      setTimeout(next, wait);
    };
    next();
  }

  // The review screen after the last question: your answers as Claude has them, Submit or Cancel.
  reviewCard(r) {
    const el = this.promptEl;
    el.addClass("is-question");
    el.setAttr("tabindex", "0");
    el.createDiv({ cls: "tsk-q-head" }).createSpan({ cls: "tsk-q-text", text: "Review your answers" });
    el.createDiv({ cls: "tsk-q-review", text: r.review.join("\n") });
    const submit = () => {
      const s = this.plugin.sessions.get(this.sid);
      let now = null;
      try { now = s && !s.exited ? screenQuestion(s.term) : null; } catch (_) {}
      if (!now?.review || !now.cursor) { new (require("obsidian").Notice)("tsk: answer it in the terminal."); return; }
      s.input("\r");
    };
    el.onkeydown = (e) => { if (e.key === "Enter" && !e.metaKey && !e.ctrlKey && !e.altKey) { e.preventDefault(); submit(); } };
    const bar = el.createDiv({ cls: "tsk-prompt-options tsk-q-bar" });
    bar.createEl("button", { text: "Submit answers (Enter)", cls: "mod-cta" }).onclick = submit;
    bar.createEl("button", { text: "Cancel (Esc)", cls: "tsk-prompt-cancel" }).onclick = () => this.plugin.sessions.get(this.sid)?.input("\x1b");
    this.scroller.scrollTop = this.scroller.scrollHeight;
    if (document.activeElement !== this.input || !this.input.value) el.focus({ preventScroll: true });
  }

  // A permission or folder-trust button: move Claude's ❯ to that choice and press Enter.
  answerPrompt(q, i) {
    const s = this.plugin.sessions.get(this.sid);
    if (!s?.proc || s.exited) return;
    // Re-read the screen: the ❯ may have moved since the buttons were drawn.
    const now = promptOf(s.term);
    if (!now || now.options.length !== q.options.length) return;
    const steps = i - now.selected;
    const key = steps > 0 ? "\x1b[B" : "\x1b[A";
    let n = 0;
    const step = () => {
      if (n < Math.abs(steps)) { s.input(key); n++; setTimeout(step, 40); }
      else setTimeout(() => s.input("\r"), 60);
    };
    step();
  }

  // ------------------------------------------------ Claude's menus, in its own terminal

  // Show Claude's terminal in the message area (moved here from its tab) and give it the keyboard.
  // closeMini puts it back.
  openMini() {
    const s = this.plugin.sessions.get(this.sid);
    if (!s || this.miniOpen) return;
    this.miniOpen = true;
    this.miniGone = 0;
    this.miniPrev = s.el.parentElement;
    this.promptEl.toggle(false);
    this.promptShown = true;
    this.promptKey = "mini";
    this.miniEl.toggle(true);
    s.attach(this.miniBody);
    setTimeout(() => s.focus(), 80);
    this.scroller.scrollTop = this.scroller.scrollHeight;
    this.updateFooter();
  }

  closeMini() {
    if (!this.miniOpen) return;
    this.miniOpen = false;
    this.slashAt = 0;
    const s = this.plugin.sessions.get(this.sid);
    this.miniEl?.toggle(false);
    if (s && s.el.parentElement === this.miniBody) {
      if (this.miniPrev?.isConnected) s.attach(this.miniPrev); // back into its terminal tab
      else s.detach();
    }
    this.miniPrev = null;
    this.promptKey = null;
    this.promptShown = false;
    if (!this.closed) { this.updateFooter(); if (this.contentEl.isShown()) this.input?.focus(); }
  }

  // Claude's status line, as at the bottom of its terminal: model, folder, branch, context used,
  // session time and cost (from ~/.claude/statusline.sh, which saves it per session in
  // ~/.local/share/tsk/status/<session>.json), and the permission mode (read off the terminal).
  updateInfo() {
    if (!this.infoEl) return;
    let st = null;
    if (this.sessionId) {
      try { st = JSON.parse(fs.readFileSync(path.join(STATUS_DIR, `${this.sessionId}.json`), "utf8")); } catch (_) { st = null; }
    }
    const s = this.plugin.sessions.get(this.sid);
    let mode = "";
    try { mode = s && !s.exited && !s.disposed ? modeText(s.term) : ""; } catch (_) { mode = ""; }
    const key = JSON.stringify([st?.model, st?.workspace?.current_dir, st?.tsk_git, st?.context_window?.used_percentage,
      Math.floor((st?.cost?.total_duration_ms || 0) / 60000), st?.cost?.total_cost_usd, mode,
      this.plugin.task(this.plugin.ownerOf(this.sid))?.icon]);
    if (key === this.infoKey) return;
    this.infoKey = key;
    const el = this.infoEl;
    el.empty();
    el.toggle(!!(st || mode));
    // All on one line: [model] $cost | 🐄 KEY | 🌿 branch +n~n | ▬▬▭ n% | ⏱️ 1h 05m | mode
    const l1 = el.createDiv({ cls: "tsk-info-line" });
    if (st) {
      l1.createSpan({ cls: "tsk-info-model", text: `[${st.model?.display_name || st.model?.id || "?"}]` });
      const cost = st.cost?.total_cost_usd;
      if (typeof cost === "number") l1.createSpan({ cls: "tsk-info-cost", text: ` $${cost.toFixed(2)}` });
      // The task this Claude belongs to: its icon and key, linked to its Linear issue.
      const t = this.plugin.task(this.plugin.ownerOf(this.sid));
      l1.appendText(" | ");
      if (!t) l1.appendText("🎀 Other");
      else {
        l1.appendText(`${t.icon} `);
        const label = t.meta.key || t.name.replace(/^\S+\s+/, "");
        const issue = t.meta.linear || t.meta.jira;
        if (issue) l1.createEl("a", { text: label, href: issue, cls: "tsk-info-task" });
        else l1.createSpan({ text: label });
        if (t.meta.key && t.meta.title) l1.appendText(` ${t.meta.title}`);
      }
      const g = st.tsk_git || {};
      if (g.branch) {
        l1.appendText(" | 🌿 ");
        // Hover: the repo (e.g. owner/repo) and the checkout folder the branch is in.
        const repo = String(g.remote || "").replace(/^https?:\/\/[^/]+\//, "");
        const dir = String(st.workspace?.current_dir || st.cwd || "").replace(require("os").homedir(), "~");
        const tip = [repo && `Repo: ${repo}`, dir && `Checkout: ${dir}`].filter(Boolean).join("\n");
        if (g.remote) l1.createEl("a", { text: g.branch, href: `${g.remote}/tree/${g.branch}`, cls: "tsk-info-branch", attr: { "aria-label": tip } });
        else l1.createSpan({ text: g.branch, attr: { "aria-label": tip } });
        if (g.staged > 0) l1.createSpan({ cls: "tsk-info-staged", text: ` +${g.staged}`, attr: { "aria-label": `${g.staged} file${g.staged === 1 ? "" : "s"} staged for commit` } });
        if (g.modified > 0) l1.createSpan({ cls: "tsk-info-modified", text: `${g.staged > 0 ? "" : " "}~${g.modified}`, attr: { "aria-label": `${g.modified} file${g.modified === 1 ? "" : "s"} changed, not committed yet` } });
      }
      const pct = Math.floor(st.context_window?.used_percentage || 0);
      l1.appendText(" | ");
      const bar = l1.createSpan({ cls: "tsk-info-meter", attr: { "aria-label": `${pct}% of the context window used` } });
      bar.createSpan({ cls: `tsk-info-meter-fill ${pct >= 90 ? "is-red" : pct >= 70 ? "is-yellow" : "is-green"}` }).style.width = `${Math.min(100, pct)}%`;
      l1.appendText(` ${pct}%`);
      const mins = Math.floor((st.cost?.total_duration_ms || 0) / 60000);
      l1.appendText(` | ⏱️ ${mins >= 60 ? `${Math.floor(mins / 60)}h ${String(mins % 60).padStart(2, "0")}m` : `${mins}m`}`);
    }
    if (mode) {
      if (st) l1.appendText(" | ");
      l1.createSpan({ cls: "tsk-info-mode", text: mode });
    }
  }

  // ------------------------------------------------ threads

  onContextMenu(e) {
    const msg = e.target.closest?.(".tsk-msg");
    if (!msg || msg.hasClass("tsk-msg-tool") || e.target.closest(".tsk-thread")) return;
    const sel = window.getSelection();
    let quote = sel && !sel.isCollapsed && msg.contains(sel.focusNode) ? sel.toString().trim() : "";
    const selected = !!quote;
    if (!quote) {
      const el = e.target.closest(ANCHORS) || msg.querySelector(".tsk-msg-text") || msg.querySelector(".tsk-msg-body"); // your text, not the name label above it
      quote = (el?.tagName === "PRE" ? el.querySelector("code") : el)?.textContent.trim() || ""; // not the Copy bar
    }
    if (!quote) return;
    e.preventDefault();
    const m = new Menu();
    m.addItem((i) => i.setTitle(selected ? "Ask Claude about this" : "Ask Claude about this paragraph")
      .setIcon("message-circle-question").onClick(() => this.newThread(msg.dataset.key, quote)));
    if (selected) m.addItem((i) => i.setTitle("Copy").setIcon("copy").onClick(() => navigator.clipboard.writeText(quote)));
    const fileLink = linkOf(e.target.closest?.("a") || createEl("a"));
    if (/^file:/i.test(fileLink)) {
      const filePath = require("url").fileURLToPath(fileLink);
      m.addItem((i) => i.setTitle("Open in file explorer").setIcon("folder-open").onClick(() => require("electron").shell.showItemInFolder(filePath)));
      m.addItem((i) => i.setTitle("Copy file path").setIcon("copy").onClick(() => navigator.clipboard.writeText(filePath)));
    }
    m.showAtMouseEvent(e);
  }

  newThread(key, quote) {
    const th = { id: rid(), key, quote, msgs: [], fork: null, open: true, created: new Date().toISOString() };
    this.threads.push(th);
    this.saveThreads();
    this.placeThreads();
    this.threadEls.get(th.id)?.querySelector("textarea")?.focus();
  }

  saveThreads(list = this.threads, file = this.threadsPath) {
    if (!file) return;
    const clean = list.map(({ id, key, quote, msgs, fork, open, created }) => ({ id, key, quote, msgs, fork, open, created }));
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(clean, null, 2));
    } catch (e) { console.warn("tsk: could not save threads", e); }
  }

  // Save one thread into its file as the file is now, so a Reader that has since reloaded or
  // changed the other threads isn't overwritten. A thread deleted meanwhile stays deleted.
  saveThread(th, file) {
    let list = [];
    try { list = JSON.parse(fs.readFileSync(file, "utf8")); } catch (_) {}
    const i = list.findIndex((t) => t.id === th.id);
    if (i < 0) return;
    list[i] = th;
    this.saveThreads(list, file);
  }

  // Put each thread under the line it's about, once that message is on screen.
  placeThreads() {
    for (const th of this.threads) {
      if (this.threadEls.get(th.id)?.isConnected) continue;
      const r = this.rendered.get(th.key);
      if (!r) continue;
      const anchor = findAnchor(r.body, th.quote);
      const box = this.threadBox(th);
      if (anchor === r.body) r.body.appendChild(box);
      else if (anchor.tagName === "LI") anchor.appendChild(box);
      else anchor.after(box);
      anchor.addClass("tsk-anchored");
      this.threadEls.set(th.id, box);
    }
  }

  refreshThread(th) {
    const old = this.threadEls.get(th.id);
    if (!old?.isConnected) return;
    const box = this.threadBox(th);
    old.replaceWith(box);
    this.threadEls.set(th.id, box);
  }

  threadBox(th) {
    const box = createDiv({ cls: "tsk-thread" });
    box.toggleClass("is-open", !!th.open);
    const head = box.createDiv({ cls: "tsk-thread-head" });
    setIcon(head.createSpan({ cls: "tsk-thread-chev" }), th.open ? "chevron-down" : "chevron-right");
    head.createSpan({ cls: "tsk-thread-title", text: `💬 ${clip(norm(th.quote), 70)}` });
    const n = th.msgs.filter((m) => m.role === "assistant").length;
    if (n) head.createSpan({ cls: "tsk-thread-count", text: String(n) });
    if (th.running) head.createSpan({ cls: "tsk-thread-count is-running", text: "●" });
    const del = head.createSpan({ cls: "tsk-thread-del clickable-icon", attr: { "aria-label": "Delete thread" } });
    setIcon(del, "x");
    del.onclick = (e) => {
      e.stopPropagation();
      if (!window.confirm("Delete this thread?")) return;
      this.threads = this.threads.filter((t) => t !== th);
      this.saveThreads();
      box.remove();
      this.threadEls.delete(th.id);
    };
    head.onclick = () => { th.open = !th.open; this.saveThreads(); this.refreshThread(th); };
    if (!th.open) return box;

    const body = box.createDiv({ cls: "tsk-thread-body" });
    body.createDiv({ cls: "tsk-thread-quote", text: clip(th.quote, 600) });
    for (const m of th.msgs) {
      const el = body.createDiv({ cls: `tsk-thread-msg is-${m.role}` });
      if (m.role === "user") el.setText(m.text);
      else {
        el.addClass("markdown-rendered");
        MarkdownRenderer.render(this.app, m.text, el, this.plugin.sourcePathFor(this.sid), this).then(() => this.enhance(el));
      }
    }
    if (th.running) {
      th.streamEl = body.createDiv({ cls: "tsk-thread-msg is-assistant is-streaming", text: th.stream || "" });
      th.statusEl = body.createDiv({ cls: "tsk-thread-status", text: th.status || "thinking…" });
    } else if (th.msgs.at(-1)?.role === "user") {
      // Asked, but its Claude was stopped before answering (e.g. Obsidian was reloaded or quit).
      body.createDiv({ cls: "tsk-thread-status", text: "No answer: this question was interrupted. Ask it again below." });
    }
    const ta = body.createEl("textarea", { cls: "tsk-thread-input",
      attr: { rows: 1, placeholder: th.msgs.length ? "Follow up…" : "Ask about this… (Enter to send)" } });
    ta.disabled = !!th.running;
    ta.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        const q = ta.value.trim();
        if (q) this.ask(th, q);
      }
      if (e.key === "Escape") { th.open = false; this.saveThreads(); this.refreshThread(th); }
    });
    ta.addEventListener("input", () => this.autosize(ta));
    return box;
  }

  // Ask a thread's question in its fork of the session (first question: fork it now).
  ask(th, q) {
    if (!this.sessionId) return;
    const file = this.threadsPath; // keep saving here even if /clear or another Claude switches the Reader
    const first = !th.fork;
    th.msgs.push({ role: "user", text: q });
    Object.assign(th, { running: true, stream: "", status: "thinking…" });
    RUNS.set(th.id, th);
    this.saveThread(th, file);
    this.refreshThread(th);
    const quoted = th.quote.split("\n").map((l) => `> ${l}`).join("\n");
    const prompt = first ? `I selected this passage from the conversation above:\n\n${quoted}\n\nMy question about what it says: ${q}` : q;
    const args = ["-p", "--resume", first ? this.sessionId : th.fork, ...(first ? ["--fork-session"] : []),
      "--output-format", "stream-json", "--verbose", "--include-partial-messages",
      // Same tools, MCP connectors (Linear etc.) and skills as the terminal. -p can't show permission
      // prompts, so auto mode decides instead of silently denying everything that would ask.
      "--permission-mode", "auto",
      "--append-system-prompt", SIDE_PROMPT];
    if (this.cwd && fs.existsSync(this.cwd)) args.push("--add-dir", this.cwd);
    let proc;
    try {
      // Forks run in their own folder: a fork saved in the conversation's own project would show up
      // in its `claude --resume` list, and `tsk other` (which continues the newest one) would pick it.
      fs.mkdirSync(THREAD_CWD, { recursive: true });
      proc = cp.spawn(CLAUDE_BIN, args, { cwd: THREAD_CWD, env: this.plugin.childEnv(), stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    } catch (e) { return this.finish(th, `⚠️ Could not start Claude: ${e.message}`, file); }
    proc.stdin.on("error", () => {});
    proc.stdin.end(prompt); // via stdin, so a question starting with "-" isn't read as an option
    let out = "", err = "", result = null;
    const paint = () => {
      if (th.streamEl?.isConnected) th.streamEl.setText(th.stream);
      if (th.statusEl?.isConnected) th.statusEl.setText(th.status);
    };
    proc.stdout.on("data", (b) => {
      out += b.toString("utf8");
      let i;
      while ((i = out.indexOf("\n")) >= 0) {
        const line = out.slice(0, i);
        out = out.slice(i + 1);
        let e;
        try { e = JSON.parse(line); } catch (_) { continue; }
        if (e.type === "system" && e.subtype === "init" && e.session_id) { th.fork = e.session_id; this.saveThread(th, file); }
        else if (e.type === "stream_event") {
          const ev = e.event;
          if (ev?.type === "content_block_start" && ev.content_block?.type === "text" && th.stream) th.stream += "\n\n";
          if (ev?.type === "content_block_start" && ev.content_block?.type === "tool_use") th.status = `${toolVerb(ev.content_block.name)}…`;
          if (ev?.type === "content_block_delta" && ev.delta?.type === "text_delta") { th.stream += ev.delta.text; th.status = "writing…"; }
          paint();
        } else if (e.type === "result") {
          result = e;
          if (e.session_id) th.fork = e.session_id;
        }
      }
    });
    proc.stderr.on("data", (b) => { err += b.toString("utf8"); });
    proc.on("error", (e) => { err += e.message; });
    proc.on("close", (code) => {
      let text = th.stream.trim() || (typeof result?.result === "string" ? result.result.trim() : "");
      if (result?.is_error || (!text && code)) text = `⚠️ ${text || norm(err).slice(0, 400) || `Claude exited with code ${code}`}`;
      this.finish(th, text || "(no answer)", file);
    });
  }

  finish(th, text, file) {
    th.msgs.push({ role: "assistant", text });
    Object.assign(th, { running: false, stream: "", status: "", streamEl: null, statusEl: null });
    RUNS.delete(th.id);
    this.saveThread(th, file);
    // Show the answer in whichever Readers have this thread now: maybe not this one any more (it
    // was switched to another Claude), maybe a Reader opened since.
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_READER)) {
      const v = leaf.view;
      if (!v || v.closed || !v.threads?.includes(th)) continue;
      v.refreshThread(th);
      if (v === this) v.threadEls.get(th.id)?.querySelector("textarea")?.focus();
    }
  }
};

// The rendered element a quote belongs to: the smallest paragraph, list item, heading, code block
// or table whose text contains the quote's end (threads sit under where the selection ended).
function findAnchor(body, quote) {
  const q = norm(quote);
  const cands = [...body.querySelectorAll(ANCHORS)];
  for (const probe of [q.slice(-60), q.slice(-25), q.slice(0, 25)]) {
    if (!probe) continue;
    const hits = cands.filter((el) => norm(el.textContent).includes(probe));
    if (hits.length) return hits.reduce((a, b) => (norm(b.textContent).length < norm(a.textContent).length ? b : a));
  }
  return body;
}

function readRange(file, from, to) {
  const buf = Buffer.alloc(to - from);
  const fd = fs.openSync(file, "r");
  try {
    let got = 0;
    while (got < buf.length) {
      const n = fs.readSync(fd, buf, got, buf.length - got, from + got);
      if (!n) break;
      got += n;
    }
    return buf.subarray(0, got);
  } finally {
    fs.closeSync(fd);
  }
}

function parseEntry(line) {
  const text = line.toString("utf8");
  if (!ENTRY_TYPES.test(text)) return null;
  try { return JSON.parse(text); } catch (_) { return null; }
}

function entriesBetween(file, from, to) {
  const buf = readRange(file, from, to);
  const entries = [];
  let at = 0;
  for (let nl = buf.indexOf(10); nl >= 0; nl = buf.indexOf(10, at)) {
    const e = parseEntry(buf.subarray(at, nl));
    if (e) entries.push(e);
    at = nl + 1;
  }
  return { entries, end: from + at };
}

function lastLineEnd(file, size) {
  for (let to = size; to > 0; to -= READ_CHUNK_BYTES) {
    const from = Math.max(0, to - READ_CHUNK_BYTES);
    const nl = readRange(file, from, to).lastIndexOf(10);
    if (nl >= 0) return from + nl + 1;
  }
  return 0;
}

function linesBack(file, end, visit) {
  let pieces = [];
  for (let to = end; to > 0; to -= READ_CHUNK_BYTES) {
    const from = Math.max(0, to - READ_CHUNK_BYTES);
    const chunk = readRange(file, from, to);
    let stop = chunk.length;
    while (stop > 0) {
      const nl = chunk.subarray(0, stop).lastIndexOf(10);
      if (nl < 0) break;
      const line = Buffer.concat([chunk.subarray(nl + 1, stop), ...pieces]);
      pieces = [];
      stop = nl;
      if (line.length && visit(line, from + nl + 1)) return from + nl + 1;
    }
    if (stop > 0) pieces.unshift(chunk.subarray(0, stop));
  }
  if (pieces.length) visit(Buffer.concat(pieces), 0);
  return 0;
}

const alnum = (s) => String(s || "").replace(/[^\p{L}\p{N}]+/gu, "").toLowerCase();

async function savePaste(file) {
  fs.mkdirSync(PASTES, { recursive: true });
  const now = Date.now();
  for (const name of fs.readdirSync(PASTES)) {
    const old = path.join(PASTES, name);
    try { if (now - fs.statSync(old).mtimeMs > PASTE_KEEP_MS) fs.unlinkSync(old); } catch (_) {}
  }
  const ext = IMAGE_EXT[file.type];
  const blob = ext ? file : await asPng(file);
  const stamp = new Date(now).toISOString().replace(/[:.]/g, "-");
  const out = path.join(PASTES, `${stamp}-${Math.random().toString(36).slice(2, 6)}.${ext || "png"}`);
  fs.writeFileSync(out, Buffer.from(await blob.arrayBuffer()));
  return out;
}

async function asPng(file) {
  const bitmap = await createImageBitmap(file);
  const canvas = document.createElement("canvas");
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  canvas.getContext("2d").drawImage(bitmap, 0, 0);
  return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("not an image"))), "image/png"));
}

// Claude's icons: Slack emoji in assets/ (:claude-code-cute:, :claude-jam: …), as an <img>.
const ICON_URLS = new Map();
function claudeIcon(file = "claude-code-cute.png") {
  if (!ICON_URLS.has(file)) {
    let url = "";
    try { url = `data:image/${file.endsWith(".gif") ? "gif" : "png"};base64,` + fs.readFileSync(path.join(__dirname, "assets", file)).toString("base64"); }
    catch (_) { url = ""; }
    ICON_URLS.set(file, url);
  }
  const url = ICON_URLS.get(file);
  if (!url) return document.createTextNode("Claude");
  // Wrapped in a span whose CSS tooltip shows the emoji's Slack name (e.g. :claude-jam:) right
  // away on hover; the browser's own title tooltip takes about a second.
  const wrap = document.createElement("span");
  wrap.className = "tsk-claude-icon-wrap";
  wrap.dataset.tip = `:${file.replace(/\.(png|gif)$/, "")}:`;
  if (file === "claude-code-cute.png") wrap.classList.add("no-tip"); // no name tooltip on the cute one
  const img = document.createElement("img");
  img.src = url;
  img.className = "tsk-claude-icon";
  img.alt = "Claude";
  wrap.appendChild(img);
  return wrap;
}

function modeText(term) {
  const lines = screenLines(term);
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(/(⏵⏵|⏸)\s*[^(·]*/);
    if (m) return m[0].trim();
  }
  return "";
}

// The screen's last `term.rows` lines, as text.
function screenLines(term) {
  const b = term.buffer.active;
  const out = [];
  for (let i = Math.max(0, b.length - term.rows); i < b.length; i++) out.push(b.getLine(i)?.translateToString(true) ?? "");
  return out;
}

// Whether Claude's message box is on screen: a full-width rule with the "❯" input line right under it
// (as in liveText). Menus replace the box, so it's back once a menu has closed.
function promptBoxOnScreen(term) {
  const lines = screenLines(term);
  return lines.some((l, i) => /^─{20,}(.*─)?\s*$/.test(l) && lines.slice(i + 1, i + 3).some((x) => x.startsWith("❯")));
}

// Whether a menu is open at the bottom of Claude's screen: its footer ("Enter to continue · Esc to
// cancel", "Enter to select · …", "Esc to exit"…) on one of the last non-empty lines.
function menuOnScreen(term) {
  const lines = screenLines(term);
  let end = lines.length;
  while (end > 0 && !lines[end - 1].trim()) end--;
  return /Esc to (cancel|exit|go back|close)|Enter to (continue|select|confirm)/i.test(lines.slice(Math.max(0, end - 3), end).join(" "));
}

// A question Claude is showing (permission, folder trust, a multiple-choice question), e.g.
//   ──────────────            <- top of the dialog
//    Bash command
//    touch x.txt
//    Do you want to proceed?
//    ❯ 1. Yes
//      2. Yes, and always allow …
//    Esc to cancel · Tab to amend
// Returns { context: [lines above the choices], options: [{ label }], selected, canCancel } or null.
function promptOf(term) {
  const lines = screenLines(term);
  let end = lines.length; // the dialog may not reach the bottom (e.g. folder trust on a cleared screen)
  while (end > 0 && !lines[end - 1].trim()) end--;
  let foot = -1;
  for (let i = end - 1; i >= 0 && i >= end - 8; i--) {
    if (/Esc to (cancel|exit)|Enter to (confirm|select)/i.test(lines[i])) { foot = i; break; }
  }
  if (foot < 0) return null;
  const numbered = /^\s*(❯\s*)?\d+\.\s+\S/;
  const plain = /^ [❯ ] \S/;               // " ❯ No, exit" / "   Yes, I trust this folder"
  const cont = /^\s{5,}\S/;                // a choice wrapped onto the next line
  const options = [];
  let selected = -1, i = foot - 1, pending = [];
  while (i >= 0 && !lines[i].trim()) i--;
  for (; i >= 0; i--) {
    const l = lines[i];
    if (numbered.test(l) || plain.test(l)) {
      const label = [l.replace(/^\s*(❯\s*)?(\d+\.\s+)?/, "").trim(), ...pending].join(" ").replace(/\s+/g, " ");
      options.unshift({ label });
      if (l.includes("❯")) selected = options.length; // counted from the end for now
      pending = [];
    } else if (cont.test(l) && options.length + pending.length < 40) {
      pending.unshift(l.trim());
    } else break;
  }
  if (options.length < 2 || selected < 0) return null;
  selected = options.length - selected;
  // Context: from the dialog's top rule down to the choices, without the dashed separators.
  let top = i;
  while (top >= 0 && !/^─{20,}(.*─)?\s*$/.test(lines[top])) top--;
  const context = lines.slice(top + 1, i + 1).filter((l) => l.trim() && !/^[╌─\s]+$/.test(l)).map((l) => l.replace(/^ /, ""));
  return { context: context.slice(-12), options, selected, canCancel: /Esc to (cancel|exit)/i.test(lines[foot]) };
}

// The AskUserQuestion dialog read off Claude's screen, for when the transcript doesn't have the
// question yet: Claude Code 2.1.3xx only writes the tool call to the transcript once it's answered.
// The screen shows one question at a time (Claude Code 2.1.319, AskUserQuestion with 2 questions):
//   ←  ☐ Fruit  ☐ Colours  ✔ Submit  →     <- tabs; a lone question has " ☐ Fruit" instead
//   Which fruit do you like best?           <- a long one gets "│ " in front of each line
//   ❯ 1. Apple                              <- multi-select: "❯ 1. [ ] Apple"
//        Crisp and sweet.                   <- description
//     2. Banana
//     3. Type something.                    <- your own answer; multi-select adds a "Submit" row
//   ──────────────
//     4. Chat about this
//   Enter to select · Tab/Arrow keys to navigate · Esc to cancel
// and after the last question (unless it was a lone one-answer question) a review screen:
//   Review your answers
//    ● Which fruit do you like best?
//      → Banana
//   Ready to submit your answers?
//   ❯ 1. Submit answers
//     2. Cancel                             <- no key hints under it
// Returns { question, options: [{ label, description }], multiSelect, cursor, ticked } or
// { review: [lines], cursor } or null. Null too when the question has options above the top of the
// screen (a tall dialog in a small terminal): then it's answered in the terminal.
function screenQuestion(term) {
  const lines = screenLines(term);
  let end = lines.length;
  while (end > 0 && !lines[end - 1].trim()) end--;
  const rule = (l) => /^─{20,}(.*─)?\s*$/.test(l);
  const row = /^([❯ ]) (\d+)\. (\[([ ✔])\] )?(.*)$/;
  // The review screen has no key hints under it: it ends with its "2. Cancel" row.
  if (/^[❯ ] 2\. Cancel\s*$/.test(lines[end - 1] || "") && /Submit answers/.test(lines[end - 2] || "")) {
    const rev = lines.findIndex((l) => l.trim() === "Review your answers");
    const ready = lines.findIndex((l, i) => i > rev && /^Ready to submit/.test(l.trim()));
    if (rev < 0 || ready < 0) return null;
    return { review: lines.slice(rev + 1, ready).filter((l) => l.trim()).map((l) => l.trimEnd()), cursor: lines[end - 2].startsWith("❯") };
  }
  if (!/Enter to select.*Esc to cancel/i.test(lines[end - 1] || "")) return null;
  // The own-answer row ("Type something") ends the options; the rows before it, from 1, are the options.
  const own = lines.findIndex((l) => { const m = l.match(row); return m && /^Type something\.?\s*$/.test(m[5]); });
  if (own < 0) return null;
  const options = [];
  let first = -1, cursor = -1, multi = false, ticked = false;
  for (let i = own - 1; i >= 0; i--) {
    const m = lines[i].match(row);
    if (!m) continue;
    if (lines.slice(i + 1, own).some(rule)) return null;
    if (m[3]) multi = true;
    if (m[4] === "✔") ticked = true;
    if (m[1] === "❯") cursor = Number(m[2]) - 1;
    options.unshift({ n: Number(m[2]), at: i, label: m[5].trim() });
    if (m[2] === "1") { first = i; break; }
  }
  if (first < 0 || !options.length || options.some((o, i) => o.n !== i + 1)) return null;
  options.forEach((o, i) => {
    const to = i + 1 < options.length ? options[i + 1].at : own;
    o.description = lines.slice(o.at + 1, to).map((l) => l.trim()).filter(Boolean).join(" ");
  });
  // The question: the lines above option 1, up to the tabs (or a lone question's " ☐ Header") or the
  // dialog's top rule. A long question has a "│ " bar in front of each line.
  let top = first - 1;
  while (top >= 0 && !rule(lines[top]) && !/^←.*→\s*$/.test(lines[top]) && !/^\s*[☐☒] \S/.test(lines[top])) top--;
  const question = lines.slice(top + 1, first).map((l) => l.replace(/^\s*│/, "").trim()).filter(Boolean).join(" ");
  if (!question) return null;
  return { question, options: options.map(({ label, description }) => ({ label, description })), multiSelect: multi, cursor, ticked };
}

// Whether Claude's terminal shows this AskUserQuestion right now: the question dialog's footer
// ("Enter to select · … · Esc to cancel") at the bottom, and one of its questions above it. A question
// with long options is taller than the terminal, so its text may have scrolled up: look back a bit.
// The start of the text is compared with spaces removed, since the terminal wraps long questions.
function questionOnScreen(ask, term) {
  const b = term.buffer.active;
  const lines = [];
  for (let i = Math.max(0, b.length - term.rows - 150); i < b.length; i++) lines.push(b.getLine(i)?.translateToString(true) ?? "");
  let end = lines.length;
  while (end > 0 && !lines[end - 1].trim()) end--;
  if (!/Enter to select|Esc to cancel/i.test(lines.slice(Math.max(0, end - 3), end).join(" "))) return false;
  const text = lines.slice(0, end).join("").replace(/\s+/g, "");
  return (ask.input?.questions || []).some((q) => q?.question && text.includes(q.question.replace(/\s+/g, "").slice(0, 30)));
}

// The keys that answer an AskUserQuestion in Claude's terminal: [text, ms to wait after] pairs.
// The dialog, as in Claude Code 2.1: per question the ❯ starts on option 1, rows are the options,
// then "Type something", then (multi-select only) "Submit". Enter on a one-answer option moves to
// the next question; multi-select ticks with Enter and leaves through "Submit". After the last
// question a review screen asks "Submit answers" (already selected), except for a lone one-answer
// question. Checked against Claude Code 2.1.319, which also has a "Chat about this" row under the
// own-answer row; these keys never reach it. The review screen gets its own card (reviewCard), so
// its Enter is only pressed here with `review: true`.
function questionKeys(qs, picks, others, review = false) {
  const DOWN = "\x1b[B", ENTER = "\r";
  const keys = [];
  const down = (k) => { for (let j = 0; j < k; j++) keys.push([DOWN, 50]); };
  qs.forEach((q, n) => {
    const count = (q.options || []).length, own = (others[n] || "").trim();
    if (!q.multiSelect) {
      if (own) { down(count); keys.push([own, 150]); }
      else down([...picks[n]][0]);
      keys.push([ENTER, 400]);
      return;
    }
    let pos = 0;
    for (const i of [...picks[n]].sort((a, b) => a - b)) { down(i - pos); pos = i; keys.push([ENTER, 120]); }
    if (own) { down(count - pos); pos = count; keys.push([own, 150]); }
    down(count + 1 - pos);
    keys.push([ENTER, 400]);
  });
  if (review && !(qs.length === 1 && !qs[0].multiSelect)) keys.push([ENTER, 0]); // "Submit answers" on the review screen
  return keys;
}

// The text reply Claude is writing, from its terminal screen, or "" if it isn't writing one.
// Claude Code's screen, bottom up: the input box (a ──── line, then "❯ …"), status lines above it
// (spinner "✻ Thinking…", effort hint, tips), then the reply in progress, which starts at a
// line beginning with "⏺". Your own prompts start with "❯". Tool calls look like "⏺ Name(…)"
// with "⎿" result lines; those are already in the Reader as tool lines, so they're skipped.
function liveText(term) {
  const b = term.buffer.active;
  const end = b.length, start = Math.max(0, end - term.rows - 600);
  const lines = [];
  for (let i = start; i < end; i++) lines.push(b.getLine(i)?.translateToString(true) ?? "");
  let box = -1;
  for (let i = lines.length - 1; i >= 0 && box < 0; i--) {
    if (/^─{20,}(.*─)?\s*$/.test(lines[i]) && lines.slice(i + 1, i + 3).some((l) => l.startsWith("❯"))) box = i;
  }
  if (box < 0) return "";
  let top = -1;
  for (let i = box - 1; i >= 0 && top < 0; i--) {
    if (lines[i].startsWith("❯")) return ""; // your prompt, with no reply under it yet
    if (WELCOME_BANNER.test(lines[i])) return "";
    if (/^[⏺●]/.test(lines[i])) top = i;
  }
  if (top < 0) return "";
  const body = lines.slice(top, box);
  const status = (l) => !l.trim() || /^\s*⎿/.test(l) || /^\s{12,}\S/.test(l) || /^[^\p{L}\p{N}\s]\s+\S.*(…|· done\b)/u.test(l);
  while (body.length > 1 && status(body[body.length - 1])) body.pop();
  body[0] = body[0].replace(/^[⏺●]\s?/, "  ");
  if (/^\s*[\w.-]+\(/.test(body[0]) || body.some((l) => /^\s*⎿/.test(l))) return ""; // a tool call
  // Claude hard-wraps its text to the terminal width; join wrapped lines back into paragraphs.
  const out = [];
  let prevLen = 0;
  for (const raw of body) {
    const line = raw.replace(/^ {2}/, "");
    const wrapped = out.length && prevLen >= term.cols - 20 && line.trim() && !/^\s*([-*•]|\d+[.)])\s/.test(line);
    if (wrapped) out[out.length - 1] += " " + line.trim();
    else out.push(line.trimEnd());
    prevLen = raw.trimEnd().length;
  }
  return out.join("\n").trim();
}

// The answers in an AskUserQuestion result's text ("question"="answer", …), for transcripts without
// Claude Code's own answers map.
function answersFromText(text) {
  const out = {};
  for (const m of String(text || "").matchAll(/"((?:[^"\\]|\\.)*)"="((?:[^"\\]|\\.)*)"/g)) out[m[1]] = m[2];
  return out;
}

function timeLabel(at) {
  const date = new Date(at);
  if (!at || isNaN(date)) return "";
  const time = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const now = new Date();
  if (date.toDateString() === now.toDateString()) return time;
  const year = date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" };
  return `${date.toLocaleDateString([], { day: "numeric", month: "short", ...year })}, ${time}`;
}

// Long tool input or output is cut, so one big file read doesn't swamp the Reader (or memory).
function clipLong(text, max = 20000) {
  return text.length > max ? `${text.slice(0, max)}\n… (${text.length - max} more characters)` : text;
}

// What's typed in Claude's message box: the lines from "❯" (right under a full-width rule) down to
// the next rule, as in liveText.
function inputBoxText(term) {
  const lines = screenLines(term);
  const rule = (l) => /^─{20,}(.*─)?\s*$/.test(l);
  for (let i = lines.length - 2; i >= 0; i--) {
    if (!rule(lines[i]) || !lines[i + 1].startsWith("❯")) continue;
    const out = [];
    for (let j = i + 1; j < lines.length && !rule(lines[j]); j++) out.push(j === i + 1 ? lines[j].replace(/^❯\s?/, "") : lines[j].replace(/^ {2}/, ""));
    return out.join("\n").trim();
  }
  return "";
}

const PATH_START = /(^|[\s("'`\[])[A-Za-z]:[\\/]/;
const pathAtStart = (text) => {
  if (!/^[A-Za-z]:[\\/]/.test(text)) return null;
  const fs = require("fs");
  let candidate = (text.split(/[\n<>"|?*]/)[0] || "").slice(0, 400);
  for (let tries = 0; tries < 60 && candidate.length > 3; tries++) {
    const file = candidate.replace(/[\s.,;:!)\]'`]+$/, "");
    if (file.length > 3) { try { if (fs.existsSync(file)) return { file, length: file.length }; } catch (_) {} }
    const cut = Math.max(candidate.lastIndexOf(" "), candidate.lastIndexOf(":"), candidate.lastIndexOf(")"), candidate.lastIndexOf(","));
    if (cut <= 2) break;
    candidate = candidate.slice(0, cut);
  }
  return null;
};
const linkOf = (a) => a.getAttr("data-href") || a.getAttr("href") || "";

// Colour group of a tool, for its chip.
function toolKind(name) {
  if (/^(Bash|BashOutput|KillShell|PowerShell)$/.test(name)) return "run";
  if (/^(Read|Grep|Glob|LS|LSP|NotebookRead)$/.test(name)) return "read";
  if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(name)) return "edit";
  if (/^Web/.test(name)) return "web";
  if (/^(Task|Agent)$/.test(name)) return "agent";
  if (/^mcp__/.test(name)) return "mcp";
  return "other";
}

// "mcp__claude_ai_Slack__slack_send_message" -> "Slack · slack_send_message"
function toolName(name) {
  if (!name.startsWith("mcp__")) return name;
  const [, server, ...rest] = name.split("__");
  return `${server.replace(/^claude_ai_/, "").replace(/_/g, " ")} · ${rest.join("__")}`;
}

function toolLine(b) {
  const i = b.input || {};
  const what = i.description || i.file_path || i.path || i.pattern || i.command || i.url || i.query || i.prompt || "";
  return `${b.name}${what ? `  ${clip(norm(what), 120)}` : ""}`;
}

function toolVerb(name) {
  return { Read: "reading", Grep: "searching", Glob: "looking for files" }[name] || `using ${name}`;
}

module.exports.liveText = liveText; // for tests
module.exports.inputBoxText = inputBoxText;
module.exports.promptBoxOnScreen = promptBoxOnScreen;
module.exports.questionOnScreen = questionOnScreen;
module.exports.screenQuestion = screenQuestion;
module.exports.promptOf = promptOf;
module.exports.questionKeys = questionKeys;
