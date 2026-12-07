// Review agent activity viewer. Reads the records the agent writes under runs/:
//   runs/index.json            every reply, newest first (each entry is a meta.json)
//   runs/<id>/meta.json        the reply's details and its attempts
//   runs/<id>/attempt-<n>.*    one attempt's events (.jsonl), or agy's output (.txt) in records
//                              made before agy's events were kept
//   runs/<id>/prompt.txt       the prompt sent to the model
//   runs/<id>/reply.md         the comment that was posted
"use strict";

const POLL_MS = 4000;
const OUTPUT_PREVIEW_CHARS = 3000;
const STATUS_LABELS = {
  queued: "Queued",
  running: "Running",
  posted: "Posted",
  failed: "Failed",
  post_failed: "Post failed",
  interrupted: "Interrupted",
};

const ROLE_LABELS = { admin: "Admin", contributor: "Contributor (review only)" };

// Pixels from the bottom of the detail pane that still count as "at the bottom"
const BOTTOM_SLACK = 48;

// Every reply sits in the queue for a moment; shorter waits than this aren't shown
const WAIT_SHOWN_MS = 60000;

const state = { runs: [], indexText: "", selectedId: null, detailKey: "", shownId: null, renderSeq: 0, expanded: new Set(), polling: false };

// ---------------------------------------------------------------------------
// Small helpers (el, $ and modelName are in common.js)
// ---------------------------------------------------------------------------
function markdown(text) {
  const node = el("div", { class: "md" });
  node.innerHTML = DOMPurify.sanitize(marked.parse(text || "", { gfm: true }));
  for (const link of node.querySelectorAll("a")) {
    link.target = "_blank";
    link.rel = "noopener noreferrer";
  }
  return node;
}

// Only GitHub links from the record become clickable
function githubLink(url, text) {
  return typeof url === "string" && url.startsWith("https://github.com/")
    ? el("a", { href: url, target: "_blank", rel: "noopener noreferrer", text })
    : el("span", { text });
}

async function fetchText(path) {
  const response = await fetch(path, { cache: "no-store" });
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  return response.text();
}

function parseJsonLines(text) {
  const events = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      // A partial last line while the attempt is still being written
    }
  }
  return events;
}

function formatDuration(ms) {
  if (ms == null || Number.isNaN(ms) || ms < 0) return "";
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
}

function between(start, end) {
  if (!start) return null;
  return (end ? Date.parse(end) : Date.now()) - Date.parse(start);
}

function timeAgo(iso) {
  const seconds = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} h ago`;
  return `${Math.floor(seconds / 86400)} d ago`;
}

function formatTime(iso) {
  return iso ? new Date(iso).toLocaleString() : "";
}

function formatNumber(n) {
  return typeof n === "number" ? n.toLocaleString() : "";
}

// Replies waiting their turn, next in line first
function queuedRuns() {
  return state.runs.filter((run) => run.status === "queued").sort((a, b) => a.queue_seq - b.queue_seq);
}

// 1 -> "next in line", 2 -> "2nd in line"
function placeText(place) {
  if (place < 1) return "";
  if (place === 1) return "next in line";
  const suffix = place % 100 >= 11 && place % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][place % 10] || "th";
  return `${place}${suffix} in line`;
}

function statusBadge(status) {
  return el("span", { class: `badge status-${status}`, text: STATUS_LABELS[status] || status || "Unknown" });
}

// Long tool output is shown in part, with a button for the rest. The key keeps
// the box expanded and scrolled where it was when the page refreshes it
function collapsibleOutput(text, isError, key) {
  const pre = el("pre", { class: isError ? "output error" : "output", "data-scroll-key": key });
  if (text.length <= OUTPUT_PREVIEW_CHARS || state.expanded.has(key)) {
    pre.textContent = text || "(no output)";
    return pre;
  }
  pre.textContent = text.slice(0, OUTPUT_PREVIEW_CHARS);
  const more = el("button", {
    class: "link-button",
    text: `Show all ${formatNumber(text.length)} characters`,
    onclick: () => {
      if (key) state.expanded.add(key);
      pre.textContent = text;
      more.remove();
    },
  });
  return el("div", {}, pre, more);
}

// ---------------------------------------------------------------------------
// Run list
// ---------------------------------------------------------------------------
async function loadIndex() {
  let text;
  try {
    text = await fetchText("runs/index.json");
  } catch {
    text = "[]";
  }
  if (text === state.indexText) return false;
  state.indexText = text;
  try {
    state.runs = JSON.parse(text);
  } catch {
    state.runs = [];
  }
  renderList();
  return true;
}

function renderList() {
  const query = $("filter").value.trim().toLowerCase();
  const status = $("status-filter").value;
  // Queued replies go on top, last in line first, since the list runs newest first
  const queued = queuedRuns();
  const ordered = [...queued].reverse().concat(state.runs.filter((run) => run.status !== "queued"));
  const runs = ordered.filter((run) => {
    if (status && run.status !== status) return false;
    if (!query) return true;
    return [run.repo, run.author, run.comment, String(run.number)].join(" ").toLowerCase().includes(query);
  });

  const running = state.runs.filter((run) => run.status === "running").length;
  $("summary").textContent = `${state.runs.length} ${state.runs.length === 1 ? "reply" : "replies"} recorded` +
    (queued.length ? ` · ${queued.length} queued` : "");
  $("live").hidden = running === 0;
  $("empty").hidden = state.runs.length > 0;

  const list = $("runs");
  list.replaceChildren(
    ...runs.map((run) => {
      const model = run.answered_by?.model || run.requested_model || "";
      return el(
        "li",
        {},
        el(
          "a",
          { href: `#run=${encodeURIComponent(run.id)}`, class: run.id === state.selectedId ? "run selected" : "run" },
          el("div", { class: "run-top" }, el("strong", { text: `${run.repo} #${run.number}` }), statusBadge(run.status)),
          el("div", { class: "run-comment", text: run.comment || "" }),
          el(
            "div",
            { class: "run-meta muted" },
            `@${run.author}`,
            run.role === "contributor" ? " (contributor)" : "",
            run.status === "queued"
              ? ` · queued ${timeAgo(run.queued_at)} · ${placeText(queued.indexOf(run) + 1)}`
              : ` · ${timeAgo(run.started_at)}`,
            model ? ` · ${modelName(model)}` : "",
            run.finished_at ? ` · ${formatDuration(between(run.started_at, run.finished_at))}` : ""
          )
        )
      );
    })
  );
}

// ---------------------------------------------------------------------------
// Attempt timelines
// ---------------------------------------------------------------------------
function item(kind, label, body, extra = {}) {
  return el("li", { class: `event event-${kind}${extra.nested ? " nested" : ""}` },
    el("div", { class: "event-label", text: label }),
    el("div", { class: "event-body" }, body));
}

function toolResultText(block) {
  if (!block) return null;
  if (typeof block.content === "string") return block.content;
  if (Array.isArray(block.content)) {
    return block.content.map((part) => (part.type === "text" ? part.text : `[${part.type}]`)).join("\n");
  }
  return "";
}

function toolSummary(name, input, cwd) {
  const rel = (path) => (cwd && typeof path === "string" && path.startsWith(cwd + "/") ? path.slice(cwd.length + 1) : path);
  switch (name) {
    case "Bash":
      return input.command;
    case "Read":
      return rel(input.file_path) + (input.offset ? ` (from line ${input.offset})` : "");
    case "Grep":
      return `${input.pattern}${input.path ? " in " + rel(input.path) : ""}${input.glob ? " (" + input.glob + ")" : ""}`;
    case "Glob":
      return input.pattern + (input.path ? " in " + rel(input.path) : "");
    case "Edit":
    case "Write":
      return rel(input.file_path);
    case "WebFetch":
      return input.url;
    case "WebSearch":
      return input.query;
    case "Task":
    case "Agent":
      return input.description || "";
    default:
      return JSON.stringify(input);
  }
}

function resultFacts(result) {
  const usage = result.usage || {};
  const input = (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0);
  const facts = [
    result.is_error ? "Ended with an error" : "Finished",
    result.num_turns != null ? `${result.num_turns} turns` : "",
    result.duration_ms != null ? formatDuration(result.duration_ms) : "",
    input ? `${formatNumber(input)} input tokens (${formatNumber(usage.cache_read_input_tokens || 0)} from cache)` : "",
    usage.output_tokens != null ? `${formatNumber(usage.output_tokens)} output tokens` : "",
    typeof result.total_cost_usd === "number" ? `about $${result.total_cost_usd.toFixed(2)} at API prices` : "",
  ].filter(Boolean);
  return facts.join(" · ");
}

function thinkingBody(text) {
  return text && text.trim()
    ? el("div", { class: "thinking-text", text: text.trim() })
    : el("span", { class: "muted", text: "(no summary)" });
}

// Claude Code CLI: the stream-json event log
function renderCliAttempt(events, run) {
  const results = new Map();
  for (const event of events) {
    if (event.type !== "user" || !Array.isArray(event.message?.content)) continue;
    for (const block of event.message.content) {
      if (block.type === "tool_result") results.set(block.tool_use_id, block);
    }
  }

  let cwd = "";
  const items = [];
  for (const event of events) {
    const nested = Boolean(event.parent_tool_use_id);
    if (event.type === "system" && event.subtype === "init") {
      cwd = event.cwd || "";
      const where = cwd.includes("/worktree.") && run.checkout
        ? `the checkout of ${run.repo} at ${run.checkout}`
        : cwd || "?";
      items.push(item("session", "Started", `${modelName(event.model)} in ${where}`));
    } else if (event.type === "assistant" && Array.isArray(event.message?.content)) {
      for (const block of event.message.content) {
        if (block.type === "thinking") {
          items.push(item("thinking", "Thinking", thinkingBody(block.thinking), { nested }));
        } else if (block.type === "text" && block.text?.trim()) {
          items.push(item("text", "Claude", markdown(block.text), { nested }));
        } else if (block.type === "tool_use") {
          const output = results.get(block.id);
          const outputText = toolResultText(output);
          items.push(item("tool", block.name, el("div", {},
            el("code", { class: "tool-call", text: toolSummary(block.name, block.input || {}, cwd) }),
            block.input?.description ? el("div", { class: "muted small", text: block.input.description }) : null,
            outputText == null
              ? el("div", { class: "muted small", text: "Waiting for output..." })
              : el("details", { "data-key": `out-${block.id}` },
                  el("summary", { text: output.is_error ? "Error output" : `Output (${formatNumber(outputText.length)} characters)` }),
                  collapsibleOutput(outputText, output.is_error, `out-${block.id}`))
          ), { nested }));
        }
      }
    } else if (event.type === "result") {
      items.push(item(event.is_error ? "error" : "result", "Result", el("div", {},
        el("div", { text: resultFacts(event) }),
        event.is_error && event.result ? el("pre", { class: "output error", text: event.result }) : null)));
    }
  }
  return items;
}

// What an agy tool call did, from its parameters
function agyToolSummary(name, params, cwd) {
  const rel = (path) => (cwd && typeof path === "string" && path.startsWith(cwd + "/") ? path.slice(cwd.length + 1) : path);
  const path = params.AbsolutePath || params.Path || params.FilePath || params.TargetFile || params.DirectoryPath;
  switch (name) {
    case "run_command":
      return params.CommandLine || JSON.stringify(params);
    case "grep_search":
      return `${params.Query || params.Pattern || ""}${params.SearchPath ? " in " + rel(params.SearchPath) : ""}`;
    case "find_by_name":
      return `${params.Pattern || ""}${params.SearchDirectory ? " in " + rel(params.SearchDirectory) : ""}`;
    default:
      if (path) {
        const lines = params.StartLine ? ` (lines ${params.StartLine}${params.EndLine ? "-" + params.EndLine : ""})` : "";
        return rel(path) + lines;
      }
      return JSON.stringify(params);
  }
}

// Antigravity CLI: its stream-json events. Each step (a tool call, or text the model writes) comes
// as updates with the same step_index: an ACTIVE one when it starts, text deltas as it is
// written, and a DONE one at the end. Lines that aren't JSON are agy's own messages, such as an
// unknown model or a timeout.
function renderAgyAttempt(text, run) {
  const items = [];
  const steps = new Map();
  let cwd = "";
  let raw = [];
  const flushRaw = () => {
    if (raw.length) items.push(item("error", "agy", el("pre", { class: "output error", text: raw.join("\n") })));
    raw = [];
  };
  const lines = text.split("\n");
  lines.forEach((line, i) => {
    if (!line.trim()) return;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      // A partial last line while the attempt is still being written
      if (i < lines.length - 1) raw.push(line);
      return;
    }
    flushRaw();
    if (event.event === "init") {
      cwd = event.init?.cwd || "";
      const where = cwd.includes("/worktree.") && run.checkout ? `the checkout of ${run.repo} at ${run.checkout}` : cwd || "?";
      items.push(item("session", "Started", `${event.init?.model || "agy"} in ${where}`));
    } else if (event.event === "step_update") {
      const update = event.step_update || {};
      let step = steps.get(update.step_index);
      if (!step) {
        step = { type: update.step_type, text: "", thinking: "" };
        steps.set(update.step_index, step);
        // The step's place in the list; filled in once its updates are read
        items.push(step);
      }
      step.state = update.state;
      step.tool = update.tool_info || step.tool;
      step.name = update.tool_name || step.name;
      if (update.text_delta) step.text += update.text_delta;
      if (update.thinking_delta) step.thinking += update.thinking_delta;
      if (update.thinking) step.thinking += update.thinking;
    } else if (event.event === "result") {
      const result = event.result || {};
      const usage = result.usage || {};
      const facts = [
        result.status === "SUCCESS" ? "Finished" : `Ended: ${result.status || "?"}`,
        result.num_turns != null ? `${result.num_turns} turns` : "",
        result.duration_seconds ? formatDuration(result.duration_seconds * 1000) : "",
        usage.input_tokens != null ? `${formatNumber((usage.input_tokens || 0) + (usage.cache_read_tokens || 0))} input tokens (${formatNumber(usage.cache_read_tokens || 0)} from cache)` : "",
        usage.output_tokens != null ? `${formatNumber(usage.output_tokens)} output tokens` : "",
        usage.thinking_tokens ? `${formatNumber(usage.thinking_tokens)} thinking tokens` : "",
      ].filter(Boolean);
      items.push(item(result.status === "SUCCESS" ? "result" : "error", "Result", el("div", {},
        el("div", { text: facts.join(" · ") }),
        result.error ? el("pre", { class: "output error", text: result.error }) : null)));
    }
  });
  flushRaw();

  return items.flatMap((entry) => {
    if (entry instanceof Node) return [entry];
    const step = entry;
    if (step.type === "tool") {
      const params = step.tool?.parameters || {};
      const output = step.tool?.output;
      const key = `agy-${run.id}-${items.indexOf(entry)}`;
      return [item("tool", step.name || step.tool?.name || "tool", el("div", {},
        el("code", { class: "tool-call", text: agyToolSummary(step.name || step.tool?.name, params, cwd) }),
        step.state === "ACTIVE"
          ? el("div", { class: "muted small", text: "Waiting for output..." })
          : output == null
            ? null
            : el("details", { "data-key": key },
                el("summary", { text: `Output (${formatNumber(String(output).length)} characters)` }),
                collapsibleOutput(String(output), false, key))))];
    }
    if (step.type === "agent_response") {
      return [
        step.thinking.trim() ? item("thinking", "Thinking", thinkingBody(step.thinking)) : null,
        step.text.trim() ? item("text", "agy", markdown(step.text)) : null,
      ].filter(Boolean);
    }
    return [];
  });
}

// Claude API: the server-sent events of one streamed request
function renderApiAttempt(events) {
  const blocks = [];
  let start = null;
  let end = null;
  const items = [];
  for (const event of events) {
    if (event.type === "message_start") start = event.message;
    else if (event.type === "content_block_start") {
      const block = event.content_block || {};
      blocks[event.index] = { type: block.type, text: block.text || block.thinking || "" };
    } else if (event.type === "content_block_delta") {
      const block = blocks[event.index];
      if (!block) continue;
      if (event.delta.type === "text_delta") block.text += event.delta.text;
      else if (event.delta.type === "thinking_delta") block.text += event.delta.thinking;
    } else if (event.type === "message_delta") end = event;
    else if (event.type === "error") {
      items.push(item("error", "Error", `${event.error?.type}: ${event.error?.message}`));
    } else if (event.type === "http_error") {
      let message = event.body;
      try {
        message = JSON.parse(event.body).error?.message || event.body;
      } catch {
        // Not JSON; show it as it is
      }
      items.push(item("error", `HTTP ${event.status}`, message));
    }
  }
  if (start) items.unshift(item("session", "Started", modelName(start.model)));
  for (const block of blocks.filter(Boolean)) {
    if (block.type === "thinking") items.push(item("thinking", "Thinking", thinkingBody(block.text)));
    else if (block.type === "text") items.push(item("text", "Claude", markdown(block.text)));
  }
  if (end) {
    const facts = [
      `Stopped: ${end.delta?.stop_reason}`,
      start?.usage ? `${formatNumber(start.usage.input_tokens)} input tokens` : "",
      end.usage ? `${formatNumber(end.usage.output_tokens)} output tokens` : "",
    ].filter(Boolean);
    items.push(item(end.delta?.stop_reason === "end_turn" ? "result" : "error", "Result", facts.join(" · ")));
  }
  return items;
}

async function renderAttempt(run, attempt) {
  let body;
  try {
    const text = await fetchText(`runs/${encodeURIComponent(run.id)}/${encodeURIComponent(attempt.file)}`);
    if (attempt.backend === "agy" && attempt.file.endsWith(".txt")) {
      body = [item("text", "Output", collapsibleOutput(text, false, `attempt-${attempt.n}`))];
    } else if (attempt.backend === "agy") body = renderAgyAttempt(text, run);
    else {
      const events = parseJsonLines(text);
      body = attempt.backend === "claude-cli" ? renderCliAttempt(events, run) : renderApiAttempt(events);
    }
  } catch (error) {
    body = [item("error", "Missing", `The log for this attempt couldn't be loaded (${error.message}).`)];
  }
  if (attempt.status === "running") body.push(item("session", "Working", el("span", { class: "muted", text: "Still running..." })));

  const label = attempt.status === "ok" ? "answered" : attempt.status === "quota" ? "hit a usage limit" : attempt.status;
  return el("section", { class: "attempt" },
    el("h3", {},
      `Attempt ${attempt.n}: ${attempt.backend}, ${modelName(attempt.model)}`,
      el("span", { class: `badge attempt-${attempt.status}`, text: label }),
      el("span", { class: "muted small", text: ` ${attempt.effort ? `effort ${attempt.effort} · ` : ""}${formatDuration(between(attempt.started_at, attempt.finished_at))}` })),
    el("ol", { class: "timeline" }, body));
}

// ---------------------------------------------------------------------------
// Run detail
// ---------------------------------------------------------------------------
function fact(label, value) {
  return value ? [el("dt", { text: label }), el("dd", {}, value)] : [];
}

function nearBottom(node) {
  return node.scrollTop + node.clientHeight >= node.scrollHeight - BOTTOM_SLACK;
}

// Swap in freshly rendered content without moving the reader. Everything here
// runs in one go, after all fetches, so a scroll made while the page was
// fetching is kept instead of being undone. Returns whether content was added
// below what the reader can see.
function swapDetail(sections) {
  const detail = $("detail");
  const open = new Set([...detail.querySelectorAll("details[open][data-key]")].map((node) => node.dataset.key));
  const scrolled = new Map([...detail.querySelectorAll("[data-scroll-key]")].map((node) => [node.dataset.scrollKey, node.scrollTop]));
  const scroll = detail.scrollTop;
  const height = detail.scrollHeight;

  detail.replaceChildren(...sections);
  for (const node of detail.querySelectorAll("details[data-key]")) {
    if (open.has(node.dataset.key)) node.open = true;
  }
  for (const node of detail.querySelectorAll("[data-scroll-key]")) {
    const top = scrolled.get(node.dataset.scrollKey);
    if (top) node.scrollTop = top;
  }
  // Writing scrollTop stops a scroll in progress, so only write it if it moved
  if (detail.scrollTop !== scroll) detail.scrollTop = scroll;
  return detail.scrollHeight > height && !nearBottom(detail);
}

async function renderDetail(force = false) {
  const id = state.selectedId;
  if (!id) return;

  let run;
  try {
    run = JSON.parse(await fetchText(`runs/${encodeURIComponent(id)}/meta.json`));
  } catch {
    if (id === state.selectedId) {
      swapDetail([el("p", { class: "muted placeholder", text: "This reply's record is gone (records are deleted after a week)." })]);
      state.shownId = null;
    }
    return;
  }

  // Re-render only when something changed
  const attemptSizes = [];
  for (const attempt of run.attempts || []) {
    try {
      const head = await fetch(`runs/${encodeURIComponent(id)}/${encodeURIComponent(attempt.file)}`, { method: "HEAD", cache: "no-store" });
      attemptSizes.push(head.headers.get("content-length"));
    } catch {
      attemptSizes.push("?");
    }
  }
  const place = run.status === "queued" ? queuedRuns().findIndex((queued) => queued.id === run.id) + 1 : 0;
  const key = JSON.stringify([run, attemptSizes, place]);
  if (id !== state.selectedId || (!force && key === state.detailKey)) return;
  state.detailKey = key;
  // Another reply being selected, or a newer render, makes this one stale
  const seq = ++state.renderSeq;
  const stale = () => seq !== state.renderSeq || id !== state.selectedId;

  const header = el("div", { class: "detail-header" },
    el("a", { href: "#", class: "back", text: "All replies" }),
    el("h2", {}, githubLink(run.url, `${run.repo} #${run.number}`), " ", statusBadge(run.status)),
    run.reply_url ? githubLink(run.reply_url, "View the posted reply on GitHub") : null);

  const comment = el("div", { class: "comment" },
    el("div", { class: "muted small" }, githubLink(run.comment_url, `@${run.author} commented`), ` · ${formatTime(run.started_at || run.queued_at)}`),
    el("div", { class: "comment-text", text: run.comment || "" }));

  const waited = between(run.queued_at, run.started_at);
  const facts = el("dl", { class: "facts" },
    fact("Place in queue", placeText(place)),
    fact("Waited in queue", run.started_at && waited >= WAIT_SHOWN_MS ? formatDuration(waited) : ""),
    fact("Asked as", ROLE_LABELS[run.role] || ""),
    fact("Type", run.type),
    fact("Answered by", run.answered_by ? `${modelName(run.answered_by.model)} (${run.answered_by.backend})` : ""),
    fact("Requested method", run.requested_method),
    fact("Requested model", run.requested_model ? modelName(run.requested_model) : ""),
    fact("Effort", run.effort),
    fact("Backends", run.backends),
    fact("CI", run.ci),
    fact("Checkout", run.checkout ? `commit ${run.checkout}` : ""),
    fact("Duration", run.started_at ? formatDuration(between(run.started_at, run.finished_at)) + (run.finished_at ? "" : " so far") : ""));

  const attempts = await Promise.all((run.attempts || []).map((attempt) => renderAttempt(run, attempt)));

  const sections = [header, comment, facts];
  sections.push(el("h3", { class: "section-title", text: "Activity" }));
  const waiting = run.status === "queued"
    ? "Waiting for its turn. The bot answers one mention at a time, oldest first."
    : "Gathering the diff, CI results and the code checkout...";
  sections.push(...(attempts.length ? attempts : [el("p", { class: "muted", text: waiting })]));
  if (run.status === "posted" || run.status === "post_failed") {
    try {
      const reply = await fetchText(`runs/${encodeURIComponent(id)}/reply.md`);
      const label = run.status === "posted" ? "Posted reply" : "Reply (posting it failed)";
      sections.push(el("details", { "data-key": "reply" }, el("summary", { text: label }), el("div", { class: "reply" }, markdown(reply))));
    } catch {
      // No reply file
    }
  }
  try {
    const prompt = await fetchText(`runs/${encodeURIComponent(id)}/prompt.txt`);
    sections.push(el("details", { "data-key": "prompt" }, el("summary", { text: `Prompt sent to the model (${formatNumber(prompt.length)} characters)` }), collapsibleOutput(prompt, false, "prompt")));
  } catch {
    // The prompt isn't written yet
  }

  if (stale()) return;
  const update = state.shownId === id;
  const grewBelow = swapDetail(sections);
  state.shownId = id;
  // On a live update, point out new activity below instead of scrolling to it
  if (update && grewBelow) $("jump").hidden = false;
}

// ---------------------------------------------------------------------------
// Routing and polling
// ---------------------------------------------------------------------------
function selectFromHash() {
  const match = /run=([^&]+)/.exec(location.hash);
  state.selectedId = match ? decodeURIComponent(match[1]) : null;
  state.detailKey = "";
  state.shownId = null;
  state.expanded.clear();
  $("jump").hidden = true;
  document.body.classList.toggle("has-selection", Boolean(state.selectedId));
  renderList();
  if (state.selectedId) {
    $("detail").replaceChildren(el("p", { class: "muted placeholder", text: "Loading..." }));
    $("detail").scrollTop = 0;
    renderDetail(true);
  }
}

async function poll() {
  // A slow poll must not overlap the next one
  if (state.polling) return;
  state.polling = true;
  try {
    await loadIndex();
    const selected = state.runs.find((run) => run.id === state.selectedId);
    if (selected && (selected.status === "running" || selected.status === "queued" || state.detailKey === "")) await renderDetail();
  } finally {
    state.polling = false;
  }
}

$("filter").addEventListener("input", renderList);
$("status-filter").addEventListener("change", renderList);
window.addEventListener("hashchange", selectFromHash);
$("detail").addEventListener("scroll", () => {
  if (nearBottom($("detail"))) $("jump").hidden = true;
}, { passive: true });
$("jump").addEventListener("click", () => {
  $("detail").scrollTop = $("detail").scrollHeight;
  $("jump").hidden = true;
});

loadIndex().then(selectFromHash);
setInterval(poll, POLL_MS);
