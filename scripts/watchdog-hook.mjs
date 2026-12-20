import fs from "node:fs";
import path from "node:path";
import { resolvePaths } from "./config.mjs";

const cliEvent = process.argv[2] || "";

function emitFailOpen(eventName) {
  if (eventName === "PreToolUse") {
    process.stdout.write('{"decision":"allow"}\n');
  } else {
    process.stdout.write("{}\n");
  }
}

async function readStdinJson() {
  if (process.stdin.isTTY) return null;
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function safeConversationFilename(id) {
  const clean = String(id || "").replace(/[^a-zA-Z0-9._-]/g, "");
  return clean || "unknown";
}

function truncateText(val, maxLen = 200) {
  if (typeof val !== "string") return "";
  return val.length > maxLen ? val.slice(0, maxLen) : val;
}

async function main() {
  const payload = await readStdinJson();
  const eventName = cliEvent || payload?.hookEventName || "";

  if (payload && payload.conversationId) {
    const { eventsDir } = resolvePaths();
    fs.mkdirSync(eventsDir, { recursive: true });
    const record = {
      ts: Date.now(),
      event: eventName,
      conversationId: String(payload.conversationId),
      rootConversationId: process.env.ANTIGRAVITY_ROOT_CONVERSATION_ID || "",
      modelName: typeof payload.modelName === "string" ? payload.modelName : "",
      invocationNum: Number.isInteger(payload.invocationNum) ? payload.invocationNum : undefined,
      initialNumSteps: Number.isInteger(payload.initialNumSteps) ? payload.initialNumSteps : undefined,
      lastUserInput: truncateText(payload.lastUserInput, 260),
      transcriptPath: typeof payload.transcriptPath === "string" ? payload.transcriptPath : "",
      cwd: typeof payload.cwd === "string" ? payload.cwd : "",
      toolId: payload.toolCall?.id ? String(payload.toolCall.id) : undefined,
      toolName: payload.toolCall?.name ? String(payload.toolCall.name) : undefined,
      terminationReason: typeof payload.terminationReason === "string" ? payload.terminationReason : undefined,
      error: truncateText(payload.error, 300) || undefined,
    };
    const file = path.join(eventsDir, `${safeConversationFilename(payload.conversationId)}.jsonl`);
    fs.appendFileSync(file, JSON.stringify(record) + "\n", "utf8");
  }

  emitFailOpen(eventName);
}

main().catch(() => {
  emitFailOpen(cliEvent);
  process.exit(0);
});
