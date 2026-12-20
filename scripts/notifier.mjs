import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const TOAST_PS1 = path.join(__dirname, "toast.ps1");

const SOUND_BY_LEVEL = {
  disconnected: "ms-winsoundevent:Notification.Reminder",
  proxy_down: "ms-winsoundevent:Notification.Reminder",
  stalled: "ms-winsoundevent:Notification.Default",
  test: "ms-winsoundevent:Notification.Default",
};

export class LeaderLock {
  constructor(lockPath, { renewIntervalMs = 5000, staleMs = 15000 } = {}) {
    this.lockPath = lockPath;
    this.renewIntervalMs = renewIntervalMs;
    this.staleMs = staleMs;
    this.pid = process.pid;
    this.lastRenewAt = 0;
    this.held = false;
  }

  tryAcquireOrRenew(now = Date.now()) {
    if (!this.lockPath) return true;
    if (this.held && now - this.lastRenewAt < this.renewIntervalMs) {
      return true;
    }
    try {
      fs.mkdirSync(path.dirname(this.lockPath), { recursive: true });
      let current = null;
      if (fs.existsSync(this.lockPath)) {
        try {
          current = JSON.parse(fs.readFileSync(this.lockPath, "utf8"));
        } catch {
          current = null;
        }
      }

      if (current && current.pid !== this.pid) {
        const age = now - (Number(current.heartbeatMs) || 0);
        if (age < this.staleMs && this.#isPidAlive(current.pid)) {
          this.held = false;
          return false;
        }
      }

      const next = { pid: this.pid, heartbeatMs: now };
      const tmp = `${this.lockPath}.${this.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(next), "utf8");
      fs.renameSync(tmp, this.lockPath);
      this.held = true;
      this.lastRenewAt = now;
      return true;
    } catch {
      return false;
    }
  }

  release() {
    if (!this.lockPath || !this.held) return;
    try {
      if (fs.existsSync(this.lockPath)) {
        const cur = JSON.parse(fs.readFileSync(this.lockPath, "utf8"));
        if (cur?.pid === this.pid) fs.unlinkSync(this.lockPath);
      }
    } catch {}
    this.held = false;
  }

  #isPidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }
}

export function sendWindowsToast({ title, body, level = "stalled", config }) {
  const cfg = config || {};
  const toastEnabled = cfg.toastEnabled !== false;
  const soundEnabled = cfg.soundEnabled !== false;
  if (cfg.muted && level !== "test") return false;
  if (!toastEnabled && !soundEnabled) return false;

  const payload = {
    title: String(title || "Antigravity 断流监控"),
    body: String(body || ""),
    toastEnabled,
    soundEnabled,
    soundUri: SOUND_BY_LEVEL[level] || SOUND_BY_LEVEL.stalled,
  };
  const b64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64");

  try {
    const child = spawn(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-WindowStyle",
        "Hidden",
        "-File",
        TOAST_PS1,
        "-PayloadBase64",
        b64,
      ],
      { detached: true, stdio: "ignore", windowsHide: true },
    );
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export function appendAlertLog(alertsPath, record, maxEntries = 500) {
  if (!alertsPath) return;
  try {
    fs.mkdirSync(path.dirname(alertsPath), { recursive: true });
    fs.appendFileSync(alertsPath, JSON.stringify(record) + "\n", "utf8");
    const lines = fs
      .readFileSync(alertsPath, "utf8")
      .split(/\r?\n/)
      .filter((l) => l.trim().length > 0);
    if (lines.length > maxEntries) {
      fs.writeFileSync(alertsPath, lines.slice(-maxEntries).join("\n") + "\n", "utf8");
    }
  } catch {
    // Best-effort log persistence
  }
}

export function readAlertLog(alertsPath, limit = 50) {
  if (!alertsPath || !fs.existsSync(alertsPath)) return [];
  try {
    const lines = fs
      .readFileSync(alertsPath, "utf8")
      .split(/\r?\n/)
      .filter((l) => l.trim().length > 0);
    const out = [];
    for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
      try {
        out.push(JSON.parse(lines[i]));
      } catch {}
    }
    return out;
  } catch {
    return [];
  }
}

export function clearAlertLog(alertsPath) {
  if (!alertsPath) return;
  try {
    fs.mkdirSync(path.dirname(alertsPath), { recursive: true });
    fs.writeFileSync(alertsPath, "", "utf8");
  } catch {}
}

export function createNotifier(leaderLockPath) {
  const lock = new LeaderLock(leaderLockPath);
  return {
    isLeader(now = Date.now()) {
      return lock.tryAcquireOrRenew(now);
    },
    send({ title, body, level, config }) {
      return sendWindowsToast({ title, body, level, config });
    },
    release() {
      lock.release();
    },
  };
}
