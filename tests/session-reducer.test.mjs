import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
import {
  sanitizeUserText,
  parseJsonlSafe,
  reduceSessionEvents,
} from "../scripts/session-reducer.mjs";

test("sanitizeUserText strips wrapper XML tags and falls back cleanly", () => {
  const raw = "<USER_REQUEST>\n帮我检查断流问题\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime\n</ADDITIONAL_METADATA>";
  assert.equal(sanitizeUserText(raw, "12345678", false), "帮我检查断流问题");
  assert.equal(sanitizeUserText("<SYSTEM_MESSAGE>internal</SYSTEM_MESSAGE>", "abcdef12-0000", true), "子任务 (abcdef12)");
  assert.equal(sanitizeUserText("", "abcdef12-0000", false), "会话 (abcdef12)");
});

test("parseJsonlSafe skips corrupted or partial lines without throwing", () => {
  const rows = parseJsonlSafe('{"a":1}\n{bad json\n\n{"b":2}\n');
  assert.deepEqual(rows, [{ a: 1 }, { b: 2 }]);
});

test("reduceSessionEvents tracks parallel PreToolUse/PostToolUse and ask_question accurately", () => {
  const events = [
    { event: "PreInvocation", ts: 1000, invocationNum: 1, modelName: "gemini-4-neon-xhigh", lastUserInput: "测试并行工具" },
    { event: "PreToolUse", ts: 2000, toolId: "t1", toolName: "read_file" },
    { event: "PreToolUse", ts: 2005, toolId: "t2", toolName: "run_command" },
    { event: "PreToolUse", ts: 2010, toolId: "t3", toolName: "ask_question" },
  ];
  let s = reduceSessionEvents(events, "conv-1");
  assert.equal(s.phase, "waiting_user");
  assert.equal(s.activeTools.length, 3);

  events.push({ event: "PostToolUse", ts: 3000, toolId: "t3", toolName: "ask_question" });
  s = reduceSessionEvents(events, "conv-1");
  assert.equal(s.phase, "tool");
  assert.equal(s.activeTools.length, 2);

  events.push({ event: "PostToolUse", ts: 3500, toolId: "t1", toolName: "read_file" });
  s = reduceSessionEvents(events, "conv-1");
  assert.equal(s.phase, "tool");
  assert.equal(s.activeTools.length, 1);

  events.push({ event: "PostToolUse", ts: 4000, toolId: "t2", toolName: "run_command" });
  s = reduceSessionEvents(events, "conv-1");
  assert.equal(s.phase, "post_tool");
  assert.equal(s.activeTools.length, 0);

  events.push({ event: "PreInvocation", ts: 4100, invocationNum: 2, modelName: "gemini-4-neon-xhigh" });
  s = reduceSessionEvents(events, "conv-1");
  assert.equal(s.phase, "thinking");
  assert.equal(s.invocationNum, 2);
  assert.equal(s.thinkingStartedAt, 4100);

  events.push({ event: "Stop", ts: 5000, terminationReason: "NO_TOOL_CALL" });
  s = reduceSessionEvents(events, "conv-1");
  assert.equal(s.phase, "idle");
});

test("reduceSessionEvents detects subagents and Stop terminal states", () => {
  const s1 = reduceSessionEvents(
    [
      { event: "SessionStart", ts: 100, rootConversationId: "root-1" },
      { event: "PreInvocation", ts: 200, invocationNum: 0, rootConversationId: "root-1" },
    ],
    "sub-1",
  );
  assert.equal(s1.isSubagent, true);
  assert.equal(s1.rootConversationId, "root-1");

  const s2 = reduceSessionEvents(
    [
      { event: "PreInvocation", ts: 200, invocationNum: 0 },
      { event: "Stop", ts: 500, terminationReason: "USER_CANCELED" },
    ],
    "root-1",
  );
  assert.equal(s2.phase, "canceled");

  const s3 = reduceSessionEvents(
    [
      { event: "PreInvocation", ts: 200, invocationNum: 0 },
      { event: "Stop", ts: 500, terminationReason: "ERROR", error: "stream failed" },
    ],
    "root-2",
  );
  assert.equal(s3.phase, "error");
  assert.equal(s3.lastError, "stream failed");
});

test("watchdog-hook.mjs appends event atomically, emits fail-open JSON, and handles malformed stdin", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sw-hook-"));
  const hookScript = path.resolve(__dirname, "..", "scripts", "watchdog-hook.mjs");
  const env = {
    ...process.env,
    STREAM_WATCHDOG_DATA_DIR: dir,
    ANTIGRAVITY_ROOT_CONVERSATION_ID: "root-abc",
  };

  const out1 = execFileSync(process.execPath, [hookScript, "PreToolUse"], {
    input: JSON.stringify({
      conversationId: "sub-xyz",
      hookEventName: "PreToolUse",
      modelName: "gemini-4-neon-xhigh",
      toolCall: { id: "tc-1", name: "run_command" },
    }),
    env,
    encoding: "utf8",
  });
  assert.deepEqual(JSON.parse(out1.trim()), { decision: "allow" });

  // Malformed stdin still fails open cleanly
  const out2 = execFileSync(process.execPath, [hookScript, "PreInvocation"], {
    input: "{not valid json",
    env,
    encoding: "utf8",
  });
  assert.deepEqual(JSON.parse(out2.trim()), {});

  const eventFile = path.join(dir, "events", "sub-xyz.jsonl");
  assert.equal(fs.existsSync(eventFile), true);
  const rows = parseJsonlSafe(fs.readFileSync(eventFile, "utf8"));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].event, "PreToolUse");
  assert.equal(rows[0].toolId, "tc-1");
  assert.equal(rows[0].rootConversationId, "root-abc");
  fs.rmSync(dir, { recursive: true, force: true });
});
