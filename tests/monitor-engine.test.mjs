import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MonitorEngine } from "../scripts/monitor-engine.mjs";

function makeFixtureEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sw-engine-"));
  const dataDir = path.join(dir, "data");
  const eventsDir = path.join(dataDir, "events");
  const convsDir = path.join(dir, "conversations");
  const brainDir = path.join(dir, "brain");
  const logPath = path.join(dir, "language_server.log");
  const configPath = path.join(dir, "config.json");
  fs.mkdirSync(eventsDir, { recursive: true });
  fs.mkdirSync(convsDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });
  fs.writeFileSync(logPath, "", "utf8");
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      warnThresholdSec: 60,
      stallThresholdSec: 120,
      retryBurstCount: 2,
      transientRetryGraceSec: 30,
      alertCooldownSec: 60,
      toastEnabled: true,
      soundEnabled: true,
      muted: false,
      alertOnSubagents: false,
      proxy: { portProbeEnabled: true, host: "127.0.0.1", port: 7897, controllerEnabled: false },
      paths: { languageServerLog: logPath, conversationsDir: convsDir, brainDir },
    }),
    "utf8",
  );
  return { dir, dataDir, eventsDir, convsDir, brainDir, logPath, configPath };
}

function appendHookEvent(eventsDir, cid, ev) {
  fs.appendFileSync(path.join(eventsDir, `${cid}.jsonl`), JSON.stringify({ conversationId: cid, ...ev }) + "\n", "utf8");
}

function writeTranscript(brainDir, cid, rows) {
  const p = path.join(brainDir, cid, ".system_generated", "logs");
  fs.mkdirSync(p, { recursive: true });
  fs.writeFileSync(path.join(p, "transcript.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
}

function makeFakeProxy(status) {
  let cur = status;
  return {
    set(next) {
      cur = next;
    },
    async poll() {
      return cur;
    },
    async testController() {
      return { portCheck: cur.portCheck, controller: { reachable: cur.controller?.connected || false } };
    },
  };
}

test("MonitorEngine enforces 60s warn -> 120s one-shot stall -> escalation to disconnected without duplicate spam", async () => {
  const env = makeFixtureEnv();
  const toasts = [];
  let now = Date.parse("2026-12-20T02:00:00Z");

  appendHookEvent(env.eventsDir, "c1", {
    event: "PreInvocation",
    ts: now,
    invocationNum: 1,
    modelName: "gemini-4-neon-xhigh",
    lastUserInput: "分析电路噪声",
  });

  const engine = new MonitorEngine({
    configPath: env.configPath,
    dataDir: env.dataDir,
    nowFn: () => now,
    conversationServiceFetcher: async () => null,
    proxyProbe: makeFakeProxy({
      portCheck: { reachable: true, latencyMs: 1, checkedAt: now },
      controller: { enabled: false, connected: false, activeStreamCount: 0, totalDownloadRateBps: 0, connections: [] },
    }),
    notifier: {
      send: (alert) => toasts.push(alert),
      isLeader: () => true,
      release: () => {},
    },
  });

  // t + 30s -> thinking, 0 toasts
  now += 30_000;
  let snap = await engine.tick();
  assert.equal(snap.activeSessions[0].health, "thinking");
  assert.equal(toasts.length, 0);

  // t + 70s -> slow_thinking (yellow), still 0 toasts
  now += 40_000;
  snap = await engine.tick();
  assert.equal(snap.activeSessions[0].health, "slow_thinking");
  assert.equal(toasts.length, 0);

  // t + 125s -> stalled (orange), 1 toast
  now += 55_000;
  snap = await engine.tick();
  assert.equal(snap.activeSessions[0].health, "stalled");
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].level, "stalled");

  // t + 140s -> still stalled in same invocation, NO duplicate toast
  now += 15_000;
  snap = await engine.tick();
  assert.equal(snap.activeSessions[0].health, "stalled");
  assert.equal(toasts.length, 1);

  // Escalate to disconnected via transcript stream idle timeout -> 1 escalation toast
  writeTranscript(env.brainDir, "c1", [
    {
      step_index: 10,
      source: "SYSTEM",
      type: "ERROR_MESSAGE",
      status: "DONE",
      error: "API error (attempt 1): request failed: stream idle timeout (5m0s): context deadline exceeded",
      error_code: 4,
      created_at: new Date(now).toISOString(),
    },
  ]);
  now += 3_000;
  snap = await engine.tick();
  assert.equal(snap.activeSessions[0].health, "disconnected");
  assert.equal(toasts.length, 2);
  assert.equal(toasts[1].level, "disconnected");

  // Next tick still disconnected -> NO 3rd toast in same invocation
  now += 5_000;
  snap = await engine.tick();
  assert.equal(toasts.length, 2);

  fs.rmSync(env.dir, { recursive: true, force: true });
});

test("MonitorEngine holds attempt 1 EOF as retrying, alerts on attempt 2, and respects subagent & tool rules", async () => {
  const env = makeFixtureEnv();
  const toasts = [];
  let now = Date.parse("2026-12-20T03:00:00Z");

  // Root session c-main in thinking
  appendHookEvent(env.eventsDir, "c-main", { event: "PreInvocation", ts: now, invocationNum: 1, lastUserInput: "主会话" });
  // Subagent c-sub in thinking (should NOT toast when alertOnSubagents=false)
  appendHookEvent(env.eventsDir, "c-sub", {
    event: "PreInvocation",
    ts: now,
    invocationNum: 1,
    rootConversationId: "c-main",
    lastUserInput: "子任务",
  });
  // Tool session c-tool running run_command (must never stall)
  appendHookEvent(env.eventsDir, "c-tool", { event: "PreInvocation", ts: now, invocationNum: 1, lastUserInput: "编译" });
  appendHookEvent(env.eventsDir, "c-tool", { event: "PreToolUse", ts: now + 1000, toolId: "t1", toolName: "run_command" });

  writeTranscript(env.brainDir, "c-main", [
    {
      step_index: 1,
      type: "ERROR_MESSAGE",
      status: "DONE",
      error: 'API error (attempt 1): request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": EOF',
      error_code: 2,
      created_at: new Date(now + 2000).toISOString(),
    },
  ]);

  const engine = new MonitorEngine({
    configPath: env.configPath,
    dataDir: env.dataDir,
    nowFn: () => now,
    conversationServiceFetcher: async () => null,
    proxyProbe: makeFakeProxy({
      portCheck: { reachable: true, latencyMs: 1, checkedAt: now },
      controller: { enabled: false, connected: false, activeStreamCount: 0, totalDownloadRateBps: 0, connections: [] },
    }),
    notifier: { send: (a) => toasts.push(a), isLeader: () => true, release: () => {} },
  });

  // +10s: attempt 1 EOF is retrying (no toast)
  now += 10_000;
  let snap = await engine.tick();
  const main1 = snap.activeSessions.find((s) => s.conversationId === "c-main");
  assert.equal(main1.health, "retrying");
  assert.equal(toasts.length, 0);

  // +15s: attempt 2 EOF triggers disconnected toast on c-main
  writeTranscript(env.brainDir, "c-main", [
    {
      step_index: 1,
      type: "ERROR_MESSAGE",
      status: "DONE",
      error: 'API error (attempt 1): request failed: EOF',
      created_at: new Date(now - 8000).toISOString(),
    },
    {
      step_index: 2,
      type: "ERROR_MESSAGE",
      status: "DONE",
      error: 'API error (attempt 2): request failed: EOF',
      created_at: new Date(now).toISOString(),
    },
  ]);
  snap = await engine.tick();
  assert.equal(snap.activeSessions.find((s) => s.conversationId === "c-main").health, "disconnected");
  assert.equal(toasts.length, 1);

  // Advance +180s: c-sub hits stalled (shown in UI, NO toast since alertOnSubagents=false), c-tool stays tool
  now += 180_000;
  snap = await engine.tick();
  assert.equal(snap.activeSessions.find((s) => s.conversationId === "c-sub").health, "stalled");
  assert.equal(snap.activeSessions.find((s) => s.conversationId === "c-tool").health, "tool");
  assert.equal(toasts.length, 1);

  fs.rmSync(env.dir, { recursive: true, force: true });
});

test("MonitorEngine applies Clash exemption ONLY for single thinking session and aggregates proxy_down globally", async () => {
  const env = makeFixtureEnv();
  const toasts = [];
  let now = Date.parse("2026-12-20T04:00:00Z");

  appendHookEvent(env.eventsDir, "s1", { event: "PreInvocation", ts: now, invocationNum: 1, lastUserInput: "会话1" });

  const fakeProxy = makeFakeProxy({
    portCheck: { reachable: true, latencyMs: 1, checkedAt: now },
    controller: {
      enabled: true,
      connected: true,
      activeStreamCount: 1,
      totalDownloadRateBps: 1500,
      lastByteReceivedAt: now + 130_000,
      zeroStreamsSince: null,
      zeroBytesSince: null,
      connections: [{ id: "1", host: "daily-cloudcode-pa.googleapis.com", downloadRateBps: 1500 }],
    },
  });

  const engine = new MonitorEngine({
    configPath: env.configPath,
    dataDir: env.dataDir,
    nowFn: () => now,
    conversationServiceFetcher: async () => null,
    proxyProbe: fakeProxy,
    notifier: { send: (a) => toasts.push(a), isLeader: () => true, release: () => {} },
  });

  // Single thinking session at +130s with active Clash download => EXEMPT from stalled!
  now += 130_000;
  let snap = await engine.tick();
  assert.equal(snap.activeSessions[0].health, "slow_thinking");
  assert.equal(toasts.length, 0);

  // Add second concurrent thinking session s2 => Clash exemption MUST NOT suppress s1 stall!
  appendHookEvent(env.eventsDir, "s2", { event: "PreInvocation", ts: now, invocationNum: 1, lastUserInput: "会话2" });
  now += 3_000;
  snap = await engine.tick();
  assert.equal(snap.activeSessions.find((s) => s.conversationId === "s1").health, "stalled");
  assert.equal(toasts.length, 1);

  // Proxy port goes down while BOTH s1 & s2 are thinking => only ONE global proxy_down toast!
  fakeProxy.set({
    portCheck: { reachable: false, latencyMs: null, checkedAt: now, error: "ECONNREFUSED" },
    controller: { enabled: true, connected: false, activeStreamCount: 0, totalDownloadRateBps: 0, connections: [] },
  });
  now += 3_000;
  snap = await engine.tick();
  assert.equal(snap.activeSessions.find((s) => s.conversationId === "s1").health, "proxy_down");
  assert.equal(snap.activeSessions.find((s) => s.conversationId === "s2").health, "proxy_down");
  assert.equal(toasts.length, 2); // 1 prior stall + 1 aggregated proxy_down (NOT 2 proxy_down toasts!)
  assert.equal(toasts[1].level, "proxy_down");

  fs.rmSync(env.dir, { recursive: true, force: true });
});

test("MonitorEngine reconciles titles and clears zombie thinking via ConversationService", async () => {
  const env = makeFixtureEnv();
  let now = Date.parse("2026-12-20T05:00:00Z");

  appendHookEvent(env.eventsDir, "c-ls", { event: "PreInvocation", ts: now, invocationNum: 1, lastUserInput: "raw prompt" });

  let lsState = "RUN_STATE_RUNNING";
  const engine = new MonitorEngine({
    configPath: env.configPath,
    dataDir: env.dataDir,
    nowFn: () => now,
    conversationServiceFetcher: async () => [
      {
        id: "c-ls",
        annotations: { title: "中文标题测试" },
        state: { runState: lsState, updateTime: new Date(now + 1000).toISOString() },
      },
    ],
    proxyProbe: makeFakeProxy({
      portCheck: { reachable: true, latencyMs: 1, checkedAt: now },
      controller: { enabled: false, connected: false, activeStreamCount: 0, totalDownloadRateBps: 0, connections: [] },
    }),
    notifier: { send: () => {}, isLeader: () => true, release: () => {} },
  });

  let snap = await engine.tick();
  assert.equal(snap.activeSessions[0].title, "中文标题测试");
  assert.equal(snap.activeSessions[0].phase, "thinking");

  lsState = "RUN_STATE_IDLE";
  now += 5000;
  snap = await engine.tick();
  assert.equal(snap.activeSessions.length, 0);
  assert.equal(snap.recentFinished[0].phase, "idle");

  fs.rmSync(env.dir, { recursive: true, force: true });
});
