import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const PROJECT_ROOT = path.resolve(__dirname, "..");

export const DEFAULT_CONFIG = Object.freeze({
  pollIntervalMs: 3000,
  warnThresholdSec: 60,
  stallThresholdSec: 120,
  retryBurstCount: 2,
  transientRetryGraceSec: 30,
  alertCooldownSec: 60,
  toastEnabled: true,
  soundEnabled: true,
  muted: false,
  alertOnSubagents: false,
  proxy: Object.freeze({
    portProbeEnabled: true,
    host: "127.0.0.1",
    port: 7897,
    controllerEnabled: false,
    controllerUrl: "http://127.0.0.1:9090",
    controllerSecret: "",
    matchHostPattern: "cloudcode-pa.googleapis.com",
    excludeHostPattern: "jetski-webchannel",
  }),
  paths: Object.freeze({
    languageServerLog: "",
    conversationsDir: "",
    brainDir: "",
    summariesDb: "",
    annotationsDir: "",
  }),
});

function toInt(val, fallback, min, max) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function toBool(val, fallback) {
  return typeof val === "boolean" ? val : fallback;
}

function toStr(val, fallback) {
  return typeof val === "string" ? val.trim() : fallback;
}

export function normalizeConfig(raw, base = DEFAULT_CONFIG) {
  const src = raw && typeof raw === "object" ? raw : {};
  const baseProxy = base.proxy || DEFAULT_CONFIG.proxy;
  const srcProxy = src.proxy && typeof src.proxy === "object" ? src.proxy : {};
  const basePaths = base.paths || DEFAULT_CONFIG.paths;
  const srcPaths = src.paths && typeof src.paths === "object" ? src.paths : {};

  const warnThresholdSec = toInt(src.warnThresholdSec, base.warnThresholdSec, 10, 3600);
  const rawStall = toInt(src.stallThresholdSec, base.stallThresholdSec, 15, 7200);
  const stallThresholdSec = Math.max(rawStall, warnThresholdSec + 10);

  const hasSecretKey = Object.prototype.hasOwnProperty.call(srcProxy, "controllerSecret");
  const controllerSecret =
    hasSecretKey && typeof srcProxy.controllerSecret === "string"
      ? srcProxy.controllerSecret.trim()
      : baseProxy.controllerSecret;

  const rawUrl = toStr(srcProxy.controllerUrl, baseProxy.controllerUrl);
  const controllerUrl = rawUrl.replace(/\/+$/, "") || DEFAULT_CONFIG.proxy.controllerUrl;

  return {
    pollIntervalMs: toInt(src.pollIntervalMs, base.pollIntervalMs, 1000, 30000),
    warnThresholdSec,
    stallThresholdSec,
    retryBurstCount: toInt(src.retryBurstCount, base.retryBurstCount, 1, 10),
    transientRetryGraceSec: toInt(src.transientRetryGraceSec, base.transientRetryGraceSec, 5, 300),
    alertCooldownSec: toInt(src.alertCooldownSec, base.alertCooldownSec, 10, 3600),
    toastEnabled: toBool(src.toastEnabled, base.toastEnabled),
    soundEnabled: toBool(src.soundEnabled, base.soundEnabled),
    muted: toBool(src.muted, base.muted),
    alertOnSubagents: toBool(src.alertOnSubagents, base.alertOnSubagents),
    proxy: {
      portProbeEnabled: toBool(srcProxy.portProbeEnabled, baseProxy.portProbeEnabled),
      host: toStr(srcProxy.host, baseProxy.host) || "127.0.0.1",
      port: toInt(srcProxy.port, baseProxy.port, 1, 65535),
      controllerEnabled: toBool(srcProxy.controllerEnabled, baseProxy.controllerEnabled),
      controllerUrl,
      controllerSecret,
      matchHostPattern: toStr(srcProxy.matchHostPattern, baseProxy.matchHostPattern) || "cloudcode-pa.googleapis.com",
      excludeHostPattern: toStr(srcProxy.excludeHostPattern, baseProxy.excludeHostPattern),
    },
    paths: {
      languageServerLog: toStr(srcPaths.languageServerLog, basePaths.languageServerLog),
      conversationsDir: toStr(srcPaths.conversationsDir, basePaths.conversationsDir),
      brainDir: toStr(srcPaths.brainDir, basePaths.brainDir),
      summariesDb: toStr(srcPaths.summariesDb, basePaths.summariesDb),
      annotationsDir: toStr(srcPaths.annotationsDir, basePaths.annotationsDir),
    },
  };
}

export function getDefaultConfigPath(env = process.env) {
  if (env.STREAM_WATCHDOG_CONFIG_PATH) return env.STREAM_WATCHDOG_CONFIG_PATH;
  return path.join(PROJECT_ROOT, "config.json");
}

export function resolvePaths(config = DEFAULT_CONFIG, env = process.env) {
  const userHome = env.USERPROFILE || env.HOME || os.homedir();
  const appData = env.APPDATA || path.join(userHome, "AppData", "Roaming");
  const dataDir = env.STREAM_WATCHDOG_DATA_DIR || path.join(PROJECT_ROOT, "data");
  const cfgPaths = config?.paths || {};

  const agyBase = path.join(userHome, ".gemini", "antigravity");
  const hasCustomConvRoot = Boolean(cfgPaths.conversationsDir || cfgPaths.brainDir);

  return {
    projectRoot: PROJECT_ROOT,
    configPath: getDefaultConfigPath(env),
    dataDir,
    eventsDir: path.join(dataDir, "events"),
    alertsPath: path.join(dataDir, "alerts.jsonl"),
    snapshotPath: path.join(dataDir, "runtime-snapshot.json"),
    leaderLockPath: path.join(dataDir, "leader.lock"),
    languageServerLog:
      cfgPaths.languageServerLog || path.join(appData, "Antigravity", "logs", "language_server.log"),
    conversationsDir:
      cfgPaths.conversationsDir || path.join(agyBase, "conversations"),
    brainDir:
      cfgPaths.brainDir || path.join(agyBase, "brain"),
    summariesDb:
      cfgPaths.summariesDb || (hasCustomConvRoot ? "" : path.join(agyBase, "conversation_summaries.db")),
    annotationsDir:
      cfgPaths.annotationsDir || (hasCustomConvRoot ? "" : path.join(agyBase, "annotations")),
  };
}

function writeJsonAtomic(filePath, obj) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(obj, null, 2) + "\n", "utf8");
  fs.renameSync(tmpPath, filePath);
}

export function loadConfig(configPath = getDefaultConfigPath()) {
  if (!fs.existsSync(configPath)) {
    const initial = normalizeConfig({}, DEFAULT_CONFIG);
    try {
      writeJsonAtomic(configPath, initial);
    } catch {
      // Ignore write failures in read-only test scenarios
    }
    return initial;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, "utf8"));
    return normalizeConfig(raw, DEFAULT_CONFIG);
  } catch {
    return normalizeConfig({}, DEFAULT_CONFIG);
  }
}

export function saveConfig(patch, configPath = getDefaultConfigPath()) {
  const current = loadConfig(configPath);
  const next = normalizeConfig(patch, current);
  writeJsonAtomic(configPath, next);
  return next;
}

export function redactConfig(config) {
  const normalized = normalizeConfig(config, DEFAULT_CONFIG);
  const { controllerSecret, ...publicProxy } = normalized.proxy;
  return {
    ...normalized,
    proxy: {
      ...publicProxy,
      controllerSecretConfigured: Boolean(controllerSecret && controllerSecret.length > 0),
    },
  };
}
