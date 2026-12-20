import net from "node:net";

export function probeTcpPort(host, port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const started = Date.now();
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const socket = net.createConnection({ host, port });
    socket.setTimeout(timeoutMs);

    socket.once("connect", () => {
      const latencyMs = Date.now() - started;
      socket.destroy();
      done({ reachable: true, latencyMs, checkedAt: Date.now() });
    });

    socket.once("timeout", () => {
      socket.destroy();
      done({ reachable: false, latencyMs: null, checkedAt: Date.now(), error: "连接超时" });
    });

    socket.once("error", (err) => {
      socket.destroy();
      done({
        reachable: false,
        latencyMs: null,
        checkedAt: Date.now(),
        error: err?.code || err?.message || "连接失败",
      });
    });
  });
}

function buildAuthHeaders(secret) {
  const headers = { Accept: "application/json" };
  if (secret) headers.Authorization = `Bearer ${secret}`;
  return headers;
}

async function fetchJsonWithTimeout(url, headers, timeoutMs = 1500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers, signal: controller.signal });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function hostMatches(host, includePattern, excludePattern) {
  const h = String(host || "").toLowerCase();
  if (!h) return false;
  if (excludePattern) {
    const excludes = String(excludePattern)
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (excludes.some((ex) => h.includes(ex))) return false;
  }
  const includes = String(includePattern || "cloudcode-pa.googleapis.com")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return includes.some((inc) => h.includes(inc));
}

export class ProxyProbe {
  constructor() {
    this.lastPortCheck = null;
    this.lastPortCheckAt = 0;
    this.prevConnBytes = new Map();
    this.prevPollAt = null;
    this.lastByteReceivedAt = null;
    this.zeroStreamsSince = null;
    this.zeroBytesSince = null;
  }

  async poll(proxyConfig, { forcePortCheck = false, now = Date.now() } = {}) {
    const cfg = proxyConfig || {};

    let portCheck = this.lastPortCheck;
    if (cfg.portProbeEnabled !== false) {
      if (forcePortCheck || !portCheck || now - this.lastPortCheckAt >= 10000) {
        portCheck = await probeTcpPort(cfg.host || "127.0.0.1", cfg.port || 7897, 800);
        this.lastPortCheck = portCheck;
        this.lastPortCheckAt = now;
      }
    } else {
      portCheck = { reachable: true, skipped: true, latencyMs: null, checkedAt: now };
    }

    if (!cfg.controllerEnabled) {
      this.prevConnBytes.clear();
      this.prevPollAt = null;
      this.zeroStreamsSince = null;
      this.zeroBytesSince = null;
      return {
        portCheck,
        controller: {
          enabled: false,
          connected: false,
          activeStreamCount: 0,
          totalDownloadRateBps: 0,
          lastByteReceivedAt: null,
          zeroStreamsSince: null,
          zeroBytesSince: null,
          checkedAt: now,
          connections: [],
        },
      };
    }

    const baseUrl = String(cfg.controllerUrl || "http://127.0.0.1:9090").replace(/\/+$/, "");
    try {
      const data = await fetchJsonWithTimeout(
        `${baseUrl}/connections`,
        buildAuthHeaders(cfg.controllerSecret || ""),
        1500,
      );
      const rawConns = Array.isArray(data?.connections) ? data.connections : [];
      const matched = rawConns.filter((c) =>
        hostMatches(c?.metadata?.host, cfg.matchHostPattern, cfg.excludeHostPattern),
      );

      const deltaSec = this.prevPollAt && now > this.prevPollAt ? (now - this.prevPollAt) / 1000 : null;
      const nextBytes = new Map();
      let totalDownloadRateBps = 0;
      const connections = [];

      for (const c of matched) {
        const id = String(c.id || "");
        const download = Number(c.download) || 0;
        nextBytes.set(id, download);
        let rate = 0;
        if (deltaSec && this.prevConnBytes.has(id)) {
          const diff = Math.max(0, download - this.prevConnBytes.get(id));
          rate = Math.round(diff / deltaSec);
        }
        totalDownloadRateBps += rate;
        connections.push({
          id,
          host: String(c?.metadata?.host || ""),
          download,
          downloadRateBps: rate,
          start: c.start || null,
        });
      }

      const hadPrev = this.prevPollAt !== null;
      this.prevConnBytes = nextBytes;
      this.prevPollAt = now;

      if (matched.length === 0) {
        if (this.zeroStreamsSince === null) this.zeroStreamsSince = now;
        this.zeroBytesSince = null;
      } else {
        this.zeroStreamsSince = null;
        if (totalDownloadRateBps > 0) {
          this.lastByteReceivedAt = now;
          this.zeroBytesSince = null;
        } else if (hadPrev && this.zeroBytesSince === null) {
          this.zeroBytesSince = now;
        }
      }

      return {
        portCheck,
        controller: {
          enabled: true,
          connected: true,
          activeStreamCount: matched.length,
          totalDownloadRateBps,
          lastByteReceivedAt: this.lastByteReceivedAt,
          zeroStreamsSince: this.zeroStreamsSince,
          zeroBytesSince: this.zeroBytesSince,
          checkedAt: now,
          connections,
        },
      };
    } catch (err) {
      return {
        portCheck,
        controller: {
          enabled: true,
          connected: false,
          activeStreamCount: 0,
          totalDownloadRateBps: 0,
          lastByteReceivedAt: this.lastByteReceivedAt,
          zeroStreamsSince: null,
          zeroBytesSince: null,
          checkedAt: now,
          error: err?.name === "AbortError" ? "请求超时" : err?.message || "无法连接外部控制 API",
          connections: [],
        },
      };
    }
  }

  async testController(proxyConfig) {
    const cfg = proxyConfig || {};
    const portCheck = await probeTcpPort(cfg.host || "127.0.0.1", cfg.port || 7897, 800);
    const baseUrl = String(cfg.controllerUrl || "http://127.0.0.1:9090").replace(/\/+$/, "");

    if (!cfg.controllerUrl) {
      return {
        portCheck,
        controller: {
          enabled: Boolean(cfg.controllerEnabled),
          reachable: false,
          activeStreamCount: 0,
          totalDownloadRateBps: 0,
          error: "未填写 Clash/Mihomo 外部控制地址",
        },
      };
    }

    try {
      const headers = buildAuthHeaders(cfg.controllerSecret || "");
      const [ver, conns] = await Promise.all([
        fetchJsonWithTimeout(`${baseUrl}/version`, headers, 1500),
        fetchJsonWithTimeout(`${baseUrl}/connections`, headers, 1500),
      ]);
      const rawConns = Array.isArray(conns?.connections) ? conns.connections : [];
      const matched = rawConns.filter((c) =>
        hostMatches(c?.metadata?.host, cfg.matchHostPattern, cfg.excludeHostPattern),
      );
      return {
        portCheck,
        controller: {
          enabled: Boolean(cfg.controllerEnabled),
          reachable: true,
          version: ver?.version || "unknown",
          meta: Boolean(ver?.meta),
          activeStreamCount: matched.length,
          totalConnections: rawConns.length,
          totalDownloadRateBps: 0,
        },
      };
    } catch (err) {
      return {
        portCheck,
        controller: {
          enabled: Boolean(cfg.controllerEnabled),
          reachable: false,
          activeStreamCount: 0,
          totalDownloadRateBps: 0,
          error: err?.name === "AbortError" ? "外部控制 API 连接超时" : err?.message || "连接失败",
          hint: "部分代理客户端（如 FlClash 等）默认不开放 HTTP 外部控制端口；如需流量速率探测，请在代理设置中开启 external-controller 并填入对应地址与密钥。",
        },
      };
    }
  }
}
