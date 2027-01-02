const fs = require("fs");
const path = require("path");

const STALLED_AFTER_MS = 20 * 60000;
const ACTION_LENGTH = 90;
const HANDBACK_TOOLS = new Set(["SubagentHandback"]);
const READ_LIMIT_BYTES = 16 * 1024 * 1024;
const HEAD_BYTES = 256 * 1024;
const TAIL_BYTES = 512 * 1024;
const COUNT_CHUNK_BYTES = 4 * 1024 * 1024;
const COUNT_ABANDONED_MS = 5000;
const ENTRY_TYPES = /"type":"(user|assistant)"/;
const ASSISTANT_MARK = Buffer.from('"type":"assistant"');
const PROMPT_MARK = Buffer.from('"role":"user","content":"');

const oneLine = (text, max) => {
  const flat = String(text || "").replace(/\s+/g, " ").trim();
  return flat.length > max ? flat.slice(0, max - 1) + "…" : flat;
};

function duration(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

function actionOf(block) {
  if (block?.type === "text" && block.text?.trim()) return oneLine(block.text, ACTION_LENGTH);
  if (block?.type !== "tool_use" || HANDBACK_TOOLS.has(block.name)) return "";
  const input = block.input || {};
  const detail = input.description || input.command || input.file_path || input.pattern || input.path || input.url || input.query || input.prompt || "";
  return oneLine(detail ? `${block.name}: ${detail}` : block.name, ACTION_LENGTH);
}

function subagentDir(transcriptFile, sessionId) {
  return transcriptFile && sessionId ? path.join(path.dirname(transcriptFile), sessionId, "subagents") : null;
}

function isForwarded(entry) {
  const attachment = entry?.type === "attachment" ? entry.attachment : null;
  return !!attachment?.forwardedIntent;
}

function withHandbackAsText(entry) {
  const content = entry?.message?.content;
  if (entry?.type !== "assistant" || !Array.isArray(content) || !content.some((block) => block?.type === "tool_use" && HANDBACK_TOOLS.has(block.name))) return entry;
  const blocks = content.map((block) => (block?.type === "tool_use" && HANDBACK_TOOLS.has(block.name)
    ? { type: "text", text: `**Report to the main Claude**\n\n${block.input?.message || ""}` } : block));
  return { ...entry, message: { ...entry.message, content: blocks } };
}

function readAppended(state, file) {
  let size;
  try { size = fs.statSync(file).size; } catch (_) { return null; }
  if (size < state.offset) return { restart: true };
  if (size === state.offset) return { lines: [] };
  const fd = fs.openSync(file, "r");
  const until = Math.min(size, state.offset + READ_LIMIT_BYTES);
  const buf = Buffer.alloc(until - state.offset);
  try { fs.readSync(fd, buf, 0, buf.length, state.offset); } finally { fs.closeSync(fd); }
  state.offset = until;
  const all = Buffer.concat([state.rest, buf]);
  const end = all.lastIndexOf(10);
  if (end < 0) { state.rest = all; return { lines: [] }; }
  state.rest = all.subarray(end + 1);
  return { lines: all.subarray(0, end).toString("utf8").split("\n") };
}

function readSlice(file, from, to) {
  const buf = Buffer.alloc(Math.max(0, to - from));
  const fd = fs.openSync(file, "r");
  try { return buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, from)); } finally { fs.closeSync(fd); }
}

function parseLine(line) {
  const text = line.toString("utf8");
  if (!ENTRY_TYPES.test(text)) return null;
  try { return JSON.parse(text); } catch (_) { return null; }
}

function startTime(file, size) {
  for (let bytes = HEAD_BYTES; ; bytes *= 4) {
    const head = readSlice(file, 0, Math.min(size, bytes, READ_LIMIT_BYTES));
    let at = 0;
    for (let newline = head.indexOf(10); newline >= 0; newline = head.indexOf(10, at)) {
      const entry = parseLine(head.subarray(at, newline));
      const time = entry?.type === "user" || entry?.type === "assistant" ? Date.parse(entry.timestamp || "") : 0;
      if (time) return time;
      at = newline + 1;
    }
    if (bytes >= size || bytes >= READ_LIMIT_BYTES) return 0;
  }
}

function showsAction(buf, from) {
  let stop = buf.lastIndexOf(10);
  while (stop > from) {
    const newline = buf.lastIndexOf(10, stop - 1);
    const line = buf.subarray(newline + 1, stop);
    if (newline < from) return false;
    if (line.indexOf(ASSISTANT_MARK) >= 0) {
      const entry = parseLine(line);
      if (entry?.type === "assistant" && Array.isArray(entry.message?.content) && entry.message.content.some(actionOf)) return true;
    }
    stop = newline;
  }
  return false;
}

function tailStart(file, size) {
  for (let bytes = TAIL_BYTES; bytes < size; bytes *= 4) {
    const last = bytes >= READ_LIMIT_BYTES;
    const from = size - Math.min(bytes, READ_LIMIT_BYTES);
    const buf = readSlice(file, from, size);
    const newline = buf.indexOf(10);
    if (newline >= 0 && (last || showsAction(buf, newline))) return from + newline + 1;
    if (last) return from;
  }
  return 0;
}

const isHandback = (block) => block?.type === "tool_use" && HANDBACK_TOOLS.has(block.name);
const isToolCall = (block) => block?.type === "tool_use" && !HANDBACK_TOOLS.has(block.name);
const isPrompt = (entry) => entry.type === "user" && typeof entry.message?.content === "string" && !entry.isMeta;

function tally(count, line) {
  if (line.indexOf(ASSISTANT_MARK) < 0 && line.indexOf(PROMPT_MARK) < 0) return;
  const entry = parseLine(line);
  if (!entry) return;
  if (isPrompt(entry)) count.handedBack = false;
  const content = entry.type === "assistant" ? entry.message?.content : null;
  if (!Array.isArray(content)) return;
  count.tools += content.filter(isToolCall).length;
  if (content.some(isHandback)) count.handedBack = true;
}

const toolCounts = new Map();
let countQueue = Promise.resolve();

async function countToolCalls(file, until, wanted) {
  let count = toolCounts.get(file);
  if (!count || count.offset > until) count = { offset: 0, tools: 0, handedBack: false };
  if (count.offset === until) return { ...count };
  const handle = await fs.promises.open(file, "r");
  try {
    let position = count.offset;
    let pieces = [];
    while (position < until) {
      if (!wanted()) return null;
      const buf = Buffer.alloc(Math.min(COUNT_CHUNK_BYTES, until - position));
      const { bytesRead } = await handle.read(buf, 0, buf.length, position);
      if (!bytesRead) return null;
      const chunk = buf.subarray(0, bytesRead);
      let at = 0;
      for (let newline = chunk.indexOf(10); newline >= 0; newline = chunk.indexOf(10, at)) {
        const line = chunk.subarray(at, newline);
        tally(count, pieces.length ? Buffer.concat([...pieces, line]) : line);
        pieces = [];
        at = newline + 1;
        count.offset = position + at;
      }
      if (at < chunk.length) pieces.push(chunk.subarray(at));
      position += bytesRead;
      toolCounts.set(file, count);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    return count.offset === until ? { ...count } : null;
  } finally {
    await handle.close();
  }
}

function queueToolCount(file, until, wanted) {
  const job = countQueue.then(() => (wanted() ? countToolCalls(file, until, wanted) : null)).catch(() => null);
  countQueue = job;
  return job;
}

class AgentTracker {
  constructor(dir, id) {
    this.dir = dir;
    this.id = id;
    this.metaStamp = -1;
    this.meta = {};
    this.changedAt = 0;
    this.clear();
  }

  clear() {
    this.offset = 0;
    this.rest = Buffer.alloc(0);
    this.positioned = false;
    this.tailFrom = 0;
    this.recentTools = 0;
    this.earlierTools = null;
    this.counting = false;
    this.started = 0;
    this.lastAt = 0;
    this.action = "";
    this.handedBack = null;
  }

  get file() { return path.join(this.dir, `agent-${this.id}.jsonl`); }

  get tools() { return this.earlierTools === null ? null : this.earlierTools + this.recentTools; }

  skipToTail() {
    const size = fs.statSync(this.file).size;
    this.started = startTime(this.file, size);
    this.tailFrom = tailStart(this.file, size);
    this.offset = this.tailFrom;
    this.positioned = true;
    if (!this.tailFrom) this.earlierTools = 0;
  }

  async countEarlierTools() {
    if (this.earlierTools !== null || this.counting) return;
    this.counting = true;
    const from = this.tailFrom;
    const earlier = await queueToolCount(this.file, from, () => this.tailFrom === from && Date.now() - this.refreshedAt < COUNT_ABANDONED_MS);
    this.counting = false;
    if (!earlier || !this.positioned || this.tailFrom !== from) return;
    this.earlierTools = earlier.tools;
    if (this.handedBack === null) this.handedBack = earlier.handedBack;
  }

  refresh(deep = true) {
    this.refreshedAt = Date.now();
    try {
      const stamp = fs.statSync(path.join(this.dir, `agent-${this.id}.meta.json`)).mtimeMs;
      if (stamp !== this.metaStamp) {
        this.meta = JSON.parse(fs.readFileSync(path.join(this.dir, `agent-${this.id}.meta.json`), "utf8")) || {};
        this.metaStamp = stamp;
      }
    } catch (_) {}
    try { this.changedAt = fs.statSync(this.file).mtimeMs; } catch (_) { return; }
    if (!deep && this.finished && !this.offset) return;
    if (!this.positioned) {
      try { this.skipToTail(); } catch (_) { return; }
    }
    const read = readAppended(this, this.file);
    if (!read) return;
    if (read.restart) { this.clear(); this.refresh(deep); return; }
    this.countEarlierTools();
    for (const line of read.lines) {
      if (!ENTRY_TYPES.test(line)) continue;
      let entry;
      try { entry = JSON.parse(line); } catch (_) { continue; }
      if (entry.type !== "user" && entry.type !== "assistant") continue;
      const at = Date.parse(entry.timestamp || "") || 0;
      if (at) {
        if (!this.started) this.started = at;
        this.lastAt = Math.max(this.lastAt, at);
      }
      const blocks = Array.isArray(entry.message?.content) ? entry.message.content : [];
      if (entry.type === "user") {
        if (isPrompt(entry)) this.handedBack = false;
        continue;
      }
      for (const block of blocks) {
        if (isHandback(block)) this.handedBack = true;
        else if (isToolCall(block)) this.recentTools++;
        const action = actionOf(block);
        if (action) this.action = action;
      }
    }
  }

  get name() { return this.meta.description || this.meta.name || `Agent ${this.id.slice(0, 7)}`; }
  get finished() { return !!this.meta.finished || this.handedBack; }
  get stalled() { return !this.finished && !!this.changedAt && Date.now() - this.changedAt > STALLED_AFTER_MS; }
  get running() { return !this.finished && !this.stalled; }

  elapsed() {
    if (!this.started) return "";
    return duration((this.running ? Date.now() : this.lastAt || this.started) - this.started);
  }

  facts() {
    const facts = [];
    if (this.offset && this.tools !== null) facts.push(`${this.tools} ${this.tools === 1 ? "tool" : "tools"}`);
    const time = this.elapsed();
    if (time) facts.push(time);
    if (this.stalled) facts.push("stopped");
    return facts.join(" · ");
  }
}

module.exports = (ReaderView, { setIcon, VIEW_AGENT }) => {
  const ItemViewProto = Object.getPrototypeOf(ReaderView.prototype);

  function agentLeafOf(workspace, sid) {
    return workspace.getLeavesOfType(VIEW_AGENT).find((leaf) => leaf.getViewState().state?.sid === sid) || null;
  }

  async function openAgent(view, tracker) {
    const workspace = view.app.workspace;
    let leaf = agentLeafOf(workspace, view.sid);
    if (!leaf) {
      workspace.setActiveLeaf(view.leaf, { focus: false });
      leaf = workspace.getLeaf("tab");
    }
    await leaf.setViewState({ type: VIEW_AGENT, active: true, state: { sid: view.sid, agent: tracker.id, dir: tracker.dir } });
    workspace.revealLeaf(leaf);
    workspace.setActiveLeaf(leaf, { focus: true });
  }

  class AgentStrip {
    constructor(view, el) {
      this.view = view;
      this.el = el;
      this.dir = null;
      this.current = null;
      this.trackers = new Map();
      this.chips = new Map();
      this.showDone = false;
      this.layoutKey = "";
      el.toggle(false);
    }

    follow(transcriptFile, sessionId) {
      this.update(subagentDir(transcriptFile, sessionId), null);
    }

    update(dir, current) {
      if (dir !== this.dir) {
        this.dir = dir;
        this.trackers = new Map();
        this.layoutKey = "";
      }
      this.current = current;
      let ids = [];
      if (dir) {
        try { ids = fs.readdirSync(dir).filter((name) => name.startsWith("agent-") && name.endsWith(".jsonl")).map((name) => name.slice(6, -6)); } catch (_) {}
      }
      for (const id of ids) {
        if (!this.trackers.has(id)) this.trackers.set(id, new AgentTracker(dir, id));
        this.trackers.get(id).refresh(this.showDone || id === current);
      }
      this.render([...this.trackers.values()]);
    }

    render(trackers) {
      const running = trackers.filter((tracker) => tracker.running && tracker.started).sort((a, b) => a.started - b.started);
      const done = trackers.filter((tracker) => !tracker.running).sort((a, b) => (b.lastAt || b.changedAt) - (a.lastAt || a.changedAt));
      const shown = [...running, ...(this.showDone ? done : done.filter((tracker) => tracker.id === this.current))];
      const layoutKey = JSON.stringify([shown.map((tracker) => [tracker.id, tracker.running, tracker.stalled]), running.length, done.length, this.showDone, this.current]);
      if (layoutKey !== this.layoutKey) {
        this.layoutKey = layoutKey;
        this.build(shown, running.length, done.length);
      }
      for (const tracker of shown) this.fill(tracker);
    }

    build(shown, runningCount, doneCount) {
      const el = this.el;
      el.empty();
      this.chips = new Map();
      el.toggle(runningCount + doneCount > 0);
      el.toggleClass("has-running", runningCount > 0);
      if (!runningCount && !doneCount) return;
      const label = el.createDiv({ cls: "tsk-agents-label", attr: { "aria-label": "Agents this Claude started. Click one to read its conversation." } });
      setIcon(label.createSpan({ cls: "tsk-agents-icon" }), "bot");
      label.createSpan({ text: runningCount ? `${runningCount} ${runningCount === 1 ? "agent" : "agents"} working` : "Agents" });
      for (const tracker of shown) this.chips.set(tracker.id, this.chip(tracker));
      if (doneCount) {
        const toggle = el.createDiv({ cls: "tsk-agent tsk-agent-toggle", attr: { "aria-label": this.showDone ? "Hide finished agents" : "Show finished agents" } });
        toggle.setText(this.showDone ? `Hide ${doneCount} finished` : `✓ ${doneCount} finished`);
        toggle.onclick = () => {
          this.showDone = !this.showDone;
          this.update(this.dir, this.current);
        };
      }
    }

    chip(tracker) {
      const state = tracker.running ? "is-running" : tracker.stalled ? "is-stalled" : "is-done";
      const el = this.el.createDiv({ cls: `tsk-agent ${state}${tracker.id === this.current ? " is-current" : ""}`, attr: { "aria-label": tracker.id === this.current ? "Showing this agent" : "Open this agent's conversation" } });
      const head = el.createDiv({ cls: "tsk-agent-head" });
      if (tracker.running) head.createSpan({ cls: "tsk-agent-dot" });
      else setIcon(head.createSpan({ cls: "tsk-agent-done-icon" }), tracker.stalled ? "circle-pause" : "check");
      const name = head.createSpan({ cls: "tsk-agent-name" });
      const facts = head.createSpan({ cls: "tsk-agent-meta" });
      const action = tracker.running ? el.createDiv({ cls: "tsk-agent-action" }) : null;
      el.onclick = () => { if (tracker.id !== this.current) openAgent(this.view, tracker); };
      return { name, facts, action };
    }

    openButton(toolUseId, parent) {
      const tracker = [...this.trackers.values()].find((candidate) => candidate.meta.toolUseId === toolUseId);
      if (!tracker) return;
      const button = parent.createEl("button", { cls: "tsk-agent-open" });
      setIcon(button.createSpan({ cls: "tsk-agent-open-icon" }), "bot");
      button.createSpan({ text: "Open this agent's conversation" });
      button.onclick = (event) => {
        event.stopPropagation();
        openAgent(this.view, tracker);
      };
    }

    fill(tracker) {
      const chip = this.chips.get(tracker.id);
      if (!chip) return;
      const set = (el, text) => { if (el && el.textContent !== text) el.setText(text); };
      set(chip.name, tracker.name);
      set(chip.facts, tracker.facts());
      set(chip.action, tracker.action);
    }
  }

  class AgentView extends ReaderView {
    constructor(leaf, plugin) {
      super(leaf, plugin);
      this.agent = null;
      this.tracker = null;
      this.shownName = null;
    }

    getViewType() { return VIEW_AGENT; }
    getIcon() { return "bot"; }
    getDisplayText() { return this.tracker ? `🤖 ${this.tracker.name}` : "Agent"; }
    getState() { return { sid: this.sid, agent: this.agent, dir: this.tracker?.dir || null }; }

    onPaneMenu(menu, source) { ItemViewProto.onPaneMenu.call(this, menu, source); }

    async setState(state, result) {
      const sidChanges = !!state?.sid && state.sid !== this.sid;
      const agentChanges = !!state?.agent && state.agent !== this.agent;
      if (agentChanges) {
        this.agent = state.agent;
        this.tracker = state.dir ? new AgentTracker(state.dir, state.agent) : null;
        this.shownName = null;
        this.sentAt = 0;
      }
      await super.setState(state, result);
      if (agentChanges && !sidChanges && this.feed) this.reset();
      this.leaf.updateHeader?.();
    }

    findTracker() {
      if (this.tracker || !this.sid || !this.agent) return this.tracker;
      const main = this.plugin.transcriptFor(this.sid);
      const dir = subagentDir(main?.file, main?.sessionId);
      if (dir && fs.existsSync(path.join(dir, `agent-${this.agent}.jsonl`))) this.tracker = new AgentTracker(dir, this.agent);
      return this.tracker;
    }

    poll() {
      if (!this.sid || !this.agent || !this.feed || this.closed) return;
      const tracker = this.findTracker();
      tracker?.refresh();
      this.agentStrip?.update(tracker?.dir || null, this.agent);
      this.updateFooter();
      if (!tracker) { this.showEmpty("This agent's conversation isn't here any more (it may belong to an earlier conversation)."); return; }
      if (tracker.file !== this.file) {
        this.file = tracker.file;
        this.blankFeed();
        this.firstLoad = true;
      }
      if (!this.readEntries() || !this.items.length) this.showEmpty("No messages yet.");
    }

    followQueue() {}

    followChain() {}

    take(entry) {
      if (isForwarded(entry)) return;
      const own = entry?.isSidechain ? { ...entry, isSidechain: false } : entry;
      return super.take(withHandbackAsText(own));
    }

    updateLive() { this.liveEl?.toggle(false); }

    onContextMenu() {}

    renderItem(it, parent) {
      const job = super.renderItem(it, parent);
      if (it.role === "user") this.rendered.get(it.key)?.el?.querySelector(".tsk-msg-who")?.firstChild?.replaceWith("Main Claude");
      return job;
    }

    buildFooter(footer) {
      footer.addClass("tsk-agent-footer");
      this.promptEl = null;
      this.miniEl = null;
      this.infoEl = null;
      this.images = [];
      this.imagesEl = footer.createDiv({ cls: "tsk-compose-images" });
      const bar = footer.createDiv({ cls: "tsk-agent-bar" });
      const back = bar.createEl("button", { cls: "tsk-agent-back", attr: { "aria-label": "Back to the main conversation" } });
      setIcon(back.createSpan({ cls: "tsk-agent-back-icon" }), "arrow-left");
      back.createSpan({ text: "Main conversation" });
      back.onclick = () => this.backToReader();
      this.statusEl = bar.createDiv({ cls: "tsk-agent-status" });
      const row = footer.createDiv({ cls: "tsk-reader-compose" });
      const box = row.createDiv({ cls: "tsk-compose-box" });
      this.input = box.createEl("textarea", { attr: { rows: 1, "aria-label": "Message this agent" } });
      setIcon(box.createDiv({ cls: "tsk-compose-icon tsk-agent-compose-icon" }), "bot");
      box.createDiv({ cls: "tsk-compose-hint", text: "Message this agent (the main Claude passes it on) · Enter to send | Shift+Enter for newline" });
      this.syncHint = () => box.toggleClass("is-empty", !this.input.value);
      this.syncHint();
      this.input.addEventListener("input", () => {
        this.syncHint();
        this.autosize(this.input);
      });
      const send = row.createDiv({ cls: "tsk-send tsk-agent-send", attr: { "aria-label": "Send to this agent" } });
      setIcon(send, "send");
      const go = () => {
        const text = this.input.value.trim();
        if (!text || !this.agent) return;
        const name = this.tracker?.name || "agent";
        const message = `Please pass this message on to your agent "${name}" (agent id ${this.agent}) with SendMessage, word for word:\n\n${text}`;
        if (!this.plugin.sendToTerminal(this.sid, message)) return;
        this.input.value = "";
        this.autosize(this.input);
        this.syncHint();
        this.sentAt = Date.now();
        this.updateFooter();
      };
      send.onclick = go;
      this.input.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
          event.preventDefault();
          go();
        }
      });
    }

    updateFooter() {
      if (!this.statusEl) return;
      const tracker = this.tracker;
      let text = "";
      if (tracker) {
        const tools = tracker.tools === null ? "" : `${tracker.tools} tool ${tracker.tools === 1 ? "call" : "calls"}`;
        const time = tracker.elapsed();
        text = [tracker.running ? "Working" : tracker.stalled ? "Stopped" : "Finished", tools, time].filter(Boolean).join(" · ");
      }
      if (this.sentAt && Date.now() - this.sentAt < 10000) text = "Sent to the main Claude, which passes it on to this agent.";
      if (this.statusEl.textContent !== text) this.statusEl.setText(text);
      this.statusEl.toggleClass("is-running", !!tracker?.running);
      if (tracker && this.shownName !== tracker.name) {
        this.shownName = tracker.name;
        this.leaf.updateHeader?.();
      }
    }

    backToReader() {
      const workspace = this.app.workspace;
      const reader = workspace.getLeavesOfType(this.plugin.readerViewType).find((leaf) => leaf.getViewState().state?.sid === this.sid);
      if (reader) {
        workspace.revealLeaf(reader);
        workspace.setActiveLeaf(reader, { focus: true });
        return;
      }
      this.leaf.setViewState({ type: this.plugin.readerViewType, active: true, state: { sid: this.sid } });
    }
  }

  return { AgentView, AgentStrip };
};

module.exports.AgentTracker = AgentTracker;
module.exports.duration = duration;
module.exports.actionOf = actionOf;
module.exports.subagentDir = subagentDir;
module.exports.isForwarded = isForwarded;
module.exports.withHandbackAsText = withHandbackAsText;
