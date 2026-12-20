import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { probeSessionDisk } from "../scripts/disk-probe.mjs";

function makeTempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sw-disk-"));
  const convsDir = path.join(dir, "conversations");
  const brainDir = path.join(dir, "brain");
  fs.mkdirSync(convsDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });
  return { dir, convsDir, brainDir };
}

function writeTranscript(brainDir, cid, lines) {
  const logDir = path.join(brainDir, cid, ".system_generated", "logs");
  fs.mkdirSync(logDir, { recursive: true });
  const trPath = path.join(logDir, "transcript.jsonl");
  fs.writeFileSync(trPath, lines.join("\n") + "\n", "utf8");
  return trPath;
}

test("probeSessionDisk extracts context tokens, risk levels, and active ERROR_MESSAGE attempts", () => {
  const { dir, convsDir, brainDir } = makeTempEnv();
  const cid = "conv-err-1";
  const t0 = Date.parse("2026-12-20T01:44:00Z");

  const trPath = writeTranscript(brainDir, cid, [
    JSON.stringify({
      step_index: 520,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-20T01:43:50Z",
      model: "gemini-4-neon-xhigh",
      input_tokens: 15000,
      cache_read_tokens: 245000,
      output_tokens: 1200,
    }),
    JSON.stringify({
      step_index: 521,
      source: "SYSTEM",
      type: "ERROR_MESSAGE",
      status: "DONE",
      error: 'API error (attempt 1): request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": EOF',
      error_code: 2,
      created_at: "2026-12-20T01:44:16Z",
    }),
    JSON.stringify({
      step_index: 522,
      source: "SYSTEM",
      type: "ERROR_MESSAGE",
      status: "DONE",
      error: 'API error (attempt 2): request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": EOF',
      error_code: 2,
      created_at: "2026-12-20T01:44:21Z",
    }),
  ]);

  const res = probeSessionDisk({
    conversationId: cid,
    transcriptPath: trPath,
    conversationsDir: convsDir,
    brainDir,
    thinkingStartedAt: t0,
  });

  assert.equal(res.contextTokens, 260000);
  assert.equal(res.contextRisk, "high");
  assert.ok(res.activeApiError);
  assert.equal(res.activeApiError.maxAttempt, 2);
  assert.equal(res.activeApiError.count, 2);
  assert.equal(res.activeApiError.isIdleTimeout, false);
  assert.equal(res.activeApiError.errorCode, 2);
  assert.equal(res.recoveredFromError, false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("probeSessionDisk recognizes stream idle timeout and clears error once recovered by newer step", () => {
  const { dir, convsDir, brainDir } = makeTempEnv();
  const cid = "conv-timeout-1";
  const t0 = Date.parse("2026-12-20T01:40:00Z");

  const trPath = writeTranscript(brainDir, cid, [
    JSON.stringify({
      step_index: 266,
      source: "SYSTEM",
      type: "ERROR_MESSAGE",
      status: "DONE",
      error: "API error (attempt 1): request failed: stream idle timeout (5m0s): context deadline exceeded",
      error_code: 4,
      created_at: "2026-12-20T01:45:02Z",
    }),
  ]);

  let res = probeSessionDisk({
    conversationId: cid,
    transcriptPath: trPath,
    conversationsDir: convsDir,
    brainDir,
    thinkingStartedAt: t0,
  });
  assert.ok(res.activeApiError);
  assert.equal(res.activeApiError.isIdleTimeout, true);
  assert.equal(res.activeApiError.maxAttempt, 1);

  // Append recovery step
  fs.appendFileSync(
    trPath,
    JSON.stringify({
      step_index: 267,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-20T01:45:12Z",
      input_tokens: 10000,
      cache_read_tokens: 185000,
    }) + "\n",
    "utf8",
  );

  res = probeSessionDisk({
    conversationId: cid,
    transcriptPath: trPath,
    conversationsDir: convsDir,
    brainDir,
    thinkingStartedAt: t0,
  });
  assert.equal(res.activeApiError, null);
  assert.equal(res.recoveredFromError, true);
  assert.equal(res.contextTokens, 195000);
  assert.equal(res.contextRisk, "medium");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("probeSessionDisk skips truncated first line in large tail read, tracks WAL growth, and detects CANCELED", () => {
  const { dir, convsDir, brainDir } = makeTempEnv();
  const cid = "conv-large-1";
  const t0 = Date.parse("2026-12-20T01:29:40Z");

  // Pad > 60KB so tail 48KB cuts into the middle of a line
  const filler = JSON.stringify({ step_index: 1, type: "GENERIC", status: "DONE", content: "x".repeat(60000) });
  const canceled = JSON.stringify({
    step_index: 239,
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    status: "CANCELED",
    created_at: "2026-12-20T01:29:45Z",
    input_tokens: 3000,
    cache_read_tokens: 50000,
  });
  const trPath = writeTranscript(brainDir, cid, [filler, canceled]);

  const walPath = path.join(convsDir, `${cid}.db-wal`);
  fs.writeFileSync(walPath, "a".repeat(1024));
  const res1 = probeSessionDisk({
    conversationId: cid,
    transcriptPath: trPath,
    conversationsDir: convsDir,
    brainDir,
    thinkingStartedAt: t0,
  });
  assert.equal(res1.contextTokens, 53000);
  assert.equal(res1.contextRisk, "normal");
  assert.ok(res1.canceledDetectedAt);

  fs.appendFileSync(walPath, "b".repeat(2048));
  const res2 = probeSessionDisk({
    conversationId: cid,
    transcriptPath: trPath,
    conversationsDir: convsDir,
    brainDir,
    thinkingStartedAt: t0,
    prevWalState: { walSize: res1.walSize, walMtimeMs: res1.walMtimeMs, lastDiskProgressAt: t0 },
    now: t0 + 15000,
  });
  assert.equal(res2.walSize, 3072);
  assert.equal(res2.lastDiskProgressAt, t0 + 15000);
  fs.rmSync(dir, { recursive: true, force: true });
});
