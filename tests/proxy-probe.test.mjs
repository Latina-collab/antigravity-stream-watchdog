import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { probeTcpPort, ProxyProbe } from "../scripts/proxy-probe.mjs";

test("probeTcpPort detects open and closed local ports", async () => {
  const srv = net.createServer();
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address();

  const openRes = await probeTcpPort("127.0.0.1", port, 500);
  assert.equal(openRes.reachable, true);
  assert.equal(typeof openRes.latencyMs, "number");

  await new Promise((resolve) => srv.close(resolve));
  const closedRes = await probeTcpPort("127.0.0.1", port, 300);
  assert.equal(closedRes.reachable, false);
});

test("ProxyProbe filters cloudcode-pa hosts, excludes jetski-webchannel, and computes downloadRateBps", async () => {
  let downloadBytes = 10000;
  let includeLlmConn = true;
  let lastAuthHeader = "";

  const server = http.createServer((req, res) => {
    lastAuthHeader = req.headers.authorization || "";
    if (req.url === "/version") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ meta: true, version: "v1.19.0" }));
      return;
    }
    if (req.url === "/connections") {
      const conns = [
        {
          id: "rc-1",
          download: 999999,
          upload: 1000,
          start: "2026-12-20T01:00:00Z",
          metadata: { host: "jetski-webchannel.googleapis.com", destinationPort: "443" },
        },
      ];
      if (includeLlmConn) {
        conns.push({
          id: "llm-1",
          download: downloadBytes,
          upload: 5000,
          start: "2026-12-20T01:40:00Z",
          metadata: { host: "daily-cloudcode-pa.googleapis.com", destinationPort: "443" },
        });
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ connections: conns }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const proxyCfg = {
    portProbeEnabled: true,
    host: "127.0.0.1",
    port,
    controllerEnabled: true,
    controllerUrl: `http://127.0.0.1:${port}`,
    controllerSecret: "my-token",
    matchHostPattern: "cloudcode-pa.googleapis.com",
    excludeHostPattern: "jetski-webchannel",
  };

  const probe = new ProxyProbe();

  // First poll establishes baseline (only llm-1 matched, jetski-webchannel excluded)
  const p1 = await probe.poll(proxyCfg, { forcePortCheck: true, now: 10000 });
  assert.equal(lastAuthHeader, "Bearer my-token");
  assert.equal(p1.portCheck.reachable, true);
  assert.equal(p1.controller.connected, true);
  assert.equal(p1.controller.activeStreamCount, 1);
  assert.equal(p1.controller.connections[0].host, "daily-cloudcode-pa.googleapis.com");

  // Second poll with +6000 bytes over 3s => 2000 B/s
  downloadBytes = 16000;
  const p2 = await probe.poll(proxyCfg, { now: 13000 });
  assert.equal(p2.controller.totalDownloadRateBps, 2000);
  assert.equal(p2.controller.lastByteReceivedAt, 13000);
  assert.equal(p2.controller.zeroBytesSince, null);

  // Third poll with no new bytes => 0 B/s tracked
  const p3 = await probe.poll(proxyCfg, { now: 16000 });
  assert.equal(p3.controller.totalDownloadRateBps, 0);
  assert.equal(p3.controller.zeroBytesSince, 16000);

  // Fourth poll with LLM connection gone (RemoteControl still open!) => activeStreamCount === 0
  includeLlmConn = false;
  const p4 = await probe.poll(proxyCfg, { now: 20000 });
  assert.equal(p4.controller.activeStreamCount, 0);
  assert.equal(p4.controller.zeroStreamsSince, 20000);

  // testController reports /version cleanly
  const testRes = await probe.testController(proxyCfg);
  assert.equal(testRes.controller.reachable, true);
  assert.equal(testRes.controller.version, "v1.19.0");

  await new Promise((resolve) => server.close(resolve));
});
