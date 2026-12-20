# Antigravity Stream Watchdog (`stream-watchdog`)

An Antigravity native plugin that monitors running conversations for **long-thinking stream disconnects**, **silent stalls**, **API retry loops**, and **local proxy outages** — featuring a self-contained **MCP App** sidebar/global dashboard and deduplicated **Windows Toast** alerts.

一款面向 Antigravity 的原生会话断流监控插件：实时检测长思考断流、静默假死、API 连续重试与本地代理离线，提供自适应浅/深色主题的 MCP App 监控面板与去重 Windows 桌面弹窗提醒。

---

## Features / 核心特性

- **Multi-signal per-session detection（逐会话精准归因）**
  - **Lifecycle Hooks** (`SessionStart`, `PreInvocation`, `PreToolUse`, `PostToolUse`, `PostInvocation`, `Stop`): accurately distinguishes *waiting for model stream* vs. *running local tools (`run_command`, etc.)* vs. *waiting for `ask_question`*, pausing the stall timer during tools and user prompts to avoid false positives.
  - **Per-session `transcript.jsonl` & `.db-wal` probe**: reads real-time per-session `ERROR_MESSAGE` retries (`EOF`, `wsasend`, `stream idle timeout (5m0s)`), automatically clears alerts upon recovery, tracks disk WAL activity, and flags high context window usage (`>= 180K` / `>= 250K`).
  - **Real session titles & context**: reads local `conversation_summaries.db` (via Node.js built-in read-only `node:sqlite`) and `annotations/*.pbtxt` to display real sidebar titles, workspace folder badges, subagent parent links, and latest user message snippets.
  - **Incremental `language_server.log` tailer**: tracks `machine_generate.go` retry failures, SSE requests, cancellations, and network warnings with log-truncation recovery.
- **Anti-spam alerting（低误报、不刷屏）**
  - Transient `attempt 1` transport errors (`EOF`, `5xx`, `429`) show as yellow **Retrying** without popping a Toast; consecutive failures (`attempt >= 2`), unrecovered retries (`> 30s`), or `stream idle timeout` trigger immediate red **Disconnected** alerts.
  - One-shot per-invocation deduplication with severity escalation (`stalled` → `disconnected`), PID leader lock (`data/leader.lock`), and optional subagent alert gating (`alertOnSubagents: false` by default).
- **Local proxy & optional Clash / Mihomo traffic probing（本地代理与可选流速率监测）**
  - Lightweight TCP port health check (default `127.0.0.1:7897`), aggregating outages into a single global alert.
  - Optional Clash / Mihomo External Controller HTTP API (`/connections`, `/version`) filtered strictly to `cloudcode-pa.googleapis.com` (excluding persistent `jetski-webchannel` RemoteControl sockets), with single-session active-byte stall exemption.
- **Zero runtime npm dependencies（零第三方运行依赖）**
  - Runs directly on Node.js 24+ built-ins (`node:sqlite`, `node:net`, `node:test`, `fetch`) + Windows PowerShell WinRT Toast (`scripts/toast.ps1`).

---

## Requirements / 运行环境

- **Antigravity** (tested on v2.42.0)
- **Windows 10/11** (Windows Toast notifications via PowerShell 5.1; core monitoring engine is pure Node.js)
- **Node.js 24+** (`node` available on `PATH`, using built-in `node:sqlite`)

---

## Installation / 安装方法

Clone this repository directly into Antigravity's global plugins directory:

```powershell
git clone https://github.com/Latina-collab/antigravity-stream-watchdog.git "$env:USERPROFILE\.gemini\config\plugins\stream-watchdog"
```

Then restart Antigravity (or refresh MCP servers / plugins). Open **断流监控** from the right sidebar **`+`** menu or left global sidebar, or ask Antigravity directly:

- *"打开断流监控面板，看看当前有没有正在卡死或断流的会话"*
- *"把长思考静默断流弹窗阈值改成 90 秒，并发送一次测试提醒"*
- *"测试一下我的本地代理端口和 Clash 外部控制连通性"*

---

## Configuration / 配置说明

`config.json` is automatically generated in the plugin root on first run (git-ignored) and can be edited directly from the panel's **设置 (Settings)** drawer or via the `update_watchdog_config` MCP tool:

| Option | Default | Description |
| :--- | :--- | :--- |
| `warnThresholdSec` | `60` | Seconds of silence during `thinking` before marking yellow (`slow_thinking`) |
| `stallThresholdSec` | `120` | Seconds of silence during `thinking` before firing an orange `stalled` Toast |
| `retryBurstCount` | `2` | Consecutive API error attempts required to trigger a red `disconnected` Toast |
| `transientRetryGraceSec` | `30` | Seconds an `attempt 1` error can remain unrecovered before escalating |
| `alertCooldownSec` | `60` | Cooldown window for global/cross-invocation alerts (`proxy_down`, etc.) |
| `alertOnSubagents` | `false` | Whether subagent (`invoke_subagent`) stalls also fire desktop Toasts |
| `proxy.host` / `proxy.port` | `127.0.0.1:7897` | Local proxy TCP reachability check target |
| `proxy.controllerEnabled` | `false` | Optional Clash / Mihomo External Controller API (`/connections`) probing |

> `proxy.controllerSecret` is write-only and never returned in plaintext to model-visible snapshots or tools.

---

## Development & Tests / 开发与测试

```powershell
# Run all unit & MCP stdio integration tests (zero external dependencies)
node --test tests/*.test.mjs

# Rebuild self-contained MCP App UI (ui/app.html) after editing ui/src/*
node scripts/build-ui.mjs
```

---

## License

MIT
