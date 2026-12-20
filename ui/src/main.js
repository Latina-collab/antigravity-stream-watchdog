const $ = (id) => document.getElementById(id);

const uiState = {
  snapshot: null,
  busy: false,
  settingsOpen: false,
  settingsDirty: false,
  finishedOpen: false,
  showSubagents: false,
  activeTab: "logs",
  toastTimer: null,
};

const HEALTH_META = {
  proxy_down: { label: "代理离线", cls: "danger" },
  disconnected: { label: "确认断流", cls: "danger" },
  stalled: { label: "疑似断流", cls: "stall" },
  retrying: { label: "瞬时重试", cls: "warn" },
  slow_thinking: { label: "慢思考", cls: "warn" },
  thinking: { label: "思考中", cls: "ok" },
  waiting_user: { label: "等待确认", cls: "info" },
  tool: { label: "执行工具", cls: "neutral" },
  post_tool: { label: "工具完成", cls: "neutral" },
  between_turns: { label: "调度中", cls: "neutral" },
  error: { label: "出错停止", cls: "danger" },
  canceled: { label: "已取消", cls: "neutral" },
  idle: { label: "已结束", cls: "neutral" },
};

function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtTime(ms) {
  if (!ms) return "-";
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function fmtSec(sec) {
  const s = Math.max(0, Number(sec) || 0);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}m${String(rem).padStart(2, "0")}s`;
}

function fmtRate(bps) {
  const n = Number(bps) || 0;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB/s`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB/s`;
  return `${Math.round(n)} B/s`;
}

function showToast(msg) {
  $("toastBar").textContent = msg || "";
  clearTimeout(uiState.toastTimer);
  if (msg) {
    uiState.toastTimer = setTimeout(() => {
      $("toastBar").textContent = "";
    }, 3200);
  }
}

function applyHostCtx(ctx) {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.dataset.theme = ctx.theme;
  }
  if (ctx.styles && ctx.styles.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
}

function hydrateSettingsForm(cfg) {
  if (!cfg) return;
  $("cfgToast").checked = Boolean(cfg.toastEnabled);
  $("cfgSound").checked = Boolean(cfg.soundEnabled);
  $("cfgSubagents").checked = Boolean(cfg.alertOnSubagents);
  $("cfgPortProbe").checked = Boolean(cfg.proxy?.portProbeEnabled);
  $("cfgWarnSec").value = cfg.warnThresholdSec ?? 60;
  $("cfgStallSec").value = cfg.stallThresholdSec ?? 120;
  $("cfgRetryCount").value = cfg.retryBurstCount ?? 2;
  $("cfgGraceSec").value = cfg.transientRetryGraceSec ?? 30;
  $("cfgProxyHost").value = cfg.proxy?.host || "127.0.0.1";
  $("cfgProxyPort").value = cfg.proxy?.port ?? 7897;
  $("cfgCtrlEnabled").checked = Boolean(cfg.proxy?.controllerEnabled);
  $("cfgCtrlUrl").value = cfg.proxy?.controllerUrl || "http://127.0.0.1:9090";
  $("cfgCtrlSecret").value = "";
  const configured = Boolean(cfg.proxy?.controllerSecretConfigured);
  $("secretLabel").textContent = configured ? "外部控制密钥 (已保存，留空不变)" : "外部控制密钥 (可选)";
  $("clearSecretBtn").classList.toggle("hidden", !configured);
  uiState.settingsDirty = false;
}

function render(snap) {
  if (!snap) return;
  uiState.snapshot = snap;

  const s = snap.summary || {};
  const cfg = snap.config || {};

  // Overall status pill
  const pill = $("overallPill");
  const icon = $("brandIcon");
  if ((s.alertCount || 0) > 0 || s.hasGlobalAlert) {
    pill.textContent = `异常 (${Math.max(1, s.alertCount || 0)})`;
    pill.className = "overall-pill danger";
    icon.classList.add("alert");
  } else if ((snap.activeSessions || []).some((x) => x.health === "slow_thinking" || x.health === "retrying")) {
    pill.textContent = "观察中";
    pill.className = "overall-pill warn";
    icon.classList.remove("alert");
  } else {
    pill.textContent = (s.activeCount || 0) > 0 ? "运行正常" : "值守中";
    pill.className = "overall-pill ok";
    icon.classList.remove("alert");
  }

  $("updatedSub").textContent = `更新于 ${fmtTime(snap.generatedAt)} · 静默阈值 ${cfg.stallThresholdSec || 120}s`;
  $("muteBtn").textContent = cfg.muted ? "已静音" : "有声";
  $("muteBtn").classList.toggle("active", Boolean(cfg.muted));

  // Global banner
  const banner = $("globalBanner");
  if (snap.globalStreamAlert) {
    banner.textContent = `⚠ ${snap.globalStreamAlert.message}`;
    banner.classList.remove("hidden");
  } else {
    banner.classList.add("hidden");
  }

  // Metrics strip
  $("mActive").textContent = String(s.activeCount || 0);
  $("mThinking").textContent = String(s.thinkingCount || 0);

  const portCheck = snap.proxy?.portCheck;
  const proxyChip = $("proxyPortChip");
  if (cfg.proxy?.portProbeEnabled === false) {
    $("mProxy").textContent = "已关闭";
    proxyChip.classList.remove("bad");
  } else if (portCheck?.reachable) {
    $("mProxy").textContent = `${cfg.proxy?.port || 7897} 在线 (${portCheck.latencyMs ?? 0}ms)`;
    proxyChip.classList.remove("bad");
  } else {
    $("mProxy").textContent = `${cfg.proxy?.port || 7897} 离线`;
    proxyChip.classList.add("bad");
  }

  const ctrl = snap.proxy?.controller;
  const clashChip = $("clashChip");
  if (!ctrl?.enabled) {
    $("mClash").textContent = "未启用";
    clashChip.classList.remove("bad");
  } else if (ctrl.connected) {
    $("mClash").textContent = `${ctrl.activeStreamCount} 流 · ${fmtRate(ctrl.totalDownloadRateBps)}`;
    clashChip.classList.remove("bad");
  } else {
    $("mClash").textContent = "未连通";
    clashChip.classList.add("bad");
  }

  // Active sessions
  const allActive = snap.activeSessions || [];
  const subCount = allActive.filter((x) => x.isSubagent).length;
  $("subagentCountLabel").textContent = `显示子任务 (${subCount})`;
  const visibleActive = uiState.showSubagents ? allActive : allActive.filter((x) => !x.isSubagent);

  const activeList = $("activeList");
  if (visibleActive.length === 0) {
    const subHint = subCount > 0 && !uiState.showSubagents ? `（另有 ${subCount} 个后台子任务，可勾选上方查看）` : "";
    activeList.innerHTML = `<div class="empty-card">当前无活跃主会话，看门狗正在后台持续监测 ${esc(subHint)}</div>`;
  } else {
    activeList.innerHTML = visibleActive
      .map((item) => {
        const hm = HEALTH_META[item.health] || { label: item.health, cls: "neutral" };
        const timerText =
          item.phase === "thinking"
            ? item.silentSec > 0
              ? `静默 ${fmtSec(item.silentSec)}`
              : `已思考 ${fmtSec(item.thinkingElapsedSec)}`
            : "";
        const ctxK = item.contextTokens ? `${Math.round(item.contextTokens / 1000)}K` : null;
        const ctxHtml = ctxK
          ? `<span class="ctx-pill ${esc(item.contextRisk || "normal")}">上下文 ~${esc(ctxK)}${item.contextRisk === "high" ? " 高风险" : ""}</span>`
          : "";
        const subHtml = item.isSubagent ? `<span class="badge neutral">子任务</span>` : "";
        const wsHtml = item.workspaceLabel ? `<span class="badge info">目录: ${esc(item.workspaceLabel)}</span>` : "";
        const modelHtml = item.modelName ? `<span class="badge neutral">${esc(item.modelName)}</span>` : "";
        const subtitleHtml = item.subtitle ? `<div class="card-sub" title="${esc(item.subtitle)}">最近发言：${esc(item.subtitle)}</div>` : "";
        return `
          <div class="session-card health-${esc(item.health)}">
            <div class="card-top">
              <div class="card-badges">
                <span class="badge ${hm.cls}">${esc(hm.label)}</span>
                ${subHtml}
                ${wsHtml}
                ${modelHtml}
              </div>
              <div class="card-right">
                ${timerText ? `<span class="elapsed">${esc(timerText)}</span>` : ""}
                <button class="dismiss-btn" data-ack="${esc(item.conversationId)}" type="button" title="从活跃列表忽略">忽略</button>
              </div>
            </div>
            <div class="card-title">${esc(item.title)}</div>
            ${subtitleHtml}
            <div class="card-diag">${esc(item.diagnosis)}</div>
            <div class="card-meta">
              <span>活性 ${esc(fmtTime(item.lastDiskProgressAt || item.lastEventAt))}</span>
              ${ctxHtml}
              <span>调用 #${esc(item.invocationNum)}</span>
              <span>ID ${esc(String(item.conversationId || "").slice(0, 8))}</span>
            </div>
          </div>
        `;
      })
      .join("");
  }

  // Recent finished
  const finished = snap.recentFinished || [];
  $("finishedTitle").textContent = `近期已结束 (${finished.length})`;
  const finBox = $("finishedList");
  if (finished.length === 0) {
    finBox.innerHTML = `<div class="empty-card">暂无近期已结束会话</div>`;
  } else {
    finBox.innerHTML = finished
      .map((item) => {
        const hm = HEALTH_META[item.health] || { label: item.health, cls: "neutral" };
        return `
          <div class="finished-row">
            <div class="finished-left">
              <span class="badge ${hm.cls}">${esc(hm.label)}</span>
              <span class="finished-name" title="${esc(item.title)}">${esc(item.title)}</span>
            </div>
            <span class="finished-time">${esc(fmtTime(item.lastEventAt))}</span>
          </div>
        `;
      })
      .join("");
  }

  // Logs or Alerts tab
  renderFeed(snap);

  if (uiState.settingsOpen && !uiState.settingsDirty) {
    hydrateSettingsForm(cfg);
  }
}

function renderFeed(snap) {
  const feed = $("logFeed");
  $("clearAlertsBtn").classList.toggle("hidden", uiState.activeTab !== "alerts");

  if (uiState.activeTab === "logs") {
    const logs = (snap.streamLogs || []).slice(0, 20);
    if (logs.length === 0) {
      feed.innerHTML = `<div class="empty-card">暂未捕获流日志事件</div>`;
      return;
    }
    const kindMap = {
      stream_retry: ["RETRY", "k-retry"],
      sse_request: ["SSE", "k-sse"],
      user_cancel: ["CANCEL", "k-cancel"],
      user_message: ["MSG", "k-msg"],
      network_warning: ["WARN", "k-warn"],
    };
    feed.innerHTML = logs
      .map((e) => {
        const [label, cls] = kindMap[e.kind] || ["LOG", "k-msg"];
        return `<div class="feed-row"><span class="feed-ts">${esc(fmtTime(e.ts))}</span><span class="feed-kind ${cls}">${label}</span><span class="feed-text">${esc(e.summary)}</span></div>`;
      })
      .join("");
  } else {
    const alerts = snap.alertHistory || [];
    if (alerts.length === 0) {
      feed.innerHTML = `<div class="empty-card">暂无历史断流告警记录</div>`;
      return;
    }
    feed.innerHTML = alerts
      .map((a) => {
        const lvl = String(a.level || "stalled");
        const label = lvl === "proxy_down" ? "PROXY" : lvl === "disconnected" ? "DROP" : lvl === "test" ? "TEST" : "STALL";
        return `<div class="feed-row"><span class="feed-ts">${esc(fmtTime(a.ts))}</span><span class="feed-kind k-${esc(lvl)}">${label}</span><span class="feed-text"><strong>${esc(a.title)}</strong> · ${esc(a.body)}</span></div>`;
      })
      .join("");
  }
}

const app = new App({ name: "stream-watchdog-ui", version: "1.0.0" }, {});
app.ontoolresult = (result) => {
  if (result?.structuredContent && result.structuredContent.summary) {
    render(result.structuredContent);
  }
};
app.onhostcontextchanged = (ctx) => applyHostCtx(ctx);

async function callTool(name, args = {}) {
  const res = await app.callServerTool({ name, arguments: args });
  if (res?.structuredContent && res.structuredContent.summary) {
    render(res.structuredContent);
  }
  return res;
}

async function refreshStatus() {
  try {
    await callTool("get_watchdog_status", {});
  } catch {
    showToast("刷新失败，请检查 MCP 服务状态");
  }
}

// Event bindings
$("refreshBtn").addEventListener("click", async () => {
  await refreshStatus();
  showToast("已刷新");
});

$("muteBtn").addEventListener("click", async () => {
  const nextMuted = !Boolean(uiState.snapshot?.config?.muted);
  await callTool("update_watchdog_config", { muted: nextMuted });
  showToast(nextMuted ? "已静音（仍会在面板标红）" : "已恢复桌面弹窗提醒");
});

$("settingsBtn").addEventListener("click", () => {
  uiState.settingsOpen = !uiState.settingsOpen;
  $("settingsPanel").classList.toggle("hidden", !uiState.settingsOpen);
  $("settingsBtn").classList.toggle("active", uiState.settingsOpen);
  if (uiState.settingsOpen && uiState.snapshot?.config) {
    hydrateSettingsForm(uiState.snapshot.config);
  }
});

$("settingsPanel").addEventListener("input", () => {
  uiState.settingsDirty = true;
});

$("saveCfgBtn").addEventListener("click", async () => {
  const patch = {
    toastEnabled: $("cfgToast").checked,
    soundEnabled: $("cfgSound").checked,
    alertOnSubagents: $("cfgSubagents").checked,
    warnThresholdSec: Number($("cfgWarnSec").value) || 60,
    stallThresholdSec: Number($("cfgStallSec").value) || 120,
    retryBurstCount: Number($("cfgRetryCount").value) || 2,
    transientRetryGraceSec: Number($("cfgGraceSec").value) || 30,
    proxy: {
      portProbeEnabled: $("cfgPortProbe").checked,
      host: $("cfgProxyHost").value.trim() || "127.0.0.1",
      port: Number($("cfgProxyPort").value) || 7897,
      controllerEnabled: $("cfgCtrlEnabled").checked,
      controllerUrl: $("cfgCtrlUrl").value.trim() || "http://127.0.0.1:9090",
    },
  };
  const secretVal = $("cfgCtrlSecret").value.trim();
  if (secretVal) {
    patch.proxy.controllerSecret = secretVal;
  }
  uiState.busy = true;
  try {
    await callTool("update_watchdog_config", patch);
    hydrateSettingsForm(uiState.snapshot?.config);
    showToast("配置已保存并立即生效");
  } catch {
    showToast("保存配置失败");
  } finally {
    uiState.busy = false;
  }
});

$("clearSecretBtn").addEventListener("click", async () => {
  await callTool("update_watchdog_config", { proxy: { controllerSecret: "" } });
  hydrateSettingsForm(uiState.snapshot?.config);
  showToast("已清除保存的外部控制密钥");
});

$("testProxyBtn").addEventListener("click", async () => {
  const box = $("probeResult");
  box.textContent = "正在探测本地代理端口与外部控制 API…";
  box.classList.remove("hidden");
  try {
    const res = await callTool("test_proxy_controller", {});
    const txt = res?.content?.[0]?.text || "探测完成";
    box.textContent = txt;
  } catch {
    box.textContent = "代理探测调用失败";
  }
});

$("testAlertBtn").addEventListener("click", async () => {
  await callTool("test_watchdog_alert", {});
  showToast("已触发 Windows 测试弹窗");
});

$("showSubagentsChk").addEventListener("change", (e) => {
  uiState.showSubagents = Boolean(e.target.checked);
  if (uiState.snapshot) render(uiState.snapshot);
});

$("finishedToggle").addEventListener("click", () => {
  uiState.finishedOpen = !uiState.finishedOpen;
  $("finishedList").classList.toggle("hidden", !uiState.finishedOpen);
  $("finishedChev").textContent = uiState.finishedOpen ? "收起" : "展开";
});

$("tabLogs").addEventListener("click", () => {
  uiState.activeTab = "logs";
  $("tabLogs").classList.add("active");
  $("tabAlerts").classList.remove("active");
  if (uiState.snapshot) renderFeed(uiState.snapshot);
});

$("tabAlerts").addEventListener("click", () => {
  uiState.activeTab = "alerts";
  $("tabAlerts").classList.add("active");
  $("tabLogs").classList.remove("active");
  if (uiState.snapshot) renderFeed(uiState.snapshot);
});

$("clearAlertsBtn").addEventListener("click", async () => {
  await callTool("clear_alert_history", {});
  showToast("告警历史已清空");
});

$("activeList").addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-ack]");
  if (!btn) return;
  const cid = btn.getAttribute("data-ack");
  await callTool("acknowledge_session", { conversationId: cid });
  showToast("已忽略该会话");
});

await app.connect();
applyHostCtx(app.getHostContext());
setTimeout(() => {
  if (!uiState.snapshot) refreshStatus();
}, 200);
setInterval(() => {
  if (!uiState.busy) refreshStatus();
}, 3000);
