"use strict";

const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

function escapeHtml(value) {
  return value.replace(/[&<>"']/g, (character) => entities[character]);
}

function safeLink(destination) {
  const value = destination.replace(/^<|>$/g, "");
  if (!/^(?:https?:\/\/|mailto:)/i.test(value) || /[\s\u0000-\u001f\u007f]/u.test(value)) return null;
  try {
    return new URL(value).href;
  } catch {
    return null;
  }
}

function renderMath(expr, displayMode) {
  const source = expr.trim();
  if (!source) return "";
  const engine = typeof katex !== "undefined" ? katex : globalThis.katex;
  if (engine && typeof engine.renderToString === "function") {
    try {
      const rendered = engine.renderToString(source, {
        displayMode: Boolean(displayMode),
        throwOnError: false,
        strict: "ignore",
        trust: false,
        maxExpand: 500,
        maxSize: 100,
      });
      return displayMode ? '<div class="math-block" tabindex="0">' + rendered + "</div>" : rendered;
    } catch {
      // Fall back to escaped source if KaTeX fails unexpectedly.
    }
  }
  return displayMode
    ? '<pre class="math-fallback" tabindex="0"><code>' + escapeHtml(source) + "</code></pre>"
    : '<code class="math-fallback">' + escapeHtml(source) + "</code>";
}

function findClosingDelim(text, start, delim) {
  let i = start;
  while (i < text.length) {
    if (text[i] === "\\" && text[i + 1] === "\\") {
      i += 2;
      continue;
    }
    if (text.startsWith(delim, i)) return i;
    i++;
  }
  return -1;
}

function findClosingInlineDollar(text, openIndex) {
  if (openIndex > 0 && /[a-zA-Z0-9\\/$]/.test(text[openIndex - 1])) return -1;
  if (openIndex + 1 >= text.length || /[\s$\u0000]/.test(text[openIndex + 1])) return -1;
  for (let j = openIndex + 1; j < text.length; j++) {
    if (text[j] === "\\" && j + 1 < text.length) {
      j++;
      continue;
    }
    if (text[j] === "\n" || text[j] === "\u0000") return -1;
    if (text[j] === "$") {
      if (j > openIndex + 1 && !/\s/.test(text[j - 1]) && !/[$0-9]/.test(text[j + 1] ?? "")) return j;
      return -1;
    }
  }
  return -1;
}

function findClosingCodeSpan(text, openIndex) {
  let ticks = 0;
  while (text[openIndex + ticks] === "`") ticks++;
  const marker = "`".repeat(ticks);
  let i = openIndex + ticks;
  while (i < text.length && text[i] !== "\n") {
    if (text[i] === "`") {
      let run = 0;
      while (text[i + run] === "`") run++;
      if (run === ticks) return { contentEnd: i, end: i + run, marker };
      i += run;
      continue;
    }
    i++;
  }
  return null;
}

function protectCodeAndMath(text, tokens) {
  const stash = (html) => {
    const id = tokens.length;
    tokens.push(html);
    return "\u0000M" + id + "\u0000";
  };

  // Pass 1: stash inline code spans first so `$` or `\(` inside code never interacts with math.
  let withoutCode = "";
  for (let i = 0; i < text.length;) {
    if (text[i] === "`") {
      const span = findClosingCodeSpan(text, i);
      if (span) {
        const raw = text.slice(i + span.marker.length, span.contentEnd);
        withoutCode += stash("<code>" + escapeHtml(raw.trim()) + "</code>");
        i = span.end;
        continue;
      }
    } else if (text[i] === "\\" && text[i + 1] === "`") {
      withoutCode += "\\`";
      i += 2;
      continue;
    }
    withoutCode += text[i++];
  }

  // Pass 2: stash inline/display math spans before Markdown escapes and emphasis run.
  let out = "";
  for (let i = 0; i < withoutCode.length;) {
    const ch = withoutCode[i];
    if (ch === "\\" && withoutCode[i + 1] === "(") {
      const close = findClosingDelim(withoutCode, i + 2, "\\)");
      if (close > i + 2 && !withoutCode.slice(i + 2, close).includes("\u0000")) {
        out += stash(renderMath(withoutCode.slice(i + 2, close), false));
        i = close + 2;
        continue;
      }
    } else if (ch === "\\" && withoutCode[i + 1] === "[") {
      const close = findClosingDelim(withoutCode, i + 2, "\\]");
      if (close > i + 2 && !withoutCode.slice(i + 2, close).includes("\u0000")) {
        out += stash(renderMath(withoutCode.slice(i + 2, close), true));
        i = close + 2;
        continue;
      }
    } else if (ch === "$" && withoutCode[i + 1] === "$" && (i === 0 || withoutCode[i - 1] !== "\\")) {
      const close = findClosingDelim(withoutCode, i + 2, "$$");
      if (close > i + 2 && !withoutCode.slice(i + 2, close).includes("\u0000")) {
        out += stash(renderMath(withoutCode.slice(i + 2, close), true));
        i = close + 2;
        continue;
      }
    } else if (ch === "$") {
      const close = findClosingInlineDollar(withoutCode, i);
      if (close > i + 1) {
        out += stash(renderMath(withoutCode.slice(i + 1, close), false));
        i = close + 1;
        continue;
      }
    } else if (ch === "\\" && i + 1 < withoutCode.length) {
      out += withoutCode.slice(i, i + 2);
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function renderInlinePass(text, depth = 0) {
  if (depth > 12) return escapeHtml(text);
  const tokens = /(\\[\\|*_~[\]()!#<>$])|(?<!!)\[([^\]]+)\]\((<[^>\n]+>|(?:[^\s()]|\([^\s()]*\))+(?: "[^"\n]*")?)\)|(\*{1,3}|_{1,3})(?=\S)(.+?)(?<=\S)\4(?![*_])/g;
  let html = "";
  let cursor = 0;
  for (const match of text.matchAll(tokens)) {
    html += escapeHtml(text.slice(cursor, match.index));
    const [, escaped, label, destination, emphasis, emphasized] = match;
    if (escaped) {
      html += escapeHtml(escaped.slice(1));
    } else if (destination) {
      const href = safeLink(destination.replace(/ ".*"$/u, ""));
      const linkText = renderInlinePass(label, depth + 1);
      html += href ? '<a target="_blank" rel="noopener noreferrer" href="' + escapeHtml(href) + '">' +
        linkText + "</a>" : linkText;
    } else {
      const openings = ["", "<em>", "<strong>", "<strong><em>"];
      const closings = ["", "</em>", "</strong>", "</em></strong>"];
      html += openings[emphasis.length] + renderInlinePass(emphasized, depth + 1) + closings[emphasis.length];
    }
    cursor = match.index + match[0].length;
  }
  return html + escapeHtml(text.slice(cursor));
}

function renderInline(text) {
  const clean = text.replace(/\u0000/g, "");
  const stashed = [];
  const protectedText = protectCodeAndMath(clean, stashed);
  const html = renderInlinePass(protectedText, 0);
  if (!stashed.length) return html;
  return html.replace(/\u0000M(\d+)\u0000/g, (_, idx) => stashed[Number(idx)] ?? "");
}

const fencePattern = /^ {0,3}(\x60{3,}|~{3,})(.*)$/;
const headingPattern = /^ {0,3}(#{1,6})\s+(.+?)\s*$/;
const quotePattern = /^ {0,3}> ?/;
const rulePattern = /^ {0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/;
const listPattern = /^ {0,3}([-+*]|\d{1,9}[.)])( +)(.*)$/;
const displayMathOpenPattern = /^ {0,3}(\$\$|\\\[)(.*)$/;

function matchDisplayMathBlock(lines, startIndex) {
  const first = displayMathOpenPattern.exec(lines[startIndex]);
  if (!first) return null;
  const openDelim = first[1];
  const closeDelim = openDelim === "$$" ? "$$" : "\\]";
  const rest = first[2];
  const sameLineClose = findClosingDelim(rest, 0, closeDelim);
  if (sameLineClose >= 0) {
    if (rest.slice(sameLineClose + closeDelim.length).trim()) return null;
    return { expr: rest.slice(0, sameLineClose), nextIndex: startIndex + 1 };
  }
  const body = [];
  if (rest.trim()) body.push(rest);
  for (let i = startIndex + 1; i < lines.length; i++) {
    const closeAt = findClosingDelim(lines[i], 0, closeDelim);
    if (closeAt >= 0 && !lines[i].slice(closeAt + closeDelim.length).trim()) {
      const before = lines[i].slice(0, closeAt);
      if (before.trim()) body.push(before);
      return { expr: body.join("\n"), nextIndex: i + 1 };
    }
    body.push(lines[i]);
  }
  return null;
}

function tableCells(line) {
  let text = line.trim();
  if (text.startsWith("|")) text = text.slice(1);
  if (text.endsWith("|") && !text.endsWith("\\|")) text = text.slice(0, -1);
  const cells = [];
  let current = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "`") {
      const span = findClosingCodeSpan(text, i);
      if (span) {
        current += text.slice(i, span.end);
        i = span.end;
        continue;
      }
    } else if (ch === "\\" && text[i + 1] === "(") {
      const close = findClosingDelim(text, i + 2, "\\)");
      if (close > i + 2) {
        current += text.slice(i, close + 2);
        i = close + 2;
        continue;
      }
    } else if (ch === "\\" && text[i + 1] === "[") {
      const close = findClosingDelim(text, i + 2, "\\]");
      if (close > i + 2) {
        current += text.slice(i, close + 2);
        i = close + 2;
        continue;
      }
    } else if (ch === "$" && text[i + 1] === "$" && (i === 0 || text[i - 1] !== "\\")) {
      const close = findClosingDelim(text, i + 2, "$$");
      if (close > i + 2) {
        current += text.slice(i, close + 2);
        i = close + 2;
        continue;
      }
    } else if (ch === "$") {
      const close = findClosingInlineDollar(text, i);
      if (close > i + 1) {
        current += text.slice(i, close + 1);
        i = close + 1;
        continue;
      }
    } else if (ch === "\\" && text[i + 1] === "|") {
      current += "\\|";
      i += 2;
      continue;
    } else if (ch === "|") {
      cells.push(current.trim());
      current = "";
      i++;
      continue;
    }
    current += ch;
    i++;
  }
  cells.push(current.trim());
  return cells;
}

function tableAlignment(lines, index) {
  const next = lines[index + 1];
  if (!lines[index].includes("|") || !next?.includes("|")) return null;
  const cells = tableCells(next);
  if (tableCells(lines[index]).length !== cells.length || !cells.every((cell) => /^:?-{3,}:?$/.test(cell))) return null;
  return cells.map((cell) => cell.endsWith(":") ? (cell.startsWith(":") ? "center" : "right") : "left");
}

function renderBlocks(lines, depth) {
  if (depth > 12) return "<p>" + escapeHtml(lines.join("\n")) + "</p>";
  const blocks = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    const fence = fencePattern.exec(line);
    const heading = headingPattern.exec(line);
    const list = listPattern.exec(line);

    if (!line.trim()) {
      index++;
    } else if (fence) {
      const marker = fence[1];
      const content = [];
      index++;
      while (index < lines.length) {
        const end = fencePattern.exec(lines[index]);
        if (end?.[1].startsWith(marker) && !end[2].trim()) {
          index++;
          break;
        }
        content.push(lines[index++]);
      }
      blocks.push('<pre tabindex="0"><code>' + escapeHtml(content.join("\n")) + "</code></pre>");
    } else if (matchDisplayMathBlock(lines, index)) {
      const mathBlock = matchDisplayMathBlock(lines, index);
      blocks.push(renderMath(mathBlock.expr, true));
      index = mathBlock.nextIndex;
    } else if (heading) {
      const tag = "h" + heading[1].length;
      blocks.push("<" + tag + ">" + renderInline(heading[2].replace(/\s+#+$/, "")) + "</" + tag + ">");
      index++;
    } else if (quotePattern.test(line)) {
      const quoted = [];
      while (index < lines.length && quotePattern.test(lines[index])) quoted.push(lines[index++].replace(quotePattern, ""));
      blocks.push("<blockquote>" + renderBlocks(quoted, depth + 1) + "</blockquote>");
    } else if (rulePattern.test(line)) {
      blocks.push("<hr>");
      index++;
    } else if (list) {
      const ordered = /^\d/.test(list[1]);
      const tag = ordered ? "ol" : "ul";
      const start = ordered ? parseInt(list[1], 10) : 1;
      const items = [];
      while (index < lines.length) {
        const entry = listPattern.exec(lines[index]);
        if (!entry || /^\d/.test(entry[1]) !== ordered || rulePattern.test(lines[index])) break;
        const indent = entry[0].length - entry[3].length;
        const item = [entry[3]];
        index++;
        while (index < lines.length) {
          if (lines[index].startsWith(" ".repeat(indent))) {
            item.push(lines[index++].slice(indent));
          } else if (!lines[index].trim() && lines[index + 1]?.startsWith(" ".repeat(indent))) {
            item.push("");
            index++;
          } else {
            break;
          }
        }
        items.push("<li>" + renderBlocks(item, depth + 1) + "</li>");
      }
      blocks.push("<" + tag + (start === 1 ? "" : ' start="' + start + '"') + ">" +
        items.join("") + "</" + tag + ">");
    } else {
      const alignment = tableAlignment(lines, index);
      if (alignment) {
        const headCells = tableCells(line);
        const bodyRows = [];
        index += 2;
        while (index < lines.length && lines[index].includes("|") && lines[index].trim()) {
          bodyRows.push(tableCells(lines[index++]));
        }
        const visualWidth = (cell) => {
          const plain = (cell ?? "").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/[`*_~]/g, "").trim();
          let width = 0;
          for (const ch of plain) width += /[\u2e80-\uffff]/.test(ch) ? 2 : 1;
          return width;
        };
        const colSizes = alignment.map((_, column) => {
          let max = visualWidth(headCells[column]);
          for (const bodyCells of bodyRows) max = Math.max(max, visualWidth(bodyCells[column]));
          return max >= 44 ? "wide" : max >= 20 ? "medium" : "";
        });
        const row = (cells, tag) => "<tr>" + alignment.map((align, column) => {
          const colAttr = tag === "th" && colSizes[column] ? ' data-col="' + colSizes[column] + '"' : "";
          return "<" + tag + ' class="align-' + align + '"' + colAttr + ">" + renderInline(cells[column] ?? "") + "</" + tag + ">";
        }).join("") + "</tr>";
        const head = row(headCells, "th");
        const rows = bodyRows.map((bodyCells) => row(bodyCells, "td"));
        blocks.push('<div class="table-scroll" tabindex="0"><table><thead>' + head + "</thead><tbody>" +
          rows.join("") + "</tbody></table></div>");
      } else {
        const paragraph = [line];
        index++;
        while (index < lines.length && lines[index].trim() &&
          !fencePattern.test(lines[index]) && !headingPattern.test(lines[index]) &&
          !quotePattern.test(lines[index]) && !listPattern.test(lines[index]) &&
          !rulePattern.test(lines[index]) && !tableAlignment(lines, index) &&
          !matchDisplayMathBlock(lines, index)) {
          paragraph.push(lines[index++]);
        }
        blocks.push("<p>" + paragraph.map((part, position) =>
          renderInline(part.trim()) + (position === paragraph.length - 1 ? "" : / {2}$/.test(part) ? "<br>" : "\n")
        ).join("") + "</p>");
      }
    }
  }
  return blocks.join("");
}

function renderMarkdown(text) {
  return renderBlocks(text.replace(/\r\n?/g, "\n").split("\n"), 0);
}

function unwrapShellCommand(raw) {
  if (typeof raw !== "string") return "";
  let cmd = raw.trim();
  const posix = /^(?:\/(?:usr\/)?bin\/)?(?:z|ba|da)?sh\s+-[a-z]*c\s+([\s\S]+)$/i.exec(cmd);
  if (posix) {
    cmd = posix[1].trim();
    if ((cmd.startsWith("'") && cmd.endsWith("'")) || (cmd.startsWith('"') && cmd.endsWith('"'))) {
      cmd = cmd.slice(1, -1);
    }
  } else {
    const win = /^(?:powershell(?:\.exe)?|pwsh(?:\.exe)?|cmd(?:\.exe)?)\s+(?:-[^\s]+\s+)*-?(?:c|command)\s+([\s\S]+)$/i.exec(cmd);
    if (win) {
      cmd = win[1].trim();
      if ((cmd.startsWith("'") && cmd.endsWith("'")) || (cmd.startsWith('"') && cmd.endsWith('"'))) {
        cmd = cmd.slice(1, -1);
      }
    }
  }
  return cmd.trim();
}

function formatCommandSummary(raw, limit = 88) {
  const inner = unwrapShellCommand(raw);
  if (!inner) return "Shell command";
  const firstLine = inner.split(/\r?\n/).map((part) => part.trim()).find(Boolean) || inner;
  const compact = firstLine.replace(/\s+/g, " ");
  return compact.length > limit ? compact.slice(0, limit - 1) + "…" : compact;
}

function buildTimelineSegments(activity, errors, finalReply) {
  const trimmedReply = typeof finalReply === "string" ? finalReply.trim() : "";
  const items = Array.isArray(activity) ? activity : [];
  let duplicateReplyIndex = -1;
  if (trimmedReply) {
    for (let i = items.length - 1; i >= 0; i--) {
      if (items[i]?.kind === "agent_message" && typeof items[i].text === "string" && items[i].text.trim() === trimmedReply) {
        duplicateReplyIndex = i;
        break;
      }
    }
  }

  const segments = [];
  let currentGroup = null;
  for (let i = 0; i < items.length; i++) {
    if (i === duplicateReplyIndex) continue;
    const item = items[i];
    if (item?.kind === "agent_message" && typeof item.text === "string" && item.text.trim()) {
      currentGroup = null;
      segments.push({ type: "message", key: "msg-" + (item.itemId ?? item.seq ?? i), item });
    } else if (item?.kind === "user_steer" && typeof item.text === "string" && item.text.trim()) {
      currentGroup = null;
      segments.push({ type: "steer", key: "steer-" + (item.itemId ?? item.seq ?? i), item });
    } else {
      if (!currentGroup) {
        currentGroup = { type: "steps", key: "grp-" + (item?.itemId ?? item?.seq ?? i), items: [], errors: [] };
        segments.push(currentGroup);
      }
      currentGroup.items.push(item);
    }
  }

  if (Array.isArray(errors) && errors.length) {
    if (!currentGroup) {
      currentGroup = { type: "steps", key: "grp-errors", items: [], errors: [] };
      segments.push(currentGroup);
    }
    currentGroup.errors.push(...errors);
  }
  return segments;
}

function updateReply(section, { reply, replyReady }) {
  const partial = replyReady === false;
  if (section.replyText === reply && section.partial === partial) return;
  section.replyText = reply;
  section.partial = partial;
  section.hidden = !reply;
  section.setAttribute("aria-label", partial ? "Partial / unverified output" : "Codex reply");
  const label = partial ? '<p class="reply-label">Partial / unverified output</p>' : "";
  section.innerHTML = reply ? label + renderMarkdown(reply) : "";
}

async function postJson(path, data) {
  const options = {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  };
  const response = await (window.sidecar?.fetch ? window.sidecar.fetch(path, options) : window.fetch(path, options));
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw Object.assign(new Error(data?.error || "Request failed"), { status: response.status, code: data?.code });
  }
  return response.json();
}

function sendMessage(conversationId, thread, prompt, mode, expectedLastRunId, model, effort, fullAccessConfirmed) {
  const body = { conversationId, thread, prompt, mode, expectedLastRunId };
  if (model) body.model = model;
  if (effort) body.effort = effort;
  if (fullAccessConfirmed === true) body.fullAccessConfirmed = true;
  return postJson("/api/send", body);
}

function steerMessage(conversationId, thread, prompt, expectedRunId) {
  return postJson("/api/steer", { conversationId, thread, prompt, expectedRunId });
}

function interruptRun(conversationId, thread, expectedRunId) {
  return postJson("/api/interrupt", { conversationId, thread, expectedRunId });
}

function queueMessage(conversationId, thread, prompt, mode, model, effort, fullAccessConfirmed) {
  const body = { conversationId, thread, prompt, mode };
  if (model) body.model = model;
  if (effort) body.effort = effort;
  if (fullAccessConfirmed === true) body.fullAccessConfirmed = true;
  return postJson("/api/queue/add", body);
}

function unqueueMessage(conversationId, thread, id) {
  return postJson("/api/queue/remove", { conversationId, thread, id });
}

function safeComposerMode(mode) {
  return mode === "read-only" || mode === "workspace-write" ? mode : "auto-review";
}

function formatCompactTokens(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return "";
  if (value >= 1_000_000) {
    const m = value / 1_000_000;
    return (m >= 100 ? String(Math.round(m)) : m >= 10 ? m.toFixed(1) : m.toFixed(2)).replace(/\.0+$/, "") + "M";
  }
  if (value >= 1000) {
    const k = value / 1000;
    return (k >= 100 ? String(Math.round(k)) : k.toFixed(1)).replace(/\.0$/, "") + "k";
  }
  return String(Math.round(value));
}

function formatWindowLabel(minutes) {
  if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0) return "";
  if (minutes % 1440 === 0) return (minutes / 1440) + "d";
  if (minutes % 60 === 0) return (minutes / 60) + "h";
  return minutes + "m";
}

function summarizeContext(context) {
  if (!context || typeof context.usedTokens !== "number" || !Number.isFinite(context.usedTokens)) return null;
  const usedTokens = Math.max(0, Math.round(context.usedTokens));
  const contextWindow = typeof context.contextWindow === "number" && context.contextWindow > 0
    ? Math.round(context.contextWindow) : null;
  const rawPct = contextWindow ? (usedTokens / contextWindow) * 100 : null;
  const usedPercent = rawPct !== null ? Math.min(100, Math.round(rawPct * 10) / 10) : null;
  const displayPercent = usedPercent !== null ? Math.round(usedPercent) : null;
  const leftPercent = usedPercent !== null ? Math.max(0, Math.round((100 - usedPercent) * 10) / 10) : null;
  const remainingTokens = contextWindow !== null ? Math.max(0, contextWindow - usedTokens) : null;
  const level = usedPercent === null ? "normal" : usedPercent >= 90 ? "critical" : usedPercent >= 70 ? "warn" : "normal";
  const totalIn = context.totalUsage?.inputTokens;
  const totalCached = context.totalUsage?.cachedInputTokens;
  const cachedPercent = typeof totalIn === "number" && totalIn > 0 && typeof totalCached === "number"
    ? Math.min(100, Math.round((totalCached / totalIn) * 100)) : null;
  return {
    usedTokens,
    contextWindow,
    usedPercent,
    displayPercent,
    leftPercent,
    remainingTokens,
    level,
    cachedPercent,
    usedText: formatCompactTokens(usedTokens),
    windowText: contextWindow ? formatCompactTokens(contextWindow) : "",
    remainingText: remainingTokens !== null ? formatCompactTokens(remainingTokens) : "",
  };
}

function startPane() {
  const picker = document.getElementById("threads");
  const threadMeta = document.getElementById("thread-meta");
  const viewport = document.getElementById("viewport");
  const transcript = document.getElementById("transcript");
  const placeholder = document.getElementById("placeholder");
  const notice = document.getElementById("notice");
  const composer = document.getElementById("composer");
  const queueTray = document.getElementById("queue-tray");
  const queueEdit = document.getElementById("queue-edit");
  const queueEditCancel = document.getElementById("queue-edit-cancel");
  const fullAccessConfirm = document.getElementById("full-access-confirm");
  const fullAccessSubmit = document.getElementById("full-access-submit");
  const fullAccessCancel = document.getElementById("full-access-cancel");
  const nextTurnLabel = document.getElementById("next-turn-label");
  const composerPrompt = document.getElementById("composer-prompt");
  const composerModel = document.getElementById("composer-model");
  const composerEffort = document.getElementById("composer-effort");
  const composerMode = document.getElementById("composer-mode");
  const composerStop = document.getElementById("composer-stop");
  const composerQueue = document.getElementById("composer-queue");
  const composerSubmit = document.getElementById("composer-submit");
  const composerShortcut = document.getElementById("composer-shortcut");
  const contextWrap = document.getElementById("context-wrap");
  const contextBtn = document.getElementById("context-btn");
  const contextPopover = document.getElementById("context-popover");
  const isMac = /mac/i.test(navigator.userAgentData?.platform ?? navigator.platform ?? "");
  composerShortcut.textContent = isMac ? "⌘↵" : "Ctrl↵";
  composerSubmit.setAttribute("aria-keyshortcuts", isMac ? "Meta+Enter" : "Control+Enter");
  const params = new URLSearchParams(location.search);
  const buttons = new Map();
  const views = new Map();
  const drafts = new Map();
  const composerModes = new Map();
  const editingQueue = new Map();
  const pendingQueueEdits = new Map();
  const sending = new Map();
  const stoppingThreads = new Set();
  const deletingThreads = new Set();
  const effortLabels = new Map([
    ["low", "Low"], ["medium", "Medium"], ["high", "High"],
    ["xhigh", "XHigh"], ["max", "Max"], ["ultra", "Ultra"],
  ]);
  const statusLabels = new Map([
    ["running", "Running"], ["completed", "Completed"], ["failed", "Failed"],
    ["interrupted", "Interrupted"], ["outcome_unknown", "Outcome unknown"], ["pending", "Pending"],
  ]);
  let availableModels = [];
  let modelsFingerprint = "";
  let selected = null;
  let pickerRevision = 0;
  let currentConversation;
  let visibleView = null;
  let headerFingerprint = "";
  let contextFingerprint = "";
  let queueFingerprint = "";
  let contextOpen = false;
  let timer;
  let noticeTimer;
  let polling = false;
  let refreshPending = false;
  let deleteConfirmation = null;
  let fullAccessAction = null;

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function chevronIcon() {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("class", "chev");
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("fill", "none");
    svg.setAttribute("aria-hidden", "true");
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", "M6 3.75L10.25 8L6 12.25");
    path.setAttribute("stroke", "currentColor");
    path.setAttribute("stroke-width", "1.5");
    path.setAttribute("stroke-linecap", "round");
    path.setAttribute("stroke-linejoin", "round");
    svg.append(path);
    return svg;
  }

  function syncScheme() {
    const root = document.documentElement;
    const probe = element("span");
    probe.style.cssText = "position:absolute;visibility:hidden;color:var(--background, #ffffff)";
    root.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    const channels = (color.replace(/^color\([^ ]+\s+/, "").match(/[+-]?(?:\d+\.?\d*|\.\d+)/g) ?? []).map(Number);
    if (channels.length < 3) return;
    const scale = color.startsWith("color(") ? 1 : 255;
    const [r, g, b] = channels.map((channel) => channel / scale);
    root.dataset.theme = 0.2126 * r + 0.7152 * g + 0.0722 * b < 0.5 ? "dark" : "light";
  }

  syncScheme();
  new MutationObserver(syncScheme).observe(document.documentElement, { attributes: true, attributeFilter: ["style"] });

  const conversationId = () => window.sidecar?.conversationId || params.get("conversationId") || "";
  const threadKey = (id, name) => id + ":" + name;
  const selectedKey = () => threadKey(currentConversation, selected);
  const isViewing = (id, name) => id === currentConversation && id === conversationId() && name === selected;
  const statusLabel = (status) => statusLabels.get(status) ?? "Unknown";
  const line = (text, limit) => text.length > limit ? text.slice(0, limit - 1) + "…" : text;

  function setNotice(message, transient = false) {
    clearTimeout(noticeTimer);
    notice.textContent = message;
    notice.hidden = !message;
    if (transient) noticeTimer = setTimeout(() => setNotice(""), 2200);
  }

  function show(view, message = "") {
    if (view !== visibleView) {
      if (visibleView) visibleView.scrollTop = viewport.scrollTop;
      transcript.replaceChildren(...(view ? [view.root] : []));
      viewport.scrollTop = view?.scrollTop ?? 0;
      visibleView = view;
    }
    placeholder.hidden = !message;
    if (placeholder.textContent !== message) placeholder.textContent = message;
  }

  function growComposer() {
    const wasNearBottom = viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop < 48;
    composerPrompt.style.height = "auto";
    composerPrompt.style.height = Math.min(composerPrompt.scrollHeight, 140) + "px";
    if (wasNearBottom) viewport.scrollTop = viewport.scrollHeight;
  }

  function syncModelOptions(currentModel) {
    const base = availableModels.length ? availableModels : [
      { slug: "gpt-6.2-sol", label: "GPT-6.2-Sol", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
      { slug: "gpt-6.2-astra", label: "GPT-6.2-Astra", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
      { slug: "gpt-6.1-sol", label: "GPT-6.1-Sol", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
    ];
    const merged = [...base];
    if (currentModel && !merged.some((m) => m.slug === currentModel)) {
      merged.unshift({ slug: currentModel, label: currentModel, efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] });
    }
    const fp = JSON.stringify(merged.map((m) => [m.slug, m.label]));
    if (fp !== modelsFingerprint) {
      modelsFingerprint = fp;
      const prev = composerModel.value;
      composerModel.replaceChildren(...merged.map((m) => {
        const opt = element("option", "", m.label || m.slug);
        opt.value = m.slug;
        return opt;
      }));
      if (prev && merged.some((m) => m.slug === prev)) composerModel.value = prev;
    }
  }

  function syncEffortOptions(modelSlug, preferredEffort, chosenEffort) {
    const info = availableModels.find((m) => m.slug === modelSlug);
    let levels = Array.isArray(info?.efforts) && info.efforts.length
      ? info.efforts
      : ["low", "medium", "high", "xhigh", "max", "ultra"];
    if (chosenEffort && !levels.includes(chosenEffort)) levels = [...levels, chosenEffort];
    const existing = [...composerEffort.options].map((o) => o.value).join(",");
    if (existing !== levels.join(",")) {
      composerEffort.replaceChildren(...levels.map((level) => {
        const opt = element("option", "", effortLabels.get(level) || level);
        opt.value = level;
        return opt;
      }));
    }
    const target = chosenEffort || preferredEffort || "high";
    composerEffort.value = levels.includes(target) ? target : (levels.includes("high") ? "high" : levels[0]);
  }

  function setContextOpen(open) {
    contextOpen = Boolean(open);
    contextPopover.hidden = !contextOpen;
    contextBtn.setAttribute("aria-expanded", String(contextOpen));
  }

  contextBtn.addEventListener("click", (event) => {
    event.stopPropagation();
    setContextOpen(!contextOpen);
  });
  document.addEventListener("click", (event) => {
    if (contextOpen && !contextWrap.contains(event.target)) setContextOpen(false);
  });
  document.addEventListener("click", (event) => {
    if (deleteConfirmation && !deleteConfirmation.button.contains(event.target)) clearDeleteConfirmation();
  }, true);
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    if (deleteConfirmation) {
      clearDeleteConfirmation();
    } else if (fullAccessAction) {
      fullAccessAction = null;
      renderComposer();
      composerPrompt.focus();
    } else if (contextOpen) {
      setContextOpen(false);
      contextBtn.focus({ preventScroll: true });
    }
  });

  function contextRingIcon(percent) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("class", "context-ring");
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("aria-hidden", "true");
    const r = 5.5;
    const circumference = 2 * Math.PI * r;
    const track = document.createElementNS("http://www.w3.org/2000/svg", "circle");
    track.setAttribute("class", "context-ring-track");
    track.setAttribute("cx", "8");
    track.setAttribute("cy", "8");
    track.setAttribute("r", String(r));
    const fill = document.createElementNS("http://www.w3.org/2000/svg", "circle");
    fill.setAttribute("class", "context-ring-fill");
    fill.setAttribute("cx", "8");
    fill.setAttribute("cy", "8");
    fill.setAttribute("r", String(r));
    fill.setAttribute("stroke-dasharray", circumference.toFixed(2));
    const clamped = Math.max(0, Math.min(100, percent ?? 0));
    fill.setAttribute("stroke-dashoffset", (circumference * (1 - clamped / 100)).toFixed(2));
    svg.append(track, fill);
    return svg;
  }

  function renderContextMeter(thread) {
    const summary = summarizeContext(thread?.context);
    const fingerprint = JSON.stringify([
      thread?.name ?? "", summary, thread?.context?.totalUsage ?? null, thread?.context?.rateLimits ?? null,
      thread?.cwd ?? "", thread?.gitBranch ?? "",
    ]);
    if (fingerprint === contextFingerprint) return;
    contextFingerprint = fingerprint;

    if (!summary) {
      contextWrap.hidden = true;
      setContextOpen(false);
      contextBtn.replaceChildren();
      contextPopover.replaceChildren();
      return;
    }

    contextWrap.hidden = false;
    contextBtn.dataset.level = summary.level;
    const pctText = summary.displayPercent !== null ? summary.displayPercent + "%" : summary.usedText;
    const ratioText = summary.windowText ? summary.usedText + " / " + summary.windowText : summary.usedText;
    contextBtn.title = summary.windowText
      ? "Context: " + ratioText + " (" + summary.usedPercent + "% used · " + summary.leftPercent + "% left)"
      : "Context: " + summary.usedText + " tokens";
    contextBtn.setAttribute("aria-label", contextBtn.title);

    const btnNodes = [contextRingIcon(summary.usedPercent ?? 0), element("span", "context-pct", pctText)];
    if (summary.windowText) {
      btnNodes.push(element("span", "context-ratio", ratioText));
    }
    contextBtn.replaceChildren(...btnNodes);

    const popNodes = [];
    const head = element("div", "context-pop-head");
    head.append(
      element("span", "context-pop-title", "Context window"),
      element("span", "context-pop-value", summary.windowText ? ratioText : summary.usedText + " tokens"),
    );
    popNodes.push(head);

    if (summary.usedPercent !== null) {
      const bar = element("div", "context-bar");
      const barFill = element("div", "context-bar-fill");
      barFill.dataset.level = summary.level;
      barFill.style.width = summary.usedPercent + "%";
      bar.append(barFill);
      popNodes.push(bar);
      popNodes.push(element("div", "context-pop-sub",
        summary.usedPercent + "% used · " + summary.remainingText + " left (" + summary.leftPercent + "%)"));
    }

    const dl = element("dl", "context-grid");
    const total = thread.context.totalUsage;
    if (total && typeof total.inputTokens === "number") {
      const cacheNote = summary.cachedPercent !== null ? " (" + summary.cachedPercent + "% cached)" : "";
      dl.append(
        element("dt", "", "Session input"),
        element("dd", "", formatCompactTokens(total.inputTokens) + cacheNote),
      );
    }
    if (total && typeof total.outputTokens === "number") {
      const reasonNote = typeof total.reasoningTokens === "number" && total.reasoningTokens > 0
        ? " (" + formatCompactTokens(total.reasoningTokens) + " reasoning)" : "";
      dl.append(
        element("dt", "", "Session output"),
        element("dd", "", formatCompactTokens(total.outputTokens) + reasonNote),
      );
    }
    const limits = thread.context.rateLimits;
    for (const win of [limits?.primary, limits?.secondary]) {
      if (!win || win.usedPercent === null) continue;
      const winLabel = formatWindowLabel(win.windowMinutes);
      dl.append(
        element("dt", "", winLabel ? "Codex quota (" + winLabel + ")" : "Codex quota"),
        element("dd", "", win.usedPercent + "% used"),
      );
    }
    if (thread.cwd) {
      const dirLabel = thread.gitBranch ? (thread.cwdName || thread.cwd) + " (" + thread.gitBranch + ")" : (thread.cwdName || thread.cwd);
      const dd = element("dd", "", dirLabel);
      dd.title = thread.cwd;
      dl.append(element("dt", "", "Workspace"), dd);
    }
    if (dl.childElementCount) popNodes.push(dl);
    contextPopover.replaceChildren(...popNodes);
  }

  function renderQueueTray(thread) {
    const items = Array.isArray(thread?.queued) ? thread.queued : [];
    const originConvId = currentConversation;
    const originThread = thread?.name;
    const fingerprint = JSON.stringify([originConvId, originThread, items]);
    if (fingerprint === queueFingerprint) return;
    queueFingerprint = fingerprint;

    if (!items.length) {
      queueTray.hidden = true;
      queueTray.replaceChildren();
      return;
    }

    const rows = items.map((item) => {
      const row = element("div", "queue-item");
      const badge = element("span", "queue-badge", "Queued");
      const text = element("span", "queue-text", line(item.prompt.replace(/\s+/g, " ").trim(), 120));
      text.title = item.prompt;

      const actions = element("div", "queue-item-actions");
      const editBtn = element("button", "queue-btn", "Edit");
      editBtn.type = "button";
      editBtn.title = "Move back into the input box to edit";
      editBtn.addEventListener("click", async () => {
        const key = threadKey(originConvId, originThread);
        if (!isViewing(originConvId, originThread) || pendingQueueEdits.has(key)) return;
        const edit = Symbol();
        pendingQueueEdits.set(key, edit);
        editBtn.disabled = true;
        try {
          await unqueueMessage(originConvId, originThread, item.id);
          if (pendingQueueEdits.get(key) !== edit) return;
          drafts.set(key, item.prompt);
          composerModes.set(key, { mode: item.mode, model: item.model, effort: item.effort });
          editingQueue.set(key, item);
          if (isViewing(originConvId, originThread)) {
            fullAccessAction = null;
            composerPrompt.value = item.prompt;
            growComposer();
            renderComposer();
            composerPrompt.focus();
          }
        } catch (error) {
          if (isViewing(originConvId, originThread)) {
            setNotice(error.status ? error.message : "Could not edit queued message.", true);
          }
        } finally {
          if (pendingQueueEdits.get(key) === edit) pendingQueueEdits.delete(key);
          editBtn.disabled = false;
          requestRefresh();
        }
      });

      const removeBtn = element("button", "queue-btn queue-btn-cancel", "×");
      removeBtn.type = "button";
      removeBtn.setAttribute("aria-label", "Cancel queued message");
      removeBtn.title = "Remove from queue";
      removeBtn.addEventListener("click", async () => {
        if (!isViewing(originConvId, originThread)) return;
        removeBtn.disabled = true;
        try {
          await unqueueMessage(originConvId, originThread, item.id);
          if (isViewing(originConvId, originThread)) setNotice("Queued message removed", true);
        } catch (error) {
          if (isViewing(originConvId, originThread)) {
            setNotice(error.status ? error.message : "Could not cancel queued message.", true);
          }
        } finally {
          removeBtn.disabled = false;
          requestRefresh();
        }
      });

      actions.append(editBtn, removeBtn);
      row.append(badge, text, actions);
      return row;
    });

    queueTray.replaceChildren(...rows);
    queueTray.hidden = false;
  }

  const threadBusy = (thread) => Boolean(thread?.busy || thread?.status === "running");

  function composerAction(thread, key) {
    if (editingQueue.has(key)) return "queue";
    if (threadBusy(thread)) return thread.canSteer ? "steer" : "queue";
    return "send";
  }

  function renderComposer() {
    composer.hidden = !selected;
    if (!selected) {
      renderContextMeter(null);
      renderQueueTray(null);
      return;
    }
    const thread = views.get(selected)?.thread;
    renderContextMeter(thread);
    renderQueueTray(thread);
    const latestTurn = thread?.turns?.at(-1);
    const busy = threadBusy(thread);
    const canInterrupt = Boolean(busy && thread?.canInterrupt);
    const key = selectedKey();
    const action = composerAction(thread, key);
    const submitting = sending.has(key);
    const stopping = stoppingThreads.has(key);
    const editing = editingQueue.has(key);
    const overrides = composerModes.get(key) ?? {};
    const canResume = Boolean(thread?.sessionId && thread.canResume);
    const hasText = Boolean(composerPrompt.value.trim());
    const model = overrides.model || thread?.model || latestTurn?.model || "gpt-6.2-sol";
    const threadEffort = thread?.effort || latestTurn?.effort || "high";

    syncModelOptions(model);
    composerModel.value = model;
    syncEffortOptions(model, threadEffort, overrides.effort);
    composerMode.value = overrides.mode || safeComposerMode(thread?.mode ?? latestTurn?.mode);
    nextTurnLabel.hidden = !busy;
    queueEdit.hidden = !editing;
    fullAccessConfirm.hidden = !fullAccessAction;
    fullAccessSubmit.textContent = fullAccessAction === "queue" ? "Confirm Queue" : "Confirm Send";

    composerPrompt.placeholder = action === "steer"
      ? "Steer " + selected + " mid-turn, or queue for next…"
      : action === "queue"
        ? "Queue a follow-up for " + selected + "…"
        : "Message " + selected + " directly…";

    composerStop.hidden = !canInterrupt;
    composerStop.disabled = stopping;
    composerStop.textContent = stopping ? "Stopping…" : "Stop";
    composerStop.title = "Interrupt the running Codex turn";

    composerQueue.hidden = action !== "steer";
    composerQueue.disabled = submitting || !hasText;
    composerQueue.title = "Queue to run automatically after the current turn completes";

    if (action === "steer") {
      const activeMode = thread.activeMode || thread.mode;
      const modeLabel = activeMode === "danger-full-access" ? "full-access" : activeMode;
      composerSubmit.disabled = submitting || !hasText;
      composerSubmit.textContent = submitting ? "Steering…" : "Steer" + (modeLabel ? " · " + modeLabel : "");
      composerSubmit.title = "Inject guidance directly into the running Codex turn";
    } else if (action === "queue") {
      composerSubmit.disabled = submitting || !hasText || (!busy && !canResume);
      composerSubmit.textContent = submitting ? "Queueing…" : "Queue";
      composerSubmit.title = "Queue this message as a follow-up";
    } else {
      composerSubmit.disabled = !canResume || submitting || !hasText;
      composerSubmit.textContent = submitting ? "Sending…" : "Send";
      composerSubmit.title = thread && !canResume ? "Thread has no active Codex session to resume." : "";
    }
  }

  composerPrompt.addEventListener("input", () => {
    if (selected) {
      const key = selectedKey();
      drafts.set(key, composerPrompt.value);
      if (!composerPrompt.value.trim()) editingQueue.delete(key);
    }
    fullAccessAction = null;
    growComposer();
    renderComposer();
  });
  function updateComposerSettings(settings) {
    if (!selected) return;
    const key = selectedKey();
    composerModes.set(key, { ...composerModes.get(key), ...settings });
    fullAccessAction = null;
    renderComposer();
  }
  composerModel.addEventListener("change", () => {
    const model = composerModel.value;
    const effort = composerModes.get(selectedKey())?.effort;
    const supported = availableModels.find((item) => item.slug === model)?.efforts;
    updateComposerSettings({ model, effort: supported?.length && !supported.includes(effort) ? undefined : effort });
  });
  composerEffort.addEventListener("change", () => updateComposerSettings({ effort: composerEffort.value }));
  composerMode.addEventListener("change", () => updateComposerSettings({ mode: composerMode.value }));
  queueEditCancel.addEventListener("click", () => {
    editingQueue.delete(selectedKey());
    fullAccessAction = null;
    renderComposer();
    composerPrompt.focus();
  });
  fullAccessCancel.addEventListener("click", () => {
    fullAccessAction = null;
    renderComposer();
    composerPrompt.focus();
  });
  fullAccessSubmit.addEventListener("click", () => {
    if (fullAccessAction) void submitComposer(fullAccessAction, true);
    composerPrompt.focus();
  });
  composerPrompt.addEventListener("keydown", (event) => {
    if (event.repeat || event.key !== "Enter" || event.isComposing || !(isMac ? event.metaKey : event.ctrlKey)) return;
    event.preventDefault();
    if (!composerSubmit.disabled) composer.requestSubmit();
  });

  async function submitComposer(forceAction = null, fullAccessConfirmed = false) {
    const id = conversationId();
    const name = selected;
    const key = threadKey(id, name);
    const thread = views.get(name)?.thread;
    if (!thread || id !== currentConversation || sending.has(key)) return;
    const prompt = composerPrompt.value;
    if (!prompt.trim()) return;
    const action = forceAction || composerAction(thread, key);
    if (action === "send" && !(thread.sessionId && thread.canResume)) return;

    const mode = composerMode.value;
    if (action !== "steer" && mode === "danger-full-access" && !fullAccessConfirmed) {
      fullAccessAction = action;
      renderComposer();
      fullAccessSubmit.focus();
      return;
    }
    fullAccessAction = null;
    const model = composerModel.value;
    const effort = composerEffort.value;
    const edit = editingQueue.get(key);
    const submission = Symbol();
    const isCurrent = () => sending.get(key) === submission;
    drafts.set(key, prompt);
    sending.set(key, submission);
    renderComposer();
    try {
      let toast = "";
      if (action === "steer") {
        await steerMessage(id, name, prompt, thread.activeRunId);
        toast = "Added to active turn";
      } else if (action === "queue") {
        const res = await queueMessage(id, name, prompt, mode, model, effort, fullAccessConfirmed);
        toast = res?.dispatched ? "Turn started" : "Queued for next turn";
      } else {
        await sendMessage(id, name, prompt, mode, thread.lastRunId, model, effort, fullAccessConfirmed);
        const latest = isCurrent() && id === currentConversation ? views.get(name)?.thread : null;
        if (latest) latest.busy = true;
      }
      if (!isCurrent()) return;
      if (editingQueue.get(key) === edit) editingQueue.delete(key);
      if (drafts.get(key) === prompt) {
        drafts.delete(key);
        if (isViewing(id, name) && composerPrompt.value === prompt) {
          composerPrompt.value = "";
          growComposer();
        }
      }
      if (isViewing(id, name)) {
        delete notice.dataset.requestError;
        setNotice(toast, Boolean(toast));
      }
    } catch (error) {
      if (isCurrent() && isViewing(id, name)) {
        delete notice.dataset.requestError;
        setNotice(error.status ? error.message : "Could not deliver your Codex message.", true);
      }
    } finally {
      if (isCurrent()) {
        sending.delete(key);
        if (isViewing(id, name)) renderComposer();
        requestRefresh();
      }
    }
  }

  composer.addEventListener("submit", (event) => {
    event.preventDefault();
    void submitComposer(null);
  });
  composerQueue.addEventListener("click", () => {
    if (!composerQueue.disabled) void submitComposer("queue");
  });
  composerStop.addEventListener("click", async () => {
    const id = conversationId();
    const name = selected;
    const key = threadKey(id, name);
    const thread = views.get(name)?.thread;
    if (!thread?.canInterrupt || !thread.activeRunId || id !== currentConversation || stoppingThreads.has(key)) return;
    stoppingThreads.add(key);
    renderComposer();
    try {
      await interruptRun(id, name, thread.activeRunId);
      if (isViewing(id, name)) setNotice("Interrupting turn…", true);
    } catch (error) {
      if (isViewing(id, name)) setNotice(error.status ? error.message : "Could not interrupt the active turn.", true);
    } finally {
      stoppingThreads.delete(key);
      if (isViewing(id, name)) renderComposer();
      requestRefresh();
    }
  });

  async function copy(text, label) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const previous = document.activeElement;
      const field = element("textarea");
      field.value = text;
      field.readOnly = true;
      field.style.cssText = "position:fixed;left:-9999px;top:0";
      document.body.append(field);
      try {
        field.select();
        if (!document.execCommand("copy")) throw new Error("Clipboard unavailable");
      } catch {
        setNotice("Clipboard unavailable.", true);
        return;
      } finally {
        field.remove();
        previous?.focus({ preventScroll: true });
      }
    }
    setNotice(label + " copied", true);
  }

  function ghostButton(label, value, title, copiedLabel) {
    const button = element("button", "ghost-btn", label);
    button.type = "button";
    button.disabled = !value;
    if (title) button.title = title;
    if (value) button.addEventListener("click", () => copy(value, copiedLabel));
    return button;
  }

  function renderHeaderMeta(thread) {
    const latest = thread?.turns?.[thread.turns.length - 1];
    const cwd = thread?.cwd || latest?.cwd || "";
    const cwdName = thread?.cwdName || (cwd ? cwd.split(/[\\/]/).filter(Boolean).pop() : "") || "";
    const gitBranch = thread?.gitBranch || "";
    const model = thread?.model || latest?.model || "";
    const mode = thread?.mode || latest?.mode || "";
    const sessionId = thread?.sessionId || latest?.sessionId || "";
    const fingerprint = JSON.stringify([thread?.name ?? "", cwd, gitBranch, model, mode, sessionId]);
    if (fingerprint === headerFingerprint) return;
    headerFingerprint = fingerprint;

    if (!thread) {
      threadMeta.hidden = true;
      threadMeta.replaceChildren();
      return;
    }
    const nodes = [];
    if (cwdName) {
      const info = element("span", "thread-meta-info", gitBranch ? cwdName + " · " + gitBranch : cwdName);
      info.title = gitBranch ? cwd + " (" + gitBranch + ")" : cwd;
      nodes.push(info);
    } else {
      const parts = [model, mode].filter(Boolean);
      if (parts.length) nodes.push(element("span", "thread-meta-info", parts.join(" · ")));
    }
    if (sessionId) {
      nodes.push(ghostButton("Copy ID", sessionId, "Copy Codex session ID (" + sessionId + ")", "Session ID"));
    }
    threadMeta.replaceChildren(...nodes);
    threadMeta.hidden = !nodes.length;
  }

  function renderThreadClose(name, button) {
    const deleting = deletingThreads.has(threadKey(currentConversation, name));
    const confirming = deleteConfirmation?.button === button;
    button.disabled = deleting;
    button.dataset.confirm = String(confirming);
    button.textContent = deleting ? "…" : confirming ? "Delete?" : "×";
    const label = (deleting ? "Deleting thread " : confirming ? "Delete thread " : "Close thread ") + name;
    button.setAttribute("aria-label", label);
    button.title = label;
  }

  function clearDeleteConfirmation() {
    if (!deleteConfirmation) return;
    const { name, button, timer } = deleteConfirmation;
    deleteConfirmation = null;
    clearTimeout(timer);
    renderThreadClose(name, button);
  }

  async function closeThread(entry, event) {
    event.stopPropagation();
    const id = currentConversation;
    const { thread, close } = entry;
    const name = thread.name;
    const key = threadKey(id, name);
    if (id !== conversationId() || deletingThreads.has(key)) return;
    if (threadBusy(thread) || (selected === name && threadBusy(views.get(name)?.thread))) {
      clearDeleteConfirmation();
      choose(name);
      delete notice.dataset.requestError;
      setNotice("Stop this thread before closing.");
      requestRefresh();
      return;
    }
    const confirmed = event.shiftKey || deleteConfirmation?.button === close;
    clearDeleteConfirmation();
    if (!confirmed) {
      deleteConfirmation = { name, button: close, timer: setTimeout(clearDeleteConfirmation, 3500) };
      renderThreadClose(name, close);
      return;
    }

    const restoreFocus = document.activeElement === close;
    deletingThreads.add(key);
    renderThreadClose(name, close);
    try {
      await postJson("/api/thread/delete", { conversationId: id, thread: name });
      drafts.delete(key);
      composerModes.delete(key);
      editingQueue.delete(key);
      pendingQueueEdits.delete(key);
      sending.delete(key);
      stoppingThreads.delete(key);

      if (id === currentConversation) {
        pickerRevision++;
        views.delete(name);
        const tabs = [...picker.children].map((pill) => pill.dataset.thread);
        const index = tabs.indexOf(name);
        if (isViewing(id, name)) {
          choose(tabs[index + 1] ?? tabs[index - 1] ?? null);
          if (!selected) show(null, "No Codex threads in this conversation yet.");
        }
        renderPicker(tabs.filter((tab) => tab !== name).map((tab) => buttons.get(tab).thread));
        if (id === conversationId()) setNotice("");
      }
    } catch (error) {
      if (id === currentConversation && id === conversationId()) {
        delete notice.dataset.requestError;
        setNotice(error.status ? error.message : "Could not delete the Codex thread.");
        if (error.code === "busy") choose(name);
      }
    } finally {
      deletingThreads.delete(key);
      const current = id === currentConversation && buttons.get(name);
      if (current) renderThreadClose(name, current.close);
      if (restoreFocus && id === currentConversation && id === conversationId() && document.activeElement === document.body) {
        (current?.close || buttons.get(selected)?.select)?.focus({ preventScroll: true });
      }
      requestRefresh();
    }
  }

  function renderPicker(threads) {
    const names = new Set(threads.map((thread) => thread.name));
    for (const [name, entry] of buttons) {
      if (!names.has(name)) {
        if (deleteConfirmation?.button === entry.close) clearDeleteConfirmation();
        entry.pill.remove();
        buttons.delete(name);
        views.delete(name);
      }
    }

    let position = picker.firstElementChild;
    for (const thread of threads) {
      const { name, status, turnCount, outcomeUnknown } = thread;
      let entry = buttons.get(name);
      if (!entry) {
        const pill = element("div", "thread");
        pill.dataset.thread = name;
        const select = element("button", "thread-select");
        select.type = "button";
        const close = element("button", "thread-close");
        close.type = "button";
        const dot = element("span", "dot");
        dot.setAttribute("aria-hidden", "true");
        const count = element("span", "thread-count");
        select.append(dot, element("span", "thread-name", name), count);
        select.addEventListener("click", () => {
          choose(name);
          requestRefresh();
        });
        pill.append(select, close);
        entry = { pill, select, close, count, thread };
        close.addEventListener("click", (event) => void closeThread(entry, event));
        buttons.set(name, entry);
      }
      entry.thread = thread;
      const { pill, select, close, count } = entry;
      const countLabel = turnCount + (turnCount === 1 ? " turn" : " turns");
      const description = name + " · " + statusLabel(status) + (outcomeUnknown ? " (outcome unknown)" : "") + " · " + countLabel;
      if (select.title !== description) {
        pill.dataset.status = status;
        count.textContent = turnCount;
        select.setAttribute("aria-label", description);
        select.title = description;
      }
      pill.dataset.active = String(name === selected);
      select.setAttribute("aria-pressed", pill.dataset.active);
      renderThreadClose(name, close);
      if (pill !== position) picker.insertBefore(pill, position);
      position = pill.nextElementSibling;
    }
  }

  function choose(name) {
    if (selected === name) return;
    selected = name;
    for (const [key, { pill, select }] of buttons) {
      pill.dataset.active = String(key === name);
      select.setAttribute("aria-pressed", pill.dataset.active);
    }
    const view = views.get(name) ?? null;
    if (!name) renderHeaderMeta(null);
    show(view, !view && name ? "Loading " + name + "…" : "");
    setContextOpen(false);
    fullAccessAction = null;
    composerPrompt.value = drafts.get(selectedKey()) ?? "";
    const label = name ? "Message " + name + " directly…" : "";
    composerPrompt.placeholder = label;
    composerPrompt.setAttribute("aria-label", label || "Message Codex");
    renderComposer();
    if (name) growComposer();
  }

  function promptContent(turn) {
    const nodes = turn.promptSource === "panel_user" ? [element("div", "prompt-source", "You")] : [];
    const text = turn.prompt ?? (turn.reviewTarget ? "Review " + turn.reviewTarget : "Prompt unavailable.");
    const fullText = text + (turn.promptTruncated ? "\n\n[Prompt truncated in journal]" : "");
    const lines = text.split("\n");
    if (text.length <= 280 && lines.length <= 4) {
      return [...nodes, element("div", "prompt-text", fullText)];
    }
    const details = element("details", "prompt-details");
    details.dataset.detailsKey = "prompt";
    const summary = element("summary");
    summary.append(element("div", "prompt-preview", text.trim()));
    const toggle = element("span", "prompt-toggle");
    toggle.append(
      chevronIcon(),
      element("span", "prompt-toggle-more", "Show full prompt"),
      element("span", "prompt-toggle-less", "Hide full prompt"),
    );
    summary.append(toggle);
    details.append(summary, element("div", "prompt-text", fullText));
    return [...nodes, details];
  }

  function summarizeGroup(items, errors) {
    let commands = 0;
    let fileEdits = 0;
    let thoughts = 0;
    let tools = 0;
    let runningCount = 0;
    let failedCmds = 0;
    for (const item of items) {
      if (item.phase && item.phase !== "completed") runningCount++;
      if (item.kind === "command") {
        commands++;
        if (Number.isInteger(item.exitCode) && item.exitCode !== 0) failedCmds++;
      } else if (item.kind === "file_change") {
        fileEdits += Array.isArray(item.changes) && item.changes.length ? item.changes.length : 1;
      } else if (item.kind === "reasoning") {
        thoughts++;
      } else {
        tools++;
      }
    }
    const parts = [];
    if (commands) parts.push("Ran " + commands + (commands === 1 ? " command" : " commands"));
    if (fileEdits) parts.push("Edited " + fileEdits + (fileEdits === 1 ? " file" : " files"));
    if (thoughts) parts.push(thoughts === 1 ? "Thought" : thoughts + " thoughts");
    if (tools) parts.push("Used " + tools + (tools === 1 ? " tool" : " tools"));
    if (failedCmds) parts.push(failedCmds + " failed");
    if (errors.length) parts.push(errors.length + (errors.length === 1 ? " error" : " errors"));
    if (!parts.length) return runningCount ? "Working…" : "Activity";
    return parts.join(" · ");
  }

  function renderStepItem(item, index) {
    const key = String(item.itemId ?? item.seq ?? index);
    const isRunning = Boolean(item.phase && item.phase !== "completed");

    if (item.kind === "command") {
      const li = element("li", "step");
      const summaryText = formatCommandSummary(item.command, 86);
      const unwrapped = unwrapShellCommand(item.command);
      const hasOutput = typeof item.outputPreview === "string" && item.outputPreview.trim().length > 0;
      const isLongCmd = unwrapped.includes("\n") || unwrapped.length > 86;

      if (hasOutput || isLongCmd) {
        const details = element("details", "step-fold");
        details.dataset.detailsKey = "cmd-" + key;
        const summary = element("summary", "step-summary");
        summary.append(chevronIcon(), element("code", "step-cmd-inline", summaryText));
        if (isRunning) {
          summary.append(element("span", "step-badge step-badge-live", "running"));
        } else if (Number.isInteger(item.exitCode) && item.exitCode !== 0) {
          summary.append(element("span", "step-badge step-badge-err", "exit " + item.exitCode));
        }
        details.append(summary);

        const body = element("div", "step-body");
        if (isLongCmd) {
          const cmdPre = element("pre", "step-cmd-full", unwrapped);
          cmdPre.tabIndex = 0;
          body.append(cmdPre);
        }
        if (hasOutput) {
          const outPre = element("pre", "step-cmd-out", line(item.outputPreview, 4096));
          outPre.dataset.scrollKey = "out-" + key;
          outPre.tabIndex = 0;
          body.append(outPre);
        }
        details.append(body);
        li.append(details);
      } else {
        const row = element("div", "step-flat");
        row.append(element("span", "step-bullet", "›"), element("code", "step-cmd-inline", summaryText));
        if (isRunning) {
          row.append(element("span", "step-badge step-badge-live", "running"));
        } else if (Number.isInteger(item.exitCode) && item.exitCode !== 0) {
          row.append(element("span", "step-badge step-badge-err", "exit " + item.exitCode));
        }
        li.append(row);
      }
      return li;
    }

    if (item.kind === "file_change") {
      const li = element("li", "step");
      const changes = Array.isArray(item.changes) ? item.changes : [];
      if (changes.length) {
        const ul = element("ul", "step-changes");
        for (const change of changes) {
          const entry = element("li");
          const kind = typeof change.kind === "string" ? change.kind.slice(0, 1).toUpperCase() : "M";
          entry.append(
            element("span", "file-kind", kind),
            element("code", "file-path", change.path || "file"),
          );
          ul.append(entry);
        }
        li.append(ul);
      } else {
        li.append(element("div", "step-flat", "Edited files"));
      }
      return li;
    }

    if (item.kind === "reasoning") {
      const li = element("li", "step");
      const text = typeof item.text === "string" ? item.text.trim() : "";
      if (!text) {
        li.append(element("div", "step-flat step-thought-title", "Thought"));
        return li;
      }
      const first = line(text.replace(/\s+/g, " "), 84);
      const details = element("details", "step-fold");
      details.dataset.detailsKey = "reason-" + key;
      const summary = element("summary", "step-summary");
      summary.append(chevronIcon(), element("span", "step-thought-title", "Thought · " + first));
      const body = element("div", "step-thought-body", text);
      details.append(summary, body);
      li.append(details);
      return li;
    }

    const li = element("li", "step");
    const row = element("div", "step-flat");
    row.append(
      element("span", "step-bullet", "•"),
      element("span", "step-title", typeof item.name === "string" && item.name ? item.name : "Tool"),
    );
    if (isRunning) row.append(element("span", "step-badge step-badge-live", "running"));
    li.append(row);
    return li;
  }

  function liveStatusText(latestItem) {
    if (!latestItem) return "Thinking…";
    const active = latestItem.phase && latestItem.phase !== "completed";
    if (!active) return "Thinking…";
    if (latestItem.kind === "command") return "Running · " + formatCommandSummary(latestItem.command, 72);
    if (latestItem.kind === "file_change") return "Editing files…";
    if (latestItem.kind === "reasoning") return "Thinking…";
    if (latestItem.kind === "agent_message") return "Writing update…";
    return "Running · " + (latestItem.name || "tool");
  }

  function activityContent(turn) {
    const segments = buildTimelineSegments(turn.activity, turn.errors, turn.reply);
    const children = [];

    for (const seg of segments) {
      if (seg.type === "message") {
        const msg = element("div", "narration");
        msg.innerHTML = renderMarkdown(seg.item.text);
        children.push(msg);
      } else if (seg.type === "steer") {
        const bubble = element("div", "steer-bubble");
        bubble.append(
          element("div", "prompt-source", "You · Steered"),
          element("div", "prompt-text", seg.item.text),
        );
        children.push(bubble);
      } else {
        const details = element("details", "activity-fold");
        details.dataset.detailsKey = seg.key;
        const summary = element("summary");
        summary.append(chevronIcon(), element("span", "", summarizeGroup(seg.items, seg.errors)));

        const steps = element("ol", "steps");
        for (let i = 0; i < seg.items.length; i++) {
          steps.append(renderStepItem(seg.items[i], i));
        }
        for (const error of seg.errors) {
          steps.append(element("li", "step step-error", error));
        }
        details.append(summary, steps);
        children.push(details);
      }
    }

    if (turn.status === "running") {
      const row = element("p", "progress");
      row.dataset.status = "running";
      const startedMs = Date.parse(turn.startedAt || "");
      const elapsedLabel = Number.isFinite(startedMs) ? duration(Math.max(0, Date.now() - startedMs)) : "";
      const statusText = liveStatusText(turn.latestItem);
      const label = elapsedLabel ? statusText + " · " + elapsedLabel : statusText;
      row.append(element("span", "dot"), element("span", "progress-text", label));
      children.push(row);
    }

    return children;
  }

  function duration(ms) {
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "";
    if (ms < 1000) return ms + "ms";
    if (ms < 60_000) return (ms / 1000).toFixed(1) + "s";
    const seconds = Math.round(ms / 1000);
    return Math.floor(seconds / 60) + "m " + seconds % 60 + "s";
  }

  function footerContent(thread, turn) {
    const bar = element("div", "footer-bar");
    const meta = element("div", "footer-meta");

    const status = element("span", "footer-status", statusLabel(turn.status));
    status.dataset.status = turn.status;
    meta.append(status);

    const metaParts = [];
    if (turn.outcomeUnknown) metaParts.push("Outcome unknown");
    if (turn.mode) metaParts.push(turn.mode);
    const elapsed = duration(turn.durationMs);
    if (elapsed) metaParts.push(elapsed);
    for (const part of metaParts) {
      meta.append(element("span", "footer-sep", "·"), element("span", "", part));
    }

    const actions = element("div", "footer-actions");
    if (turn.reply) {
      actions.append(ghostButton("Copy", turn.reply, "Copy Codex reply", "Reply"));
    }
    if (turn.runId) {
      const hint = 'Resume the named Codex thread "' + thread + '" in this Antigravity conversation (run ID ' + turn.runId + ").";
      actions.append(ghostButton("Follow-up", hint, "Copy resume hint for parent chat", "Follow-up hint"));
    }

    const details = element("details", "turn-details");
    details.dataset.detailsKey = "turn-details";
    const fields = element("dl");
    const usage = turn.usage;
    const tokenCounts = usage && [usage.inputTokens, usage.cachedInputTokens, usage.outputTokens]
      .map((value) => typeof value === "number" ? value.toLocaleString() : "—").join(" / ");
    for (const [name, value] of [
      ["Model", turn.model],
      ["Effort", turn.effort],
      ["Tokens (in / cached / out)", tokenCounts],
      ["Session ID", turn.sessionId],
      ["Run ID", turn.runId],
      ["Exit code", turn.exitCode],
      ["Signal", turn.signal],
      ["Error", turn.error],
      ["Journal error", turn.journalError],
    ]) {
      if (value !== null && value !== undefined && value !== "") {
        fields.append(element("dt", "", name), element("dd", "", value));
      }
    }

    bar.append(meta, actions);
    const nodes = [bar];
    if (fields.childElementCount) {
      const summary = element("summary");
      summary.append(chevronIcon(), element("span", "", "Details"));
      details.append(summary, fields);
      nodes.push(details);
    }
    return nodes;
  }

  function updateSection(section, value, content) {
    const fingerprint = JSON.stringify(value);
    if (section.fingerprint === fingerprint) return;
    section.fingerprint = fingerprint;

    if (!section.openKeys) section.openKeys = new Set();
    for (const details of section.querySelectorAll("details[data-details-key]")) {
      const key = details.dataset.detailsKey;
      if (details.open) section.openKeys.add(key);
      else section.openKeys.delete(key);
    }

    const focused = document.activeElement;
    const controls = "button, summary, pre[tabindex]";
    const focusIndex = [...section.querySelectorAll(controls)].indexOf(focused);
    const scrolls = new Map([...section.querySelectorAll("[data-scroll-key]")]
      .map((node) => [node.dataset.scrollKey, [node.scrollTop, node.scrollLeft]]));

    section.replaceChildren(...content());

    for (const details of section.querySelectorAll("details[data-details-key]")) {
      details.open = section.openKeys.has(details.dataset.detailsKey);
    }
    section.hidden = !section.childNodes.length;
    for (const node of section.querySelectorAll("[data-scroll-key]")) {
      const position = scrolls.get(node.dataset.scrollKey);
      if (position) [node.scrollTop, node.scrollLeft] = position;
    }
    if (focusIndex >= 0) section.querySelectorAll(controls)[focusIndex]?.focus({ preventScroll: true });
  }

  function renderThread(thread) {
    renderHeaderMeta(thread);
    let view = views.get(thread.name);
    if (!view) {
      view = { root: element("div", "transcript"), turns: new Map(), scrollTop: 0 };
      views.set(thread.name, view);
    }
    view.thread = thread;
    renderComposer();
    const wasNearBottom = view === visibleView &&
      viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop < 48;
    const portTop = viewport.getBoundingClientRect().top;
    const anchor = view === visibleView && [...view.root.querySelectorAll("[data-scroll-anchor]:not([hidden])")]
      .find((section) => section.getBoundingClientRect().bottom > portTop);
    const anchorOffset = anchor ? anchor.getBoundingClientRect().top - portTop : 0;
    const scrollTop = viewport.scrollTop;

    const keys = new Set(thread.turns.map((turn) => turn.key));
    for (const [key, row] of view.turns) {
      if (!keys.has(key)) {
        row.article.remove();
        view.turns.delete(key);
      }
    }
    let position = view.root.firstElementChild;
    for (const turn of thread.turns) {
      let row = view.turns.get(turn.key);
      if (!row) {
        row = {
          article: element("article", "turn"),
          prompt: element("section", "prompt"),
          timeline: element("section", "timeline"),
          reply: element("section", "reply"),
          footer: element("footer", "turn-footer"),
        };
        row.timeline.setAttribute("aria-label", "Codex activity");
        for (const section of [row.prompt, row.timeline, row.reply, row.footer]) {
          section.dataset.scrollAnchor = "";
          row.article.append(section);
        }
        view.turns.set(turn.key, row);
      }
      row.article.setAttribute("aria-label", "Turn " + (turn.turnIndex + 1));
      updateSection(row.prompt, [turn.prompt, turn.promptTruncated, turn.reviewTarget, turn.promptSource], () => {
        row.prompt.dataset.source = turn.promptSource ?? "";
        row.prompt.setAttribute("aria-label", turn.promptSource === "panel_user" ? "Your direct message" : "Parent to Codex prompt");
        return promptContent(turn);
      });
      const runningTick = turn.status === "running" && turn.startedAt
        ? Math.floor(Math.max(0, Date.now() - (Date.parse(turn.startedAt) || Date.now())) / 1000) : null;
      updateSection(row.timeline, [turn.status, turn.activity, turn.latestItem, turn.errors, turn.reply, runningTick],
        () => activityContent(turn));
      updateReply(row.reply, turn);
      updateSection(row.footer, [turn.status, turn.outcomeUnknown, turn.durationMs, turn.mode, turn.sessionId, turn.runId,
        turn.usage, turn.model, turn.effort, turn.exitCode, turn.signal, turn.error, turn.journalError, Boolean(turn.reply)],
        () => footerContent(thread.name, turn));
      if (row.article !== position) view.root.insertBefore(row.article, position);
      position = row.article.nextElementSibling;
    }
    show(view, thread.turns.length ? "" : "No turns in this thread yet.");
    if (wasNearBottom && thread.status === "running") {
      viewport.scrollTop = viewport.scrollHeight;
    } else if (anchor && anchor.isConnected && !anchor.hidden) {
      viewport.scrollTop = scrollTop + anchor.getBoundingClientRect().top - portTop - anchorOffset;
    }
  }

  function requestRefresh() {
    clearTimeout(timer);
    if (document.hidden) return;
    if (polling) refreshPending = true;
    else void poll();
  }

  async function poll() {
    const id = conversationId();
    if (id !== currentConversation) {
      clearDeleteConfirmation();
      currentConversation = id;
      choose(null);
      renderPicker([]);
      renderHeaderMeta(null);
      views.clear();
      delete notice.dataset.requestError;
      setNotice("");
    }
    if (!id) {
      show(null, "Open an Antigravity conversation to view its Codex threads.");
      timer = setTimeout(requestRefresh, 1000);
      return;
    }

    polling = true;
    const revision = pickerRevision;
    let running = false;
    try {
      const { threads, models } = await postJson("/api/threads", { conversationId: id });
      if (document.hidden || id !== conversationId() || revision !== pickerRevision) return;
      if (Array.isArray(models) && models.length) availableModels = models;
      running = threads.some(threadBusy);
      if (!threads.some((thread) => thread.name === selected)) choose(threads[0]?.name ?? null);
      renderPicker(threads);
      const name = selected;
      if (name) {
        const { thread } = await postJson("/api/thread", { conversationId: id, thread: name });
        if (document.hidden || !isViewing(id, name) || revision !== pickerRevision) return;
        if (thread) {
          running ||= Boolean(thread.busy);
          renderThread(thread);
        } else {
          const view = views.get(name);
          if (view) view.thread = null;
          renderComposer();
          renderHeaderMeta(null);
          show(null, "This Codex thread is no longer available.");
        }
      } else {
        renderHeaderMeta(null);
        show(null, "No Codex threads in this conversation yet.");
      }
      if (notice.dataset.requestError) {
        delete notice.dataset.requestError;
        setNotice("");
      }
    } catch {
      if (!document.hidden && id === conversationId()) {
        notice.dataset.requestError = "true";
        setNotice("Could not refresh Codex threads. Retrying…");
        if (!visibleView) show(null, "Waiting for Codex threads…");
      }
    } finally {
      polling = false;
      if (refreshPending) {
        refreshPending = false;
        requestRefresh();
      } else if (!document.hidden) {
        timer = setTimeout(requestRefresh, running ? 1000 : 3500);
      }
    }
  }

  document.addEventListener("visibilitychange", requestRefresh);
  requestRefresh();
}

if (typeof document !== "undefined") startPane();
