import fs from "node:fs";
import path from "node:path";
import { sanitizeUserText } from "./session-reducer.mjs";

const TAIL_BYTES = 48 * 1024;
const HEAD_BYTES = 12 * 1024;

function safeStat(filePath) {
  if (!filePath) return null;
  try {
    return fs.statSync(filePath);
  } catch {
    return null;
  }
}

function readTailText(filePath, maxBytes = TAIL_BYTES) {
  let fd;
  try {
    const stat = fs.statSync(filePath);
    const size = stat.size;
    if (size <= 0) return { text: "", mtimeMs: stat.mtimeMs, truncated: false };
    const start = Math.max(0, size - maxBytes);
    const length = size - start;
    const buf = Buffer.allocUnsafe(length);
    fd = fs.openSync(filePath, "r");
    const bytesRead = fs.readSync(fd, buf, 0, length, start);
    return {
      text: buf.subarray(0, bytesRead).toString("utf8"),
      mtimeMs: stat.mtimeMs,
      truncated: start > 0,
    };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function readHeadText(filePath, maxBytes = HEAD_BYTES) {
  let fd;
  try {
    const stat = fs.statSync(filePath);
    const length = Math.min(stat.size, maxBytes);
    if (length <= 0) return "";
    const buf = Buffer.allocUnsafe(length);
    fd = fs.openSync(filePath, "r");
    const bytesRead = fs.readSync(fd, buf, 0, length, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function parseTranscriptTail(text, truncated) {
  let lines = text.split(/\r?\n/);
  if (truncated && lines.length > 0) {
    // First line may be cut mid-UTF8/JSON when seeking into the middle of a file
    lines = lines.slice(1);
  }
  const rows = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed[0] !== "{") continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") rows.push(parsed);
    } catch {
      // Skip malformed/half-written line
    }
  }
  return rows;
}

function parseErrorAttempt(errorStr) {
  const text = String(errorStr || "");
  const m = text.match(/API error \(attempt (\d+)\):\s*(.+)/i);
  const attempt = m ? Number(m[1]) : 1;
  const message = m ? m[2].trim() : text.trim();
  const isIdleTimeout = /stream idle timeout/i.test(text);
  return { attempt: Number.isFinite(attempt) ? attempt : 1, message, isIdleTimeout };
}

function parseIsoMs(val) {
  if (typeof val !== "string" || !val) return null;
  const ms = Date.parse(val);
  return Number.isFinite(ms) ? ms : null;
}

export function probeSessionDisk({
  conversationId,
  transcriptPath = "",
  conversationsDir = "",
  brainDir = "",
  thinkingStartedAt = null,
  prevWalState = null,
  now = Date.now(),
}) {
  const dbPath = conversationsDir ? path.join(conversationsDir, `${conversationId}.db`) : "";
  const walPath = conversationsDir ? path.join(conversationsDir, `${conversationId}.db-wal`) : "";
  const dbStat = safeStat(dbPath);
  const walStat = safeStat(walPath);

  const walSize = walStat ? walStat.size : 0;
  const walMtimeMs = walStat ? walStat.mtimeMs : null;
  const dbMtimeMs = dbStat ? dbStat.mtimeMs : null;

  let lastDiskProgressAt = prevWalState?.lastDiskProgressAt ?? null;
  const diskLatestMtime = Math.max(walMtimeMs || 0, dbMtimeMs || 0) || null;
  if (prevWalState) {
    const sizeChanged = walSize !== prevWalState.walSize;
    const mtimeChanged = walMtimeMs !== prevWalState.walMtimeMs;
    if (sizeChanged || mtimeChanged) {
      lastDiskProgressAt = now;
    }
  } else if (diskLatestMtime) {
    lastDiskProgressAt = diskLatestMtime;
  }

  const resolvedTranscript =
    transcriptPath ||
    (brainDir ? path.join(brainDir, conversationId, ".system_generated", "logs", "transcript.jsonl") : "");

  const tail = resolvedTranscript ? readTailText(resolvedTranscript) : null;
  const rows = tail ? parseTranscriptTail(tail.text, tail.truncated) : [];

  let contextTokens = null;
  let contextRisk = "normal";
  let lastStepType = null;
  let lastStepStatus = null;
  let lastStepAt = null;
  let lastModel = null;
  let lastUserMessage = "";
  let lastUserMessageAt = null;

  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    if (lastStepType === null) {
      lastStepType = r.type || null;
      lastStepStatus = r.status || null;
      lastStepAt = parseIsoMs(r.created_at);
    }
    if (!lastModel && typeof r.model === "string" && r.model) {
      lastModel = r.model;
    }
    if (!lastUserMessage && r.type === "USER_INPUT" && typeof r.content === "string") {
      const cleaned = sanitizeUserText(r.content, conversationId, false);
      if (cleaned && !cleaned.startsWith("会话 (")) {
        lastUserMessage = cleaned;
        lastUserMessageAt = parseIsoMs(r.created_at);
      }
    }
    if (
      contextTokens === null &&
      (Number.isFinite(r.input_tokens) || Number.isFinite(r.cache_read_tokens))
    ) {
      contextTokens = (Number(r.input_tokens) || 0) + (Number(r.cache_read_tokens) || 0);
      if (contextTokens >= 250000) contextRisk = "high";
      else if (contextTokens >= 180000) contextRisk = "medium";
      else contextRisk = "normal";
    }
    if (contextTokens !== null && lastStepType !== null && lastModel !== null && lastUserMessage) break;
  }

  // If tail didn't include a USER_INPUT (e.g., long tool sequence), check head for initial prompt
  if (!lastUserMessage && resolvedTranscript && tail?.truncated) {
    const headRows = parseTranscriptTail(readHeadText(resolvedTranscript), false);
    for (const r of headRows) {
      if (r.type === "USER_INPUT" && typeof r.content === "string") {
        const cleaned = sanitizeUserText(r.content, conversationId, false);
        if (cleaned && !cleaned.startsWith("会话 (")) {
          lastUserMessage = cleaned;
          lastUserMessageAt = parseIsoMs(r.created_at);
          break;
        }
      }
    }
  }

  let activeApiError = null;
  let recoveredFromError = false;
  let canceledDetectedAt = null;

  const windowStart = Number.isFinite(thinkingStartedAt) ? thinkingStartedAt - 3000 : 0;

  for (const r of rows) {
    const stepMs = parseIsoMs(r.created_at);
    if (windowStart > 0 && stepMs !== null && stepMs < windowStart) continue;

    if (r.type === "ERROR_MESSAGE") {
      const parsed = parseErrorAttempt(r.error);
      const ts = stepMs ?? now;
      if (!activeApiError) {
        activeApiError = {
          maxAttempt: parsed.attempt,
          count: 1,
          isIdleTimeout: parsed.isIdleTimeout,
          message: parsed.message,
          errorCode: Number.isFinite(r.error_code) ? r.error_code : null,
          firstAt: ts,
          lastAt: ts,
          stepIndex: Number.isInteger(r.step_index) ? r.step_index : null,
        };
      } else {
        activeApiError.maxAttempt = Math.max(activeApiError.maxAttempt, parsed.attempt);
        activeApiError.count += 1;
        activeApiError.isIdleTimeout = activeApiError.isIdleTimeout || parsed.isIdleTimeout;
        activeApiError.message = parsed.message;
        activeApiError.errorCode = Number.isFinite(r.error_code) ? r.error_code : activeApiError.errorCode;
        activeApiError.lastAt = ts;
        activeApiError.stepIndex = Number.isInteger(r.step_index) ? r.step_index : activeApiError.stepIndex;
      }
      recoveredFromError = false;
    } else if (
      (r.type === "PLANNER_RESPONSE" && r.status === "DONE") ||
      r.type === "GENERIC" ||
      r.type === "USER_INPUT"
    ) {
      if (activeApiError) {
        activeApiError = null;
        recoveredFromError = true;
      }
    }

    if (r.status === "CANCELED" && stepMs !== null && (!thinkingStartedAt || stepMs >= windowStart)) {
      canceledDetectedAt = stepMs;
    }
  }

  return {
    walSize,
    walMtimeMs,
    dbMtimeMs,
    lastDiskProgressAt,
    transcriptMtimeMs: tail ? tail.mtimeMs : null,
    contextTokens,
    contextRisk,
    lastModel,
    lastUserMessage,
    lastUserMessageAt,
    lastStepType,
    lastStepStatus,
    lastStepAt,
    activeApiError,
    recoveredFromError,
    canceledDetectedAt,
  };
}
