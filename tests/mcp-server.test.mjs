import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import readline from "node:readline";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

test("watchdog-mcp.mjs serves MCP handshake, tools/list, resources/read, and redacts controllerSecret", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sw-mcp-"));
  const cfgPath = path.join(dir, "config.json");
  const dataDir = path.join(dir, "data");
  const fakeHtml = path.join(dir, "app.html");
  fs.writeFileSync(fakeHtml, "<!DOCTYPE html><html><body>OK</body></html>", "utf8");

  const serverScript = path.resolve(__dirname, "..", "scripts", "watchdog-mcp.mjs");
  const child = spawn(process.execPath, [serverScript], {
    env: {
      ...process.env,
      STREAM_WATCHDOG_CONFIG_PATH: cfgPath,
      STREAM_WATCHDOG_DATA_DIR: dataDir,
      STREAM_WATCHDOG_UI_HTML: fakeHtml,
      ANTIGRAVITY_LS_ADDRESS: "",
      ANTIGRAVITY_CSRF_TOKEN: "",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const rl = readline.createInterface({ input: child.stdout });
  const pending = new Map();
  rl.on("line", (line) => {
    const msg = JSON.parse(line);
    const resolve = pending.get(msg.id);
    if (resolve) {
      pending.delete(msg.id);
      resolve(msg);
    }
  });

  let nextId = 1;
  const rpc = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => reject(new Error(`RPC timeout: ${method}`)), 5000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });

  const init = await rpc("initialize", { protocolVersion: "2025-06-18" });
  assert.equal(init.result.serverInfo.name, "stream-watchdog");
  assert.ok(init.result.capabilities.resources);

  const toolsResp = await rpc("tools/list");
  const toolNames = toolsResp.result.tools.map((t) => t.name);
  assert.ok(toolNames.includes("open_stream_watchdog"));
  assert.ok(toolNames.includes("update_watchdog_config"));
  const openTool = toolsResp.result.tools.find((t) => t.name === "open_stream_watchdog");
  assert.equal(openTool._meta.ui.resourceUri, "ui://stream-watchdog/app.html");
  assert.equal(openTool._meta["com.google.antigravity/ui"].entrypoints.length, 2);

  const resRead = await rpc("resources/read", { uri: "ui://stream-watchdog/app.html" });
  assert.equal(resRead.result.contents[0].mimeType, "text/html;profile=mcp-app");
  assert.ok(resRead.result.contents[0].text.includes("<body>OK</body>"));

  // Update config with a secret -> verify response never leaks plaintext
  const upd = await rpc("tools/call", {
    name: "update_watchdog_config",
    arguments: {
      warnThresholdSec: 50,
      stallThresholdSec: 110,
      proxy: { controllerSecret: "top-secret-xyz" },
    },
  });
  assert.equal(upd.result.structuredContent.config.warnThresholdSec, 50);
  assert.equal(upd.result.structuredContent.config.proxy.controllerSecretConfigured, true);
  assert.equal(JSON.stringify(upd).includes("top-secret-xyz"), false);

  const status = await rpc("tools/call", { name: "get_watchdog_status", arguments: {} });
  assert.ok(status.result.structuredContent.summary);
  assert.equal(JSON.stringify(status).includes("top-secret-xyz"), false);

  child.stdin.end();
  await new Promise((resolve) => child.once("exit", resolve));
  fs.rmSync(dir, { recursive: true, force: true });
});
