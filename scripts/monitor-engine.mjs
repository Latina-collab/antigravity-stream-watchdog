import fs from "node:fs";
import path from "node:path";
import { loadConfig, saveConfig, redactConfig, resolvePaths, getDefaultConfigPath } from "./config.mjs";
import { loadAllReducedSessions, pruneEventFiles, sanitizeUserText } from "./session-reducer.mjs";
import { probeSessionDisk } from "./disk-probe.mjs";
import { readConversationSummaries } from "./metadata-probe.mjs";
import { LogTailer } from "./log-tailer.mjs";
import { ProxyProbe } from "./proxy-probe.mjs";
import { createNotifier, appendAlertLog, readAlertLog, clearAlertLog } from "./notifier.mjs";

const HEALTH_RANK = {
  proxy_down: 0,
  disconnected: 1,
  stalled: 2,
  retrying: 3,
  slow_thinking: 4,
  thinking: 5,
  waiting_user: 6,
  tool: 7,
  post_tool: 8,
  between_turns: 9,
  error: 10,
  canceled: 11,
  idle: 12,
};

const ACTIVE_PHASES = new Set(["thinking", "tool", "waiting_user", "post_tool", "between_turns"]);
const SEVERITY_ORDER = { none: 0, stalled: 1, disconnected: 2 };

async function defaultFetchConversations() {
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!addr || !csrf) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 1500);
  try {
    const res = await fetch(`http://${addr}/product.v1.ConversationService/ListConversations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": csrf,
      },
      body: JSON.stringify({ pageSize: 30, includeArchived: false }),
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    const json = await res.json();
    return Array.isArray(json?.conversations) ? json.conversations : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export class MonitorEngine {
  constructor({
    configPath = getDefaultConfigPath(),
    dataDir = null,
    nowFn = () => Date.now(),
    proxyProbe = null,
    logTailer = null,
    notifier = null,
    conversationServiceFetcher = defaultFetchConversations,
  } = {}) {
    this.configPath = configPath;
    this.customDataDir = dataDir;
    this.nowFn = nowFn;
    this.config = loadConfig(this.configPath);
    this.paths = this.#resolveAllPaths();
    this.proxyProbe = proxyProbe || new ProxyProbe();
    this.logTailer = logTailer || new LogTailer({ logPath: this.paths.languageServerLog });
    this.notifier = notifier || createNotifier(this.paths.leaderLockPath);
    this.conversationServiceFetcher = conversationServiceFetcher;

    this.walTrackers = new Map(); // cid -> { invocationKey, walSize, walMtimeMs, lastDiskProgressAt }
    this.sentSessionAlerts = new Map(); // `${cid}#${invocationNum}` -> "none"|"stalled"|"disconnected"
    this.lastSessionAlertAt = new Map(); // cid -> ts
    this.lastGlobalAlertAt = new Map(); // alertType -> ts
    this.acknowledgedIds = new Map(); // cid -> ackTs
    this.lastPruneAt = 0;
    this.lastSnapshot = null;
  }

  #resolveAllPaths() {
    const env = this.customDataDir
      ? { ...process.env, STREAM_WATCHDOG_DATA_DIR: this.customDataDir }
      : process.env;
    return resolvePaths(this.config, env);
  }

  reloadConfig() {
    this.config = loadConfig(this.configPath);
    this.paths = this.#resolveAllPaths();
    this.logTailer.setLogPath(this.paths.languageServerLog);
  }

  updateConfig(patch) {
    this.config = saveConfig(patch, this.configPath);
    this.paths = this.#resolveAllPaths();
    this.logTailer.setLogPath(this.paths.languageServerLog);
    return redactConfig(this.config);
  }

  acknowledgeSession(conversationId) {
    if (!conversationId) return;
    this.acknowledgedIds.set(String(conversationId), this.nowFn());
  }

  clearAlerts() {
    clearAlertLog(this.paths.alertsPath);
  }

  testAlert() {
    const now = this.nowFn();
    const record = {
      ts: now,
      level: "test",
      title: "Antigravity 断流监控 · 测试通知",
      body: "桌面弹窗与提示音工作正常。",
      conversationId: null,
    };
    this.notifier.send({ ...record, config: this.config });
    appendAlertLog(this.paths.alertsPath, record);
    return record;
  }

  async testProxy() {
    return this.proxyProbe.testController(this.config.proxy);
  }

  async tick() {
    const now = this.nowFn();
    this.reloadConfig();

    if (now - this.lastPruneAt > 10 * 60 * 1000) {
      pruneEventFiles(this.paths.eventsDir, { now });
      this.lastPruneAt = now;
    }

    const logState = this.logTailer.poll(now);
    const reducedMap = loadAllReducedSessions(this.paths.eventsDir);
    const summaryMap = readConversationSummaries({
      summariesDbPath: this.paths.summariesDb,
      annotationsDir: this.paths.annotationsDir,
      limit: 60,
    });

    // Optional ConversationService reconciliation (only when env vars exist)
    const lsConvs = await this.conversationServiceFetcher();
    const lsMap = new Map();
    if (Array.isArray(lsConvs)) {
      for (const c of lsConvs) {
        if (c?.id) lsMap.set(String(c.id), c);
      }
    }

    // Merge sessions discovered via hooks, local summaries DB (running or very recent), ConversationService, or recent log messages
    const allIds = new Set(reducedMap.keys());
    for (const [cid, meta] of summaryMap.entries()) {
      if (meta.isRunning || (meta.lastModifiedAt && now - meta.lastModifiedAt < 2 * 3600 * 1000)) {
        allIds.add(cid);
      }
    }
    for (const [cid, c] of lsMap.entries()) {
      if (c?.state?.runState === "RUN_STATE_RUNNING") allIds.add(cid);
    }
    for (const [cid, sig] of logState.cascadeSignals.entries()) {
      if (sig.lastUserMsgAt && now - sig.lastUserMsgAt < 15 * 60 * 1000) {
        allIds.add(cid);
      }
    }

    // First pass: build raw session state + disk probes so we know exact count of thinking sessions
    const drafts = [];
    for (const cid of allIds) {
      const hookState = reducedMap.get(cid) || null;
      const summaryMeta = summaryMap.get(cid) || null;
      const lsConv = lsMap.get(cid) || null;
      const logSig = logState.cascadeSignals.get(cid.toLowerCase()) || null;

      let phase = hookState?.phase || "idle";
      let thinkingStartedAt = hookState?.thinkingStartedAt ?? null;
      let lastEventAt = hookState?.lastEventAt ?? null;
      let invocationNum = hookState?.invocationNum ?? 0;

      // Sessions started before plugin enabled (no hook yet)
      if (!hookState) {
        if (lsConv?.state?.runState === "RUN_STATE_RUNNING" || summaryMeta?.isRunning) {
          phase = "thinking";
          const latestStart = Math.max(
            summaryMeta?.lastUserInputAt || 0,
            logSig?.lastUserMsgAt || 0,
            Date.parse(lsConv?.state?.updateTime || "") || 0,
          );
          thinkingStartedAt = latestStart || summaryMeta?.lastModifiedAt || now;
          lastEventAt = Math.max(thinkingStartedAt, summaryMeta?.lastModifiedAt || 0) || now;
        } else if (logSig?.lastUserMsgAt && (!logSig.lastCancelAt || logSig.lastUserMsgAt > logSig.lastCancelAt)) {
          const knownIdle = lsConv?.state?.runState === "RUN_STATE_IDLE" || summaryMeta?.isIdle;
          if (!knownIdle) {
            phase = "thinking";
            thinkingStartedAt = logSig.lastUserMsgAt;
            lastEventAt = logSig.lastUserMsgAt;
          }
        } else if (summaryMeta) {
          phase = "idle";
          lastEventAt = summaryMeta.lastModifiedAt || summaryMeta.lastUserInputAt || null;
        }
      }

      // Reconcile CancelCascadeInvocation from language_server.log
      if (logSig?.lastCancelAt && (!lastEventAt || logSig.lastCancelAt >= lastEventAt - 1000)) {
        if (ACTIVE_PHASES.has(phase)) {
          phase = "canceled";
          lastEventAt = Math.max(lastEventAt || 0, logSig.lastCancelAt);
        }
      }

      // Reconcile ConversationService or local summaries DB IDLE -> clear zombie thinking
      if (ACTIVE_PHASES.has(phase)) {
        if (lsConv?.state?.runState === "RUN_STATE_IDLE") {
          const lsUpdated = Date.parse(lsConv?.state?.updateTime || "") || 0;
          if (!lastEventAt || lsUpdated >= lastEventAt - 2000) phase = "idle";
        } else if (summaryMeta?.isIdle) {
          const dbUpdated = summaryMeta.lastModifiedAt || 0;
          if (!hookState || (dbUpdated && dbUpdated >= (lastEventAt || 0) + 1500)) phase = "idle";
        }
      }

      const invKey = `${cid}#${invocationNum}#${thinkingStartedAt || 0}`;
      const prevTracker = this.walTrackers.get(cid);
      const prevWalState = prevTracker && prevTracker.invKey === invKey ? prevTracker : null;

      const disk = probeSessionDisk({
        conversationId: cid,
        transcriptPath: hookState?.transcriptPath || "",
        conversationsDir: this.paths.conversationsDir,
        brainDir: this.paths.brainDir,
        thinkingStartedAt,
        prevWalState,
        now,
      });

      // Refine thinkingStartedAt for hookless sessions using latest USER_INPUT in transcript
      if (!hookState && phase === "thinking" && disk.lastUserMessageAt && (!thinkingStartedAt || disk.lastUserMessageAt > thinkingStartedAt)) {
        thinkingStartedAt = disk.lastUserMessageAt;
      }

      this.walTrackers.set(cid, {
        invKey,
        walSize: disk.walSize,
        walMtimeMs: disk.walMtimeMs,
        lastDiskProgressAt: disk.lastDiskProgressAt,
      });

      // Fallback cancel correction from transcript.jsonl
      if (disk.canceledDetectedAt && ACTIVE_PHASES.has(phase) && (!thinkingStartedAt || disk.canceledDetectedAt >= thinkingStartedAt - 3000)) {
        phase = "canceled";
      }

      // Fallback zombie timeout for log-only sessions with no hook and no DB/LS info (> 30 min idle)
      if (!hookState && !lsConv && !summaryMeta && phase === "thinking" && thinkingStartedAt && now - thinkingStartedAt > 30 * 60 * 1000) {
        phase = "idle";
      }

      // Check user acknowledge (if acknowledged after latest event, hide from active)
      const ackAt = this.acknowledgedIds.get(cid);
      if (ackAt && (!lastEventAt || ackAt >= lastEventAt)) {
        if (ACTIVE_PHASES.has(phase)) phase = "idle";
      }

      const parentId =
        hookState?.rootConversationId && hookState.rootConversationId !== cid
          ? hookState.rootConversationId
          : lsConv?.metadata?.parentConversationId || summaryMeta?.parentConversationId || "";
      const isSubagent = Boolean(hookState?.isSubagent || lsConv?.metadata?.parentConversationId || summaryMeta?.isSubagent);
      const parentTitle = parentId ? summaryMap.get(parentId)?.title || lsMap.get(parentId)?.annotations?.title || "" : "";

      const hookNonFallback =
        hookState?.title && !hookState.title.startsWith("会话 (") && !hookState.title.startsWith("子任务 (")
          ? hookState.title
          : "";
      const primaryTitle =
        lsConv?.annotations?.title ||
        summaryMeta?.title ||
        lsConv?.state?.summary ||
        (isSubagent && parentTitle ? `子任务 · ${parentTitle}` : "") ||
        disk.lastUserMessage ||
        hookNonFallback ||
        "";
      const title = sanitizeUserText(primaryTitle, cid, isSubagent);

      const rawSnippet = disk.lastUserMessage || hookNonFallback || "";
      const subtitle = rawSnippet && rawSnippet !== title ? rawSnippet : "";
      const workspaceLabel = summaryMeta?.workspaceLabel || "";

      drafts.push({
        conversationId: cid,
        rootConversationId: parentId || cid,
        isSubagent,
        title,
        subtitle,
        workspaceLabel,
        modelName: hookState?.modelName || disk.lastModel || "",
        phase,
        invocationNum,
        thinkingStartedAt,
        phaseChangedAt: hookState?.phaseChangedAt ?? thinkingStartedAt ?? lastEventAt,
        lastEventAt: lastEventAt || summaryMeta?.lastModifiedAt || disk.lastStepAt || disk.transcriptMtimeMs || null,
        activeTools: hookState?.activeTools || [],
        lastError: hookState?.lastError || "",
        terminationReason: hookState?.terminationReason || "",
        disk,
      });
    }

    const thinkingCount = drafts.filter((d) => d.phase === "thinking").length;
    const anyPotentiallyStalled = drafts.some(
      (d) => d.phase === "thinking" && d.thinkingStartedAt && now - d.thinkingStartedAt >= this.config.warnThresholdSec * 1000,
    );

    const proxyStatus = await this.proxyProbe.poll(this.config.proxy, {
      forcePortCheck: anyPotentiallyStalled,
      now,
    });

    const proxyDown = this.config.proxy.portProbeEnabled && proxyStatus.portCheck && !proxyStatus.portCheck.reachable;
    const singleThinking = thinkingCount === 1;
    const clashConnected = Boolean(proxyStatus.controller?.enabled && proxyStatus.controller?.connected);
    const clashActiveBytes = Boolean(clashConnected && proxyStatus.controller.totalDownloadRateBps > 0);

    // Recent unattributed machine_generate retries (within last 60s)
    const recentLogRetries = logState.latestStreamRetries.filter((e) => now - e.ts <= 60_000);
    const latestSevereLogRetry = [...recentLogRetries]
      .reverse()
      .find((e) => e.isIdleTimeout || e.attempt >= this.config.retryBurstCount);

    let globalStreamAlert = null;
    if (proxyDown) {
      globalStreamAlert = {
        level: "proxy_down",
        message: `本地代理 ${this.config.proxy.host}:${this.config.proxy.port} 不可达 (${proxyStatus.portCheck.error || "连接失败"})`,
        ts: now,
      };
    } else if (latestSevereLogRetry && thinkingCount !== 1) {
      globalStreamAlert = {
        level: "disconnected",
        message: `全局流日志检测到重试失败: ${latestSevereLogRetry.summary}`,
        ts: latestSevereLogRetry.ts,
      };
    }

    // Second pass: evaluate per-session health & trigger deduplicated alerts
    const evaluated = [];
    const canNotify = this.notifier.isLeader(now);
    const proxyDownThinkingSessions = [];

    for (const d of drafts) {
      const result = this.#evaluateSession(d, {
        now,
        proxyDown,
        singleThinking,
        clashConnected,
        clashActiveBytes,
        proxyStatus,
        latestSevereLogRetry,
      });
      evaluated.push(result);

      if (result.health === "proxy_down") {
        proxyDownThinkingSessions.push(result);
      } else if (canNotify && (result.health === "stalled" || result.health === "disconnected")) {
        this.#maybeAlertSession(result, now);
      }
    }

    // Aggregated global proxy_down toast (1 toast total instead of N toasts for N sessions)
    if (canNotify && proxyDownThinkingSessions.length > 0) {
      const eligible = proxyDownThinkingSessions.filter((s) => !s.isSubagent || this.config.alertOnSubagents);
      if (eligible.length > 0) {
        this.#maybeAlertGlobal(
          "proxy_down",
          {
            title: "Antigravity 本地代理已断开",
            body: `${this.config.proxy.host}:${this.config.proxy.port} 不可达，影响 ${eligible.length} 个正在思考的会话`,
            level: "proxy_down",
          },
          now,
        );
      }
    } else if (canNotify && globalStreamAlert?.level === "disconnected" && thinkingCount >= 2) {
      this.#maybeAlertGlobal(
        "global_stream_retry",
        {
          title: "Antigravity 检测到流重试失败",
          body: globalStreamAlert.message,
          level: "disconnected",
        },
        now,
      );
    }

    evaluated.sort((a, b) => {
      const ra = HEALTH_RANK[a.health] ?? 99;
      const rb = HEALTH_RANK[b.health] ?? 99;
      if (ra !== rb) return ra - rb;
      return (b.lastEventAt || 0) - (a.lastEventAt || 0);
    });

    const activeSessions = evaluated.filter((s) => ACTIVE_PHASES.has(s.phase));
    const recentFinished = evaluated
      .filter((s) => !ACTIVE_PHASES.has(s.phase) && (!s.lastEventAt || now - s.lastEventAt <= 24 * 3600 * 1000))
      .slice(0, 10);

    const alertCount = activeSessions.filter((s) =>
      ["proxy_down", "disconnected", "stalled"].includes(s.health),
    ).length;

    const snapshot = {
      generatedAt: now,
      enginePid: process.pid,
      isLeader: canNotify,
      summary: {
        activeCount: activeSessions.length,
        thinkingCount,
        alertCount,
        hasGlobalAlert: Boolean(globalStreamAlert),
      },
      globalStreamAlert,
      proxy: proxyStatus,
      activeSessions,
      recentFinished,
      streamLogs: logState.recentEvents.slice(-25).reverse(),
      alertHistory: readAlertLog(this.paths.alertsPath, 30),
      config: redactConfig(this.config),
    };

    this.lastSnapshot = snapshot;
    this.#persistSnapshot(snapshot);
    return snapshot;
  }

  #evaluateSession(d, ctx) {
    const { now, proxyDown, singleThinking, clashConnected, clashActiveBytes, proxyStatus, latestSevereLogRetry } = ctx;
    const cfg = this.config;
    const disk = d.disk;

    const baseProgressAt = Math.max(
      d.thinkingStartedAt || 0,
      disk.lastDiskProgressAt && d.thinkingStartedAt && disk.lastDiskProgressAt >= d.thinkingStartedAt
        ? disk.lastDiskProgressAt
        : 0,
    );
    const thinkingElapsedSec = d.phase === "thinking" && d.thinkingStartedAt ? Math.max(0, Math.round((now - d.thinkingStartedAt) / 1000)) : 0;
    const silentSec = d.phase === "thinking" && baseProgressAt ? Math.max(0, Math.round((now - baseProgressAt) / 1000)) : 0;

    let health = d.phase;
    let diagnosis = "";

    if (d.phase === "thinking") {
      if (proxyDown) {
        health = "proxy_down";
        diagnosis = `本地代理 ${cfg.proxy.host}:${cfg.proxy.port} 不可达 (${proxyStatus.portCheck?.error || "断开"})`;
      } else if (disk.activeApiError) {
        const err = disk.activeApiError;
        const sinceFirstSec = Math.max(0, Math.round((now - err.firstAt) / 1000));
        if (err.isIdleTimeout) {
          health = "disconnected";
          diagnosis = `触发 5 分钟流空闲超时 (attempt ${err.maxAttempt}): ${err.message.slice(0, 100)}`;
        } else if (err.maxAttempt >= cfg.retryBurstCount || sinceFirstSec >= cfg.transientRetryGraceSec) {
          health = "disconnected";
          diagnosis = `连续流断连重试失败 (attempt ${err.maxAttempt}, 持续 ${sinceFirstSec}s): ${err.message.slice(0, 90)}`;
        } else {
          health = "retrying";
          diagnosis = `瞬时重试中 (attempt ${err.maxAttempt}, ${sinceFirstSec}s): ${err.message.slice(0, 90)}`;
        }
      } else if (
        singleThinking &&
        latestSevereLogRetry &&
        (!d.thinkingStartedAt || latestSevereLogRetry.ts >= d.thinkingStartedAt - 2000)
      ) {
        health = "disconnected";
        diagnosis = `日志检测到流失败重试: ${latestSevereLogRetry.summary}`;
      } else if (
        singleThinking &&
        clashConnected &&
        ((proxyStatus.controller.zeroStreamsSince && now - proxyStatus.controller.zeroStreamsSince >= 15_000) ||
          (proxyStatus.controller.zeroBytesSince && now - proxyStatus.controller.zeroBytesSince >= cfg.stallThresholdSec * 1000))
      ) {
        health = "disconnected";
        diagnosis =
          proxyStatus.controller.activeStreamCount === 0
            ? `代理已无活跃 LLM 连接 (持续 ${Math.round((now - proxyStatus.controller.zeroStreamsSince) / 1000)}s)`
            : `代理 LLM 连接持续 0 B/s (${Math.round((now - proxyStatus.controller.zeroBytesSince) / 1000)}s)`;
      } else if (silentSec >= cfg.stallThresholdSec) {
        if (singleThinking && clashActiveBytes) {
          health = "slow_thinking";
          diagnosis = `长思考中 (已 ${thinkingElapsedSec}s · 代理下行 ${(proxyStatus.controller.totalDownloadRateBps / 1024).toFixed(1)} KB/s 活跃)`;
        } else {
          health = "stalled";
          diagnosis = `等待模型流已静默 ${silentSec}s（超过 ${cfg.stallThresholdSec}s 阈值，无新磁盘活性）`;
        }
      } else if (silentSec >= cfg.warnThresholdSec) {
        health = "slow_thinking";
        diagnosis = `慢思考观察中 (已静默 ${silentSec}s)`;
      } else {
        health = "thinking";
        diagnosis = `正在等待模型思考/输出 (${thinkingElapsedSec}s)`;
      }
    } else if (d.phase === "waiting_user") {
      diagnosis = "等待用户回答/确认 (已暂停断流计时)";
    } else if (d.phase === "tool") {
      const names = d.activeTools.map((t) => t.name).slice(0, 3).join(", ");
      diagnosis = `正在执行本地工具: ${names || "tool"} (已暂停断流计时)`;
    } else if (d.phase === "post_tool" || d.phase === "between_turns") {
      diagnosis = "工具完成，等待下一轮调度";
    } else if (d.phase === "error") {
      diagnosis = d.lastError ? `任务出错停止: ${d.lastError.slice(0, 90)}` : "任务出错停止";
    } else if (d.phase === "canceled") {
      diagnosis = "已取消";
    } else {
      diagnosis = "空闲";
    }

    return {
      conversationId: d.conversationId,
      rootConversationId: d.rootConversationId,
      isSubagent: d.isSubagent,
      title: d.title,
      subtitle: d.subtitle || "",
      workspaceLabel: d.workspaceLabel || "",
      modelName: d.modelName,
      phase: d.phase,
      health,
      diagnosis,
      invocationNum: d.invocationNum,
      thinkingElapsedSec,
      silentSec,
      lastDiskProgressAt: disk.lastDiskProgressAt,
      lastEventAt: d.lastEventAt,
      contextTokens: disk.contextTokens,
      contextRisk: disk.contextRisk,
      activeTools: d.activeTools,
      activeApiError: disk.activeApiError,
    };
  }

  #maybeAlertSession(session, now) {
    if (session.isSubagent && !this.config.alertOnSubagents) return;
    const invKey = `${session.conversationId}#${session.invocationNum}`;
    const prevLevel = this.sentSessionAlerts.get(invKey) || "none";
    const nextRank = SEVERITY_ORDER[session.health] || 0;
    const prevRank = SEVERITY_ORDER[prevLevel] || 0;
    if (nextRank <= prevRank) return;

    // Cross-turn cooldown does not block an escalation within the same invocation
    const isEscalation = prevRank > 0 && nextRank > prevRank;
    const lastAt = this.lastSessionAlertAt.get(session.conversationId) || 0;
    if (!isEscalation && lastAt && now - lastAt < this.config.alertCooldownSec * 1000 && prevRank === 0) {
      // Allow immediate alert on a fresh invocation if severity is disconnected, otherwise respect cooldown
      if (session.health !== "disconnected") return;
    }

    this.sentSessionAlerts.set(invKey, session.health);
    this.lastSessionAlertAt.set(session.conversationId, now);

    const title =
      session.health === "disconnected"
        ? `断流警报 · ${session.title.slice(0, 28)}`
        : `疑似卡死 · ${session.title.slice(0, 28)}`;
    const ctxNote = session.contextTokens ? ` | 上下文 ${Math.round(session.contextTokens / 1000)}K` : "";
    const body = `${session.diagnosis}${ctxNote}`;
    const record = {
      ts: now,
      level: session.health,
      conversationId: session.conversationId,
      sessionTitle: session.title,
      title,
      body,
    };

    this.notifier.send({ ...record, config: this.config });
    appendAlertLog(this.paths.alertsPath, record);
  }

  #maybeAlertGlobal(key, { title, body, level }, now) {
    const lastAt = this.lastGlobalAlertAt.get(key) || 0;
    if (lastAt && now - lastAt < this.config.alertCooldownSec * 1000) return;
    this.lastGlobalAlertAt.set(key, now);
    const record = { ts: now, level, conversationId: null, sessionTitle: "全局", title, body };
    this.notifier.send({ ...record, config: this.config });
    appendAlertLog(this.paths.alertsPath, record);
  }

  #persistSnapshot(snapshot) {
    try {
      fs.mkdirSync(path.dirname(this.paths.snapshotPath), { recursive: true });
      const tmp = `${this.paths.snapshotPath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(snapshot, null, 2), "utf8");
      fs.renameSync(tmp, this.paths.snapshotPath);
    } catch {
      // Non-fatal
    }
  }

  getSnapshot() {
    return this.lastSnapshot;
  }

  shutdown() {
    this.notifier.release();
  }
}
