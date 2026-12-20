---
name: stream-watchdog
description: >-
  Monitor running Antigravity sessions for long-thinking stream disconnects,
  silent stalls, API retry storms, and local proxy outages. Use when the user
  wants to open the stream watchdog panel, check whether any running session is
  stuck or disconnected, adjust stall/retry thresholds, configure Clash/Mihomo
  controller traffic probing, or test desktop watchdog alerts.
---

# 会话断流监控（stream-watchdog）

本技能用于操作 `stream-watchdog` 插件的 MCP 工具与配置。

## 可用 MCP 工具（服务器：`stream-watchdog_stream-watchdog`）
1. `open_stream_watchdog`：在右侧边栏/全局面板打开「断流监控」实时仪表盘并返回当前全局状态摘要。
2. `get_watchdog_status`：查询所有活跃会话的健康状态（思考中 / 慢思考 / 瞬时重试 / 疑似断流 / 确认断流 / 代理离线 / 工具执行中）、真实会话名称、工作区、最近发言、上下文 token 风险、代理状态与近期流日志。
3. `update_watchdog_config`：修改告警阈值（`warnThresholdSec`、`stallThresholdSec`、`retryBurstCount`、`transientRetryGraceSec`）、通知开关（`toastEnabled`、`soundEnabled`、`muted`、`alertOnSubagents`）或本地代理 / Clash 外部控制设置。`controllerSecret` 为写专用字段，永不在快照中回显明文。
4. `test_watchdog_alert`：立即发送一条 Windows 桌面测试弹窗与提示音。
5. `test_proxy_controller`：立即探测本地代理 TCP 端口（默认 `127.0.0.1:7897`）及可选 Clash/Mihomo 外部控制 API（`/version` 与 `/connections`）。

## 常用交互约定
- 当用户询问“看看有没有会话断了/卡住了”时，优先调用 `get_watchdog_status`（需要打开界面时调用 `open_stream_watchdog`）。
- 修改 `ui/src/*` 后，运行 `node scripts/build-ui.mjs` 重新生成单文件 `ui/app.html`，无需重启 Antigravity，重开面板即可生效。
