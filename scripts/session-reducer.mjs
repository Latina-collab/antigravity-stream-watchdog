import fs from "node:fs";
import path from "node:path";

export function sanitizeUserText(raw, conversationId = "", isSubagent = false) {
  const shortId = String(conversationId || "unknown").slice(0, 8);
  const fallback = isSubagent ? `子任务 (${shortId})` : `会话 (${shortId})`;
  if (typeof raw !== "string" || !raw.trim()) return fallback;

  let text = raw;
  // Prefer inner content of <USER_REQUEST> when present
  const userReqMatch = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (userReqMatch) {
    text = userReqMatch[1];
  } else {
    text = text
      .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, " ")
      .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, " ")
      .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, " ")
      .replace(/<\/?[A-Z_]+>/g, " ");
  }

  text = text
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!text) return fallback;
  return text.length > 96 ? text.slice(0, 93) + "..." : text;
}

export function parseJsonlSafe(text) {
  if (typeof text !== "string" || !text) return [];
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") rows.push(parsed);
    } catch {
      // Skip partial or malformed lines cleanly
    }
  }
  return rows;
}

export function reduceSessionEvents(events, conversationId) {
  const activeToolsMap = new Map();
  let phase = "idle";
  let invocationNum = 0;
  let modelName = "";
  let rawUserInput = "";
  let transcriptPath = "";
  let cwd = "";
  let rootConversationId = "";
  let thinkingStartedAt = null;
  let phaseChangedAt = null;
  let lastEventAt = null;
  let lastError = "";
  let terminationReason = "";

  for (const ev of events || []) {
    if (!ev || typeof ev !== "object") continue;
    const ts = Number.isFinite(ev.ts) ? ev.ts : Date.now();
    lastEventAt = ts;

    if (ev.modelName) modelName = String(ev.modelName);
    if (ev.lastUserInput) rawUserInput = String(ev.lastUserInput);
    if (ev.transcriptPath) transcriptPath = String(ev.transcriptPath);
    if (ev.cwd) cwd = String(ev.cwd);
    if (ev.rootConversationId) rootConversationId = String(ev.rootConversationId);

    const name = String(ev.event || "");
    if (name === "SessionStart") {
      activeToolsMap.clear();
      phase = "idle";
      phaseChangedAt = ts;
      lastError = "";
      terminationReason = "";
    } else if (name === "PreInvocation") {
      activeToolsMap.clear();
      phase = "thinking";
      if (Number.isInteger(ev.invocationNum)) invocationNum = ev.invocationNum;
      thinkingStartedAt = ts;
      phaseChangedAt = ts;
      lastError = "";
      terminationReason = "";
    } else if (name === "PreToolUse") {
      const toolName = String(ev.toolName || "unknown");
      const toolId = String(ev.toolId || `${toolName}:${ts}`);
      activeToolsMap.set(toolId, { id: toolId, name: toolName, startedAt: ts });
      const hasAsk = [...activeToolsMap.values()].some((t) => t.name === "ask_question");
      phase = hasAsk ? "waiting_user" : "tool";
      phaseChangedAt = ts;
    } else if (name === "PostToolUse") {
      const toolId = ev.toolId ? String(ev.toolId) : "";
      if (toolId && activeToolsMap.has(toolId)) {
        activeToolsMap.delete(toolId);
      } else if (ev.toolName) {
        for (const [k, v] of activeToolsMap.entries()) {
          if (v.name === ev.toolName) {
            activeToolsMap.delete(k);
            break;
          }
        }
      }
      if (activeToolsMap.size === 0) {
        phase = "post_tool";
      } else {
        const hasAsk = [...activeToolsMap.values()].some((t) => t.name === "ask_question");
        phase = hasAsk ? "waiting_user" : "tool";
      }
      phaseChangedAt = ts;
    } else if (name === "PostInvocation") {
      if (activeToolsMap.size === 0) {
        phase = "between_turns";
        phaseChangedAt = ts;
      }
    } else if (name === "Stop") {
      activeToolsMap.clear();
      terminationReason = String(ev.terminationReason || "NO_TOOL_CALL");
      lastError = ev.error ? String(ev.error) : "";
      if (terminationReason === "USER_CANCELED") {
        phase = "canceled";
      } else if (terminationReason === "ERROR" || lastError) {
        phase = "error";
      } else {
        phase = "idle";
      }
      phaseChangedAt = ts;
    }
  }

  const isSubagent = Boolean(rootConversationId && rootConversationId !== conversationId);
  const title = sanitizeUserText(rawUserInput, conversationId, isSubagent);

  return {
    conversationId,
    rootConversationId: rootConversationId || conversationId,
    isSubagent,
    phase,
    invocationNum,
    modelName,
    title,
    transcriptPath,
    cwd,
    thinkingStartedAt,
    phaseChangedAt,
    lastEventAt,
    activeTools: [...activeToolsMap.values()],
    lastError,
    terminationReason,
  };
}

export function loadAllReducedSessions(eventsDir) {
  const map = new Map();
  if (!eventsDir || !fs.existsSync(eventsDir)) return map;
  let files = [];
  try {
    files = fs.readdirSync(eventsDir);
  } catch {
    return map;
  }
  for (const file of files) {
    if (!file.endsWith(".jsonl")) continue;
    const conversationId = file.slice(0, -6);
    if (!conversationId) continue;
    try {
      const text = fs.readFileSync(path.join(eventsDir, file), "utf8");
      const events = parseJsonlSafe(text);
      if (events.length === 0) continue;
      map.set(conversationId, reduceSessionEvents(events, conversationId));
    } catch {
      // Ignore unreadable individual file
    }
  }
  return map;
}

export function pruneEventFiles(eventsDir, { maxAgeMs = 7 * 24 * 3600 * 1000, compactLines = 300, now = Date.now() } = {}) {
  if (!eventsDir || !fs.existsSync(eventsDir)) return;
  let files = [];
  try {
    files = fs.readdirSync(eventsDir);
  } catch {
    return;
  }
  for (const file of files) {
    if (!file.endsWith(".jsonl")) continue;
    const full = path.join(eventsDir, file);
    try {
      const stat = fs.statSync(full);
      if (now - stat.mtimeMs > maxAgeMs) {
        fs.unlinkSync(full);
        continue;
      }
      const text = fs.readFileSync(full, "utf8");
      const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
      if (lines.length > compactLines) {
        const events = parseJsonlSafe(text);
        const last = events[events.length - 1];
        if (last && (last.event === "Stop" || last.event === "SessionStart")) {
          const kept = lines.slice(-50).join("\n") + "\n";
          fs.writeFileSync(full, kept, "utf8");
        }
      }
    } catch {
      // Best-effort maintenance
    }
  }
}
