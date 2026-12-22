import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import http from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createRedexerServer } from "../src/app.js";
import { loadActionsConfig, loadTokensConfig, normalizeActionsConfig, normalizeTokensConfig, parseDurationMs } from "../src/config.js";
import { createK8sRolloutRestartOp } from "../src/ops/k8s-rollout-restart.js";

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

test("config parsing: YAML actions, duration units, plaintext and sha256 tokens", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "redexer-cfg-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const cfgPath = path.join(dir, "actions.yaml");
  writeFileSync(
    cfgPath,
    [
      "actions:",
      "  restart-qbittorrent:",
      "    op: k8s-rollout-restart",
      "    namespace: acquisition",
      "    deployment: qbittorrent",
      "    cooldown: 15m",
      "  restart-db:",
      "    op: k8s-rollout-restart",
      "    namespace: data",
      "    statefulset: postgres",
      "    cooldown: 30s",
    ].join("\n"),
  );

  const actions = loadActionsConfig(cfgPath);
  assert.equal(actions.size, 2);
  assert.deepEqual(actions.get("restart-qbittorrent"), {
    name: "restart-qbittorrent",
    op: "k8s-rollout-restart",
    namespace: "acquisition",
    kind: "deployments",
    targetName: "qbittorrent",
    cooldownMs: 900_000,
  });
  assert.equal(actions.get("restart-db").kind, "statefulsets");
  assert.equal(parseDurationMs("500ms"), 500);
  assert.equal(parseDurationMs("2h"), 7_200_000);

  const secret = "super-secret-token-value-1234";
  const hash = createHash("sha256").update(secret).digest("hex");
  const tokPath = path.join(dir, "tokens.json");
  writeFileSync(
    tokPath,
    JSON.stringify({
      labrat: { sha256: hash, actions: ["restart-qbittorrent"] },
      ops: { token: "another-secret-token-5678", actions: ["restart-qbittorrent", "restart-db"] },
    }),
  );
  const tokens = loadTokensConfig(tokPath);
  assert.equal(tokens.length, 2);

  assert.throws(() => normalizeActionsConfig({ actions: {} }), /at least one/);
  assert.throws(
    () => normalizeActionsConfig({ actions: { bad: { op: "shell" } } }),
    /unsupported op/,
  );
  assert.throws(
    () => normalizeTokensConfig({ short: { token: "tiny", actions: ["a"] } }),
    />=16 chars/,
  );
});

test("HTTP server: auth scoping, exact k8s PATCH body ignoring payload, cooldown, concurrency, error retry, and token-free audit logs", async (t) => {
  const k8sRequests = [];
  let k8sStatus = 200;
  let k8sDelayMs = 0;

  const mockK8s = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (c) => { body += c; });
    req.on("end", async () => {
      if (k8sDelayMs > 0) await new Promise((r) => setTimeout(r, k8sDelayMs));
      k8sRequests.push({
        method: req.method,
        url: req.url,
        contentType: req.headers["content-type"],
        auth: req.headers.authorization,
        body: JSON.parse(body),
      });
      res.writeHead(k8sStatus, { "Content-Type": "application/json" });
      if (k8sStatus >= 200 && k8sStatus < 300) {
        res.end(JSON.stringify({ metadata: { generation: 7 } }));
      } else {
        res.end(JSON.stringify({ message: "forbidden by apiserver" }));
      }
    });
  });
  const k8sUrl = await listen(mockK8s);
  t.after(() => mockK8s.close());

  let clock = Date.parse("2026-12-22T20:00:00.000Z");
  const auditLogs = [];
  const labratToken = "labrat-bearer-token-0123456789abcdef";
  const otherToken = "other-bearer-token-fedcba9876543210";

  const actions = normalizeActionsConfig({
    actions: {
      "restart-qbittorrent": {
        op: "k8s-rollout-restart",
        namespace: "acquisition",
        deployment: "qbittorrent",
        cooldown: "15m",
      },
      "restart-sonarr": {
        op: "k8s-rollout-restart",
        namespace: "acquisition",
        deployment: "sonarr",
        cooldown: "15m",
      },
    },
  });
  const tokens = normalizeTokensConfig({
    labrat: { sha256: createHash("sha256").update(labratToken).digest("hex"), actions: ["restart-qbittorrent"] },
    other: { token: otherToken, actions: ["restart-sonarr"] },
  });

  const server = createRedexerServer({
    actions,
    tokens,
    ops: {
      "k8s-rollout-restart": createK8sRolloutRestartOp({ baseUrl: k8sUrl, token: "sa-jwt-token" }),
    },
    now: () => clock,
    log: (entry) => auditLogs.push(entry),
  });
  const baseUrl = await listen(server);
  t.after(() => server.close());

  const health = await fetch(`${baseUrl}/healthz`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });

  const unauth = await fetch(`${baseUrl}/actions/restart-qbittorrent`, { method: "POST" });
  assert.equal(unauth.status, 401);

  const wrongMethod = await fetch(`${baseUrl}/actions/restart-qbittorrent`, {
    method: "GET",
    headers: { Authorization: `Bearer ${labratToken}` },
  });
  assert.equal(wrongMethod.status, 405);

  const listRes = await fetch(`${baseUrl}/actions`, {
    headers: { Authorization: `Bearer ${labratToken}` },
  });
  assert.equal(listRes.status, 200);
  const listBody = await listRes.json();
  assert.deepEqual(listBody.actions.map((a) => a.name), ["restart-qbittorrent"]);

  const forbidden = await fetch(`${baseUrl}/actions/restart-sonarr`, {
    method: "POST",
    headers: { Authorization: `Bearer ${labratToken}` },
  });
  assert.equal(forbidden.status, 403);

  k8sStatus = 500;
  const failed = await fetch(`${baseUrl}/actions/restart-qbittorrent`, {
    method: "POST",
    headers: { Authorization: `Bearer ${labratToken}` },
  });
  assert.equal(failed.status, 502);

  k8sStatus = 200;
  const ok = await fetch(`${baseUrl}/actions/restart-qbittorrent`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${labratToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      spec: { template: { spec: { containers: [{ name: "pwn", image: "evil:latest" }] } } },
    }),
  });
  assert.equal(ok.status, 200);
  const okBody = await ok.json();
  assert.equal(okBody.ok, true);
  assert.equal(okBody.result.generation, 7);

  const lastK8s = k8sRequests.at(-1);
  assert.equal(lastK8s.method, "PATCH");
  assert.equal(lastK8s.url, "/apis/apps/v1/namespaces/acquisition/deployments/qbittorrent");
  assert.equal(lastK8s.contentType, "application/strategic-merge-patch+json");
  assert.equal(lastK8s.auth, "Bearer sa-jwt-token");
  assert.deepEqual(lastK8s.body, {
    spec: {
      template: {
        metadata: {
          annotations: {
            "kubectl.kubernetes.io/restartedAt": "2026-12-22T20:00:00.000Z",
          },
        },
      },
    },
  });

  clock += 60_000;
  const cool = await fetch(`${baseUrl}/actions/restart-qbittorrent`, {
    method: "POST",
    headers: { Authorization: `Bearer ${labratToken}` },
  });
  assert.equal(cool.status, 429);
  assert.equal(cool.headers.get("retry-after"), "840");

  clock += 15 * 60_000;
  k8sDelayMs = 60;
  const [c1, c2] = await Promise.all([
    fetch(`${baseUrl}/actions/restart-qbittorrent`, {
      method: "POST",
      headers: { Authorization: `Bearer ${labratToken}` },
    }),
    fetch(`${baseUrl}/actions/restart-qbittorrent`, {
      method: "POST",
      headers: { Authorization: `Bearer ${labratToken}` },
    }),
  ]);
  const statuses = [c1.status, c2.status].sort();
  assert.deepEqual(statuses, [200, 409]);

  const serializedLogs = JSON.stringify(auditLogs);
  assert.doesNotMatch(serializedLogs, new RegExp(labratToken));
  assert.doesNotMatch(serializedLogs, new RegExp(otherToken));
  assert.doesNotMatch(serializedLogs, /sa-jwt-token/);
});
