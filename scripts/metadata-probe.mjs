import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

function unescapePbtxtString(raw) {
  if (!raw) return "";
  const bytes = [];
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "\\" && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (next >= "0" && next <= "7") {
        const oct = raw.slice(i + 1, i + 4).match(/^[0-7]{1,3}/)[0];
        bytes.push(parseInt(oct, 8));
        i += oct.length;
        continue;
      }
      if (next === "n") { bytes.push(0x0a); i++; continue; }
      if (next === "r") { bytes.push(0x0d); i++; continue; }
      if (next === "t") { bytes.push(0x09); i++; continue; }
      if (next === '"' || next === "\\" || next === "'") {
        bytes.push(next.charCodeAt(0));
        i++;
        continue;
      }
    }
    const buf = Buffer.from(ch, "utf8");
    for (const b of buf) bytes.push(b);
  }
  return Buffer.from(bytes).toString("utf8").trim();
}

export function parsePbtxtTitle(text) {
  if (typeof text !== "string" || !text) return "";
  const m = text.match(/(?:^|\s)title\s*:\s*"((?:\\.|[^"\\])*)"/);
  if (!m) return "";
  return unescapePbtxtString(m[1]).replace(/[\x00-\x1f\x7f]+/g, " ").trim();
}

export function extractWorkspaceLabel(workspaceUrisJson) {
  if (typeof workspaceUrisJson !== "string" || !workspaceUrisJson.trim()) return "";
  try {
    const arr = JSON.parse(workspaceUrisJson);
    if (!Array.isArray(arr) || arr.length === 0) return "";
    const first = String(arr[0] || "");
    const decoded = decodeURIComponent(first.replace(/^file:\/+/i, "")).replace(/[\\/]+$/, "");
    const segs = decoded.split(/[\\/]/).filter(Boolean);
    return segs.length ? segs[segs.length - 1] : "";
  } catch {
    return "";
  }
}

function parseSqlTimestamp(val) {
  if (typeof val !== "string" || !val || val.startsWith("0001-01-01")) return null;
  // Convert "2026-12-20 02:11:15.6676463+00:00" -> ISO 8601 Date.parse compatible
  const iso = val.trim().replace(" ", "T").replace(/(\.\d{3})\d+/, "$1");
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

export function readAnnotationTitle(annotationsDir, conversationId) {
  if (!annotationsDir || !conversationId) return "";
  const p = path.join(annotationsDir, `${conversationId}.pbtxt`);
  try {
    if (!fs.existsSync(p)) return "";
    return parsePbtxtTitle(fs.readFileSync(p, "utf8"));
  } catch {
    return "";
  }
}

export function readConversationSummaries({ summariesDbPath, annotationsDir = "", limit = 60 } = {}) {
  const map = new Map();
  if (!summariesDbPath || !fs.existsSync(summariesDbPath)) return map;

  let db;
  try {
    db = new DatabaseSync(summariesDbPath, { readOnly: true, timeout: 500 });
    const rows = db
      .prepare(
        `SELECT conversation_id, title, preview, status, workspace_uris,
                parent_conversation_id, nesting_depth, last_modified_time, last_user_input_time
         FROM conversation_summaries
         WHERE status = 'CASCADE_RUN_STATUS_RUNNING'
         UNION
         SELECT conversation_id, title, preview, status, workspace_uris,
                parent_conversation_id, nesting_depth, last_modified_time, last_user_input_time
         FROM (
           SELECT conversation_id, title, preview, status, workspace_uris,
                  parent_conversation_id, nesting_depth, last_modified_time, last_user_input_time
           FROM conversation_summaries
           ORDER BY last_modified_time DESC
           LIMIT ?
         )`,
      )
      .all(limit);

    for (const r of rows) {
      const cid = String(r.conversation_id || "").trim();
      if (!cid) continue;
      const annTitle = readAnnotationTitle(annotationsDir, cid);
      const dbTitle = typeof r.title === "string" ? r.title.trim() : "";
      const preview = typeof r.preview === "string" ? r.preview.trim() : "";
      const parentConversationId = typeof r.parent_conversation_id === "string" ? r.parent_conversation_id.trim() : "";
      const status = typeof r.status === "string" ? r.status.trim() : "";
      const isRunning = status === "CASCADE_RUN_STATUS_RUNNING";
      const isIdle = status === "CASCADE_RUN_STATUS_IDLE";

      map.set(cid, {
        conversationId: cid,
        title: annTitle || dbTitle || preview || "",
        preview,
        status,
        isRunning,
        isIdle,
        workspaceLabel: extractWorkspaceLabel(r.workspace_uris),
        parentConversationId,
        isSubagent: Boolean(parentConversationId || Number(r.nesting_depth) > 0),
        lastModifiedAt: parseSqlTimestamp(r.last_modified_time),
        lastUserInputAt: parseSqlTimestamp(r.last_user_input_time),
      });
    }
  } catch {
    // Gracefully return partial/empty map if DB is busy or unavailable
  } finally {
    if (db) {
      try {
        db.close();
      } catch {}
    }
  }

  return map;
}
