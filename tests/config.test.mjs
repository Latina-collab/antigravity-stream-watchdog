import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_CONFIG,
  loadConfig,
  saveConfig,
  redactConfig,
  resolvePaths,
} from "../scripts/config.mjs";

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "sw-config-"));
}

test("loadConfig creates defaults when missing and merges partial files", () => {
  const dir = makeTempDir();
  const cfgPath = path.join(dir, "config.json");
  const cfg = loadConfig(cfgPath);
  assert.equal(cfg.warnThresholdSec, 60);
  assert.equal(cfg.stallThresholdSec, 120);
  assert.equal(cfg.retryBurstCount, 2);
  assert.equal(cfg.proxy.port, 7897);
  assert.equal(cfg.proxy.controllerEnabled, false);
  assert.equal(cfg.proxy.matchHostPattern, "cloudcode-pa.googleapis.com");
  assert.equal(cfg.proxy.excludeHostPattern, "jetski-webchannel");
  assert.equal(fs.existsSync(cfgPath), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("loadConfig recovers gracefully from corrupted JSON and clamps invalid thresholds", () => {
  const dir = makeTempDir();
  const cfgPath = path.join(dir, "config.json");
  fs.writeFileSync(cfgPath, "{ broken json", "utf8");
  const fallback = loadConfig(cfgPath);
  assert.equal(fallback.warnThresholdSec, DEFAULT_CONFIG.warnThresholdSec);

  fs.writeFileSync(
    cfgPath,
    JSON.stringify({ warnThresholdSec: 3, stallThresholdSec: 5, retryBurstCount: 0 }),
    "utf8",
  );
  const clamped = loadConfig(cfgPath);
  assert.ok(clamped.warnThresholdSec >= 10);
  assert.ok(clamped.stallThresholdSec > clamped.warnThresholdSec);
  assert.ok(clamped.retryBurstCount >= 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("saveConfig preserves controllerSecret when omitted, updates or clears explicitly, and redactConfig strips plaintext", () => {
  const dir = makeTempDir();
  const cfgPath = path.join(dir, "config.json");
  saveConfig({ proxy: { controllerEnabled: true, controllerSecret: "super-secret-123" } }, cfgPath);

  // Subsequent update omitting controllerSecret must preserve it
  const updated = saveConfig({ warnThresholdSec: 45, proxy: { port: 7890 } }, cfgPath);
  assert.equal(updated.warnThresholdSec, 45);
  assert.equal(updated.proxy.port, 7890);
  assert.equal(updated.proxy.controllerSecret, "super-secret-123");

  const pub = redactConfig(updated);
  assert.equal(pub.proxy.controllerSecretConfigured, true);
  assert.equal("controllerSecret" in pub.proxy, false);
  assert.equal(JSON.stringify(pub).includes("super-secret-123"), false);

  // Explicit empty string clears the secret
  const cleared = saveConfig({ proxy: { controllerSecret: "" } }, cfgPath);
  assert.equal(cleared.proxy.controllerSecret, "");
  assert.equal(redactConfig(cleared).proxy.controllerSecretConfigured, false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("resolvePaths resolves defaults and honors custom path overrides", () => {
  const dir = makeTempDir();
  const cfg = {
    ...DEFAULT_CONFIG,
    paths: {
      languageServerLog: path.join(dir, "ls.log"),
      conversationsDir: path.join(dir, "convs"),
      brainDir: path.join(dir, "brain"),
    },
  };
  const resolved = resolvePaths(cfg, { APPDATA: "C:\\AppData", USERPROFILE: "C:\\Users\\Test" });
  assert.equal(resolved.languageServerLog, path.join(dir, "ls.log"));
  assert.equal(resolved.conversationsDir, path.join(dir, "convs"));
  assert.equal(resolved.brainDir, path.join(dir, "brain"));

  const defResolved = resolvePaths(DEFAULT_CONFIG, {
    APPDATA: "C:\\AppData",
    USERPROFILE: "C:\\Users\\Test",
  });
  assert.equal(defResolved.languageServerLog, path.join("C:\\AppData", "Antigravity", "logs", "language_server.log"));
  assert.equal(defResolved.conversationsDir, path.join("C:\\Users\\Test", ".gemini", "antigravity", "conversations"));
  assert.equal(defResolved.brainDir, path.join("C:\\Users\\Test", ".gemini", "antigravity", "brain"));
  fs.rmSync(dir, { recursive: true, force: true });
});
