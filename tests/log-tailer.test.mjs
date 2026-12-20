import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LogTailer } from "../scripts/log-tailer.mjs";

test("LogTailer parses real Antigravity 2.42.0 lines without false retries on http_helpers SSE bursts", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sw-log-"));
  const logPath = path.join(dir, "language_server.log");
  const lines = [
    'ERROR: logging before google.Init: I1220 09:33:42.569366   20141 latency_breakdown.go:168] SEND_USER_CASCADE_MESSAGE_LATENCY latency breakdown: map[active_user_state_latency_ms:0 blocking:false cascade_id:4eb01832-1b86-485c-b2f8-1bdb60ea4f02]',
    'ERROR: logging before google.Init: I1220 09:33:47.250834   20477 http_helpers.go:844] URL: https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse Trace: 0x441bf7f62c53e11f ResponseID: ezAna5b7',
    'ERROR: logging before google.Init: I1220 09:33:49.662716   20477 http_helpers.go:844] URL: https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse Trace: 0x2842b5d081919e23 ResponseID: ezAna8CW',
    'ERROR: logging before google.Init: I1220 09:33:55.100000   20477 http_helpers.go:844] URL: https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse Trace: 0x3333333333333333 ResponseID: ezAna999',
    'ERROR: logging before google.Init: W1220 09:30:48.413055   15165 cache.go:272] Cache(availableModels): Singleflight refresh failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels": EOF',
    'ERROR: logging before google.Init: I1220 09:44:16.875881   44438 machine_generate.go:599] Run: attempt 1 failed (request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": EOF), retrying in 4s',
    'ERROR: logging before google.Init: I1220 09:45:02.806389   26889 machine_generate.go:599] Run: attempt 1 failed (request failed: stream idle timeout (5m0s): context deadline exceeded), retrying in 4s',
    'ERROR: logging before google.Init: I1220 09:35:05.776224   24564 rpcs_backend.go:1081] CancelCascadeInvocation requested: cascade_id="a4505d92-10c2-48f9-8c70-10774a9f4925" kill_background_tasks=false',
  ];
  fs.writeFileSync(logPath, lines.join("\n") + "\n", "utf8");

  const tailer = new LogTailer({ logPath });
  const r1 = tailer.poll();

  const retries = r1.recentEvents.filter((e) => e.kind === "stream_retry");
  const sses = r1.recentEvents.filter((e) => e.kind === "sse_request");
  const warns = r1.recentEvents.filter((e) => e.kind === "network_warning");
  assert.equal(sses.length, 3);
  assert.equal(retries.length, 2);
  assert.equal(retries[0].attempt, 1);
  assert.equal(retries[0].isIdleTimeout, false);
  assert.equal(retries[1].attempt, 1);
  assert.equal(retries[1].isIdleTimeout, true);
  assert.equal(warns.length, 1);
  assert.ok(r1.cascadeSignals.get("4eb01832-1b86-485c-b2f8-1bdb60ea4f02")?.lastUserMsgAt);
  assert.ok(r1.cascadeSignals.get("a4505d92-10c2-48f9-8c70-10774a9f4925")?.lastCancelAt);

  // Second poll with no new data produces no newEvents
  const r2 = tailer.poll();
  assert.equal(r2.newEvents.length, 0);

  // Truncate/recreate log (Antigravity restart) resets offset cleanly
  fs.writeFileSync(
    logPath,
    'ERROR: logging before google.Init: I1220 09:50:01.000000 10001 machine_generate.go:599] Run: attempt 2 failed (request failed: wsasend: An existing connection was forcibly closed), retrying in 8s\n',
    "utf8",
  );
  const r3 = tailer.poll();
  assert.equal(r3.newEvents.length, 1);
  assert.equal(r3.newEvents[0].kind, "stream_retry");
  assert.equal(r3.newEvents[0].attempt, 2);

  fs.rmSync(dir, { recursive: true, force: true });
});
