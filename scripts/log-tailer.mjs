import fs from "node:fs";

const GLOG_TS_RE = /\b([IWEF])(\d{2})(\d{2})\s+(\d{2}):(\d{2}):(\d{2})\.(\d+)\s+(\d+)\s+([^\]]+)\]\s*(.*)$/;
const MACHINE_RETRY_RE = /machine_generate\.go:\d+\]\s*Run:\s*attempt\s+(\d+)\s+failed\s+\((.+)\),\s*retrying in\s+([^\r\n]+)/i;
const HTTP_SSE_RE = /http_helpers\.go:\d+\]\s*URL:\s*(https:\/\/[^\s]+streamGenerateContent\?alt=sse)\s+Trace:\s*(0x[0-9a-f]+)(?:\s+ResponseID:\s*([^\s]+))?/i;
const SEND_USER_RE = /SEND_USER_CASCADE_MESSAGE_LATENCY.*cascade_id:([0-9a-f-]{36})/i;
const CANCEL_RE = /(?:CancelCascadeInvocation|RevertToCascadeStep)\s+requested:\s*cascade_id="?([0-9a-f-]{36})"?/i;
const NET_WARN_RE = /(?:fetchAvailableModels|loadCodeAssist|Singleflight refresh failed).*?(?:EOF|timeout|wsasend|connection reset|UNAVAILABLE)/i;

function parseGlogTimestamp(line, nowMs = Date.now()) {
  const m = line.match(GLOG_TS_RE);
  if (!m) return { ts: nowMs, level: "I", goroutine: "", body: line };
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hh = Number(m[4]);
  const mm = Number(m[5]);
  const ss = Number(m[6]);
  const ms = Number(m[7].slice(0, 3).padEnd(3, "0"));
  const nowDate = new Date(nowMs);
  let year = nowDate.getFullYear();
  const candidate = new Date(year, month - 1, day, hh, mm, ss, ms);
  if (candidate.getTime() - nowMs > 48 * 3600 * 1000) {
    candidate.setFullYear(year - 1);
  }
  return {
    ts: candidate.getTime(),
    level: m[1],
    goroutine: m[8],
    source: m[9],
    body: m[10],
  };
}

export function parseLogLine(line, nowMs = Date.now()) {
  if (!line || line.length < 10) return null;
  const parsed = parseGlogTimestamp(line, nowMs);

  const retryMatch = line.match(MACHINE_RETRY_RE);
  if (retryMatch) {
    const attempt = Number(retryMatch[1]);
    const reason = retryMatch[2].trim();
    const retryIn = retryMatch[3].trim();
    const isIdleTimeout = /stream idle timeout/i.test(reason);
    return {
      ts: parsed.ts,
      kind: "stream_retry",
      goroutine: parsed.goroutine,
      attempt: Number.isFinite(attempt) ? attempt : 1,
      isIdleTimeout,
      retryIn,
      reason,
      summary: isIdleTimeout
        ? `流空闲超时重试 (attempt ${attempt}, ${retryIn} 后重试)`
        : `流请求失败重试 (attempt ${attempt}: ${reason.slice(0, 90)})`,
      raw: line.slice(0, 260),
    };
  }

  const sseMatch = line.match(HTTP_SSE_RE);
  if (sseMatch) {
    return {
      ts: parsed.ts,
      kind: "sse_request",
      goroutine: parsed.goroutine,
      trace: sseMatch[2],
      responseId: sseMatch[3] || "",
      summary: `SSE 流请求发起 (${sseMatch[2]})`,
      raw: line.slice(0, 240),
    };
  }

  const cancelMatch = line.match(CANCEL_RE);
  if (cancelMatch) {
    return {
      ts: parsed.ts,
      kind: "user_cancel",
      cascadeId: cancelMatch[1].toLowerCase(),
      summary: `用户取消/回退会话 (${cancelMatch[1].slice(0, 8)})`,
      raw: line.slice(0, 240),
    };
  }

  const sendMatch = line.match(SEND_USER_RE);
  if (sendMatch) {
    return {
      ts: parsed.ts,
      kind: "user_message",
      cascadeId: sendMatch[1].toLowerCase(),
      summary: `发送用户消息 (${sendMatch[1].slice(0, 8)})`,
      raw: line.slice(0, 240),
    };
  }

  if (NET_WARN_RE.test(line)) {
    return {
      ts: parsed.ts,
      kind: "network_warning",
      summary: `后台接口网络抖动: ${parsed.body.slice(0, 100)}`,
      raw: line.slice(0, 240),
    };
  }

  return null;
}

export class LogTailer {
  constructor({ logPath, maxEvents = 80, initialTailBytes = 65536 } = {}) {
    this.logPath = logPath;
    this.maxEvents = maxEvents;
    this.initialTailBytes = initialTailBytes;
    this.initialized = false;
    this.offset = 0;
    this.remainder = "";
    this.recentEvents = [];
    this.cascadeSignals = new Map();
  }

  setLogPath(logPath) {
    if (logPath !== this.logPath) {
      this.logPath = logPath;
      this.initialized = false;
      this.offset = 0;
      this.remainder = "";
    }
  }

  poll(nowMs = Date.now()) {
    const newEvents = [];
    if (!this.logPath || !fs.existsSync(this.logPath)) {
      return this.#result(newEvents);
    }

    let fd;
    try {
      const stat = fs.statSync(this.logPath);
      const size = stat.size;

      let droppedFirstLine = false;
      if (!this.initialized) {
        this.initialized = true;
        if (size > this.initialTailBytes) {
          this.offset = size - this.initialTailBytes;
          droppedFirstLine = true;
        } else {
          this.offset = 0;
        }
      } else if (size < this.offset) {
        // Log truncated/recreated (e.g. Antigravity restart)
        this.offset = 0;
        this.remainder = "";
      }

      if (size <= this.offset) {
        return this.#result(newEvents);
      }

      const toRead = Math.min(size - this.offset, 512 * 1024);
      const buf = Buffer.allocUnsafe(toRead);
      fd = fs.openSync(this.logPath, "r");
      const bytesRead = fs.readSync(fd, buf, 0, toRead, this.offset);
      this.offset += bytesRead;

      const chunk = this.remainder + buf.subarray(0, bytesRead).toString("utf8");
      const parts = chunk.split(/\r?\n/);
      this.remainder = parts.pop() ?? "";
      const lines = droppedFirstLine ? parts.slice(1) : parts;

      for (const line of lines) {
        const ev = parseLogLine(line, nowMs);
        if (!ev) continue;
        newEvents.push(ev);
        this.recentEvents.push(ev);
        if (ev.cascadeId) {
          const prev = this.cascadeSignals.get(ev.cascadeId) || {};
          if (ev.kind === "user_message") prev.lastUserMsgAt = Math.max(prev.lastUserMsgAt || 0, ev.ts);
          if (ev.kind === "user_cancel") prev.lastCancelAt = Math.max(prev.lastCancelAt || 0, ev.ts);
          this.cascadeSignals.set(ev.cascadeId, prev);
        }
      }

      if (this.recentEvents.length > this.maxEvents) {
        this.recentEvents = this.recentEvents.slice(-this.maxEvents);
      }
    } catch {
      // Tolerate transient lock/read errors
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {}
      }
    }

    return this.#result(newEvents);
  }

  #result(newEvents) {
    const latestStreamRetries = this.recentEvents.filter((e) => e.kind === "stream_retry").slice(-10);
    return {
      newEvents,
      recentEvents: [...this.recentEvents],
      latestStreamRetries,
      cascadeSignals: this.cascadeSignals,
    };
  }
}
