import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { MonitorEngine } from "./monitor-engine.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const UI_HTML_PATH =
  process.env.STREAM_WATCHDOG_UI_HTML || path.resolve(__dirname, "..", "ui", "app.html");

const APP_URI = "ui://stream-watchdog/app.html";
const APP_MIME = "text/html;profile=mcp-app";
const SUPPORTED_PROTOCOLS = new Set(["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"]);

const engine = new MonitorEngine({
  dataDir: process.env.STREAM_WATCHDOG_DATA_DIR || null,
});

const TOOLS = [
  {
    name: "open_stream_watchdog",
    title: "断流监控",
    description:
      "Open the live Antigravity session stream watchdog UI panel and return the current health snapshot of running sessions, stream logs, and proxy status.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    _meta: {
      ui: { resourceUri: APP_URI, visibility: ["model", "app"] },
      "ui/resourceUri": APP_URI,
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "断流监控" },
          { type: "global", title: "断流监控" },
        ],
      },
    },
  },
  {
    name: "get_watchdog_status",
    title: "查询会话断流状态",
    description:
      "Inspect real-time health of all running Antigravity sessions, recent stream retries/errors, context token risks, and local proxy reachability.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    _meta: { ui: { visibility: ["model", "app"] } },
  },
  {
    name: "update_watchdog_config",
    title: "更新断流监控配置",
    description:
      "Update stream-watchdog alert thresholds, notification toggles, subagent alerting, local proxy port, or optional Clash/Mihomo Controller settings. controllerSecret is write-only and never returned in plaintext.",
    inputSchema: {
      type: "object",
      properties: {
        warnThresholdSec: { type: "integer", minimum: 10, maximum: 3600 },
        stallThresholdSec: { type: "integer", minimum: 15, maximum: 7200 },
        retryBurstCount: { type: "integer", minimum: 1, maximum: 10 },
        transientRetryGraceSec: { type: "integer", minimum: 5, maximum: 300 },
        alertCooldownSec: { type: "integer", minimum: 10, maximum: 3600 },
        toastEnabled: { type: "boolean" },
        soundEnabled: { type: "boolean" },
        muted: { type: "boolean" },
        alertOnSubagents: { type: "boolean" },
        proxy: {
          type: "object",
          properties: {
            portProbeEnabled: { type: "boolean" },
            host: { type: "string" },
            port: { type: "integer", minimum: 1, maximum: 65535 },
            controllerEnabled: { type: "boolean" },
            controllerUrl: { type: "string" },
            controllerSecret: { type: "string" },
            matchHostPattern: { type: "string" },
            excludeHostPattern: { type: "string" },
          },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ["model", "app"] } },
  },
  {
    name: "test_watchdog_alert",
    title: "测试断流弹窗提醒",
    description: "Trigger a test Windows desktop Toast notification and alert sound to verify alerts work.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    _meta: { ui: { visibility: ["model", "app"] } },
  },
  {
    name: "test_proxy_controller",
    title: "测试代理连通性与外部控制 API",
    description:
      "Probe local proxy TCP port (default 127.0.0.1:7897) and optional Clash/Mihomo External Controller HTTP API (/version and /connections).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    _meta: { ui: { visibility: ["model", "app"] } },
  },
  {
    name: "acknowledge_session",
    title: "忽略僵尸会话",
    description: "Dismiss a stale or zombie session card from the active monitor list.",
    inputSchema: {
      type: "object",
      properties: { conversationId: { type: "string" } },
      required: ["conversationId"],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "clear_alert_history",
    title: "清空告警历史",
    description: "Clear persisted disconnect/stall alert history log.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    _meta: { ui: { visibility: ["app"] } },
  },
];

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function formatStatusSummary(snap) {
  if (!snap) return "断流监控刚启动，尚无快照。";
  const s = snap.summary || {};
  const lines = [
    `当前活跃会话: ${s.activeCount || 0}（思考中: ${s.thinkingCount || 0}，告警: ${s.alertCount || 0}）`,
  ];
  const p = snap.proxy?.portCheck;
  if (p) {
    lines.push(
      `本地代理 ${snap.config.proxy.host}:${snap.config.proxy.port}: ${p.reachable ? `在线 (${p.latencyMs ?? 0}ms)` : `不可达 (${p.error || "失败"})`}`,
    );
  }
  if (snap.proxy?.controller?.enabled) {
    const c = snap.proxy.controller;
    lines.push(
      c.connected
        ? `Clash API: 已连接 · LLM 活跃连接 ${c.activeStreamCount} 条 · 下行 ${(c.totalDownloadRateBps / 1024).toFixed(1)} KB/s`
        : `Clash API: 未连通 (${c.error || "不可达"})`,
    );
  }
  if (snap.globalStreamAlert) {
    lines.push(`全局告警: ${snap.globalStreamAlert.message}`);
  }
  for (const item of snap.activeSessions || []) {
    const ctxStr = item.contextTokens ? ` · 上下文 ~${Math.round(item.contextTokens / 1000)}K` : "";
    const subTag = item.isSubagent ? "[子任务] " : "";
    lines.push(`- [${item.health}] ${subTag}${item.title}: ${item.diagnosis}${ctxStr}`);
  }
  return lines.join("\n");
}

let inFlightTick = null;
async function safeTick({ fresh = false } = {}) {
  if (inFlightTick) {
    if (!fresh) return inFlightTick;
    await inFlightTick;
  }
  const run = engine
    .tick()
    .catch(() => engine.getSnapshot())
    .finally(() => {
      if (inFlightTick === run) inFlightTick = null;
    });
  inFlightTick = run;
  return run;
}

// Kick off initial tick and periodic monitoring loop
safeTick().catch(() => {});
const pollTimer = setInterval(() => {
  safeTick().catch(() => {});
}, engine.config.pollIntervalMs || 3000);
pollTimer.unref?.();

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(pollTimer);
  engine.shutdown();
  process.exit(0);
}

process.stdin.on("end", shutdown);
process.stdin.on("close", shutdown);
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }

  const { id, method, params } = req;
  if (id === undefined || id === null) return;

  if (method === "initialize") {
    const clientProto = String(params?.protocolVersion || "2025-06-18");
    const proto = SUPPORTED_PROTOCOLS.has(clientProto) ? clientProto : "2025-06-18";
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: proto,
        capabilities: {
          tools: { listChanged: false },
          resources: { subscribe: false, listChanged: false },
        },
        serverInfo: { name: "stream-watchdog", version: "1.0.0" },
      },
    });
    return;
  }

  if (method === "ping") {
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }

  if (method === "tools/list") {
    send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    return;
  }

  if (method === "resources/list") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        resources: [
          {
            uri: APP_URI,
            name: "会话断流监控面板",
            description: "Antigravity live session stream watchdog dashboard UI",
            mimeType: APP_MIME,
            _meta: { ui: { prefersBorder: false } },
          },
        ],
      },
    });
    return;
  }

  if (method === "resources/templates/list") {
    send({ jsonrpc: "2.0", id, result: { resourceTemplates: [] } });
    return;
  }

  if (method === "resources/read") {
    const uri = String(params?.uri || "");
    if (uri !== APP_URI) {
      send({ jsonrpc: "2.0", id, error: { code: -32002, message: `Not found: ${uri}` } });
      return;
    }
    try {
      const html = fs.readFileSync(UI_HTML_PATH, "utf8");
      send({
        jsonrpc: "2.0",
        id,
        result: {
          contents: [
            {
              uri: APP_URI,
              mimeType: APP_MIME,
              text: html,
              _meta: { ui: { prefersBorder: false } },
            },
          ],
        },
      });
    } catch (err) {
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32603, message: `Failed to read UI HTML: ${err.message}` },
      });
    }
    return;
  }

  if (method === "tools/call") {
    const name = params?.name;
    const args = params?.arguments || {};
    try {
      if (name === "open_stream_watchdog" || name === "get_watchdog_status") {
        const snap = await safeTick();
        send({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: formatStatusSummary(snap) }],
            structuredContent: snap,
          },
        });
        return;
      }

      if (name === "update_watchdog_config") {
        engine.updateConfig(args);
        const snap = await safeTick({ fresh: true });
        send({
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: `已更新断流监控配置（警告 ${snap.config.warnThresholdSec}s / 断流 ${snap.config.stallThresholdSec}s / 弹窗 ${snap.config.toastEnabled ? "开" : "关"} / 静音 ${snap.config.muted ? "开" : "关"}）。`,
              },
            ],
            structuredContent: snap,
          },
        });
        return;
      }

      if (name === "test_watchdog_alert") {
        const rec = engine.testAlert();
        const snap = await safeTick({ fresh: true });
        send({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: `已发送测试桌面通知：${rec.title}` }],
            structuredContent: snap,
          },
        });
        return;
      }

      if (name === "test_proxy_controller") {
        const probeResult = await engine.testProxy();
        const portText = probeResult.portCheck.reachable
          ? `本地代理端口可达 (${probeResult.portCheck.latencyMs ?? 0}ms)`
          : `本地代理端口不可达 (${probeResult.portCheck.error || "失败"})`;
        const ctrlText = probeResult.controller.reachable
          ? `外部控制 API 可达 (内核 ${probeResult.controller.version}，活跃 LLM 流 ${probeResult.controller.activeStreamCount} 条)`
          : `外部控制 API 未连通 (${probeResult.controller.error || "未开启"})${probeResult.controller.hint ? " — " + probeResult.controller.hint : ""}`;
        send({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: `${portText}\n${ctrlText}` }],
            structuredContent: { proxyTest: probeResult },
          },
        });
        return;
      }

      if (name === "acknowledge_session") {
        engine.acknowledgeSession(args.conversationId);
        const snap = await safeTick({ fresh: true });
        send({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: `已忽略会话 ${String(args.conversationId || "").slice(0, 8)}` }],
            structuredContent: snap,
          },
        });
        return;
      }

      if (name === "clear_alert_history") {
        engine.clearAlerts();
        const snap = await safeTick({ fresh: true });
        send({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: "已清空告警历史。" }],
            structuredContent: snap,
          },
        });
        return;
      }

      send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown tool: ${name}` } });
    } catch (err) {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [{ type: "text", text: `工具执行失败: ${err?.message || err}` }],
        },
      });
    }
    return;
  }

  send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
});
