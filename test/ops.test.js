import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createRedexerServer } from "../src/app.js";
import { normalizeActionsConfig, normalizeTokensConfig } from "../src/config.js";
import { createK8sCleanFailedJobsOp } from "../src/ops/k8s-clean-failed-jobs.js";
import { createK8sRolloutRestartOp } from "../src/ops/k8s-rollout-restart.js";
import { createSshProbeOp } from "../src/ops/ssh-probe.js";

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve(`http://127.0.0.1:${server.address().port}`);
    });
  });
}

test("k8s-rollout-restart supports daemonset and rejects multiple workload kinds", async (t) => {
  const requests = [];
  const mockK8s = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, body: JSON.parse(body) });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ metadata: { generation: 3 } }));
    });
  });
  const k8sUrl = await listen(mockK8s);
  t.after(() => mockK8s.close());

  assert.throws(
    () => normalizeActionsConfig({
      actions: {
        bad: { op: "k8s-rollout-restart", namespace: "observability", deployment: "a", daemonset: "b" },
      },
    }),
    /exactly one/,
  );

  const actions = normalizeActionsConfig({
    actions: {
      "restart-alloy": {
        op: "k8s-rollout-restart",
        namespace: "observability",
        daemonset: "alloy-journal",
        cooldown: "5m",
      },
    },
  });
  assert.equal(actions.get("restart-alloy").kind, "daemonsets");

  const token = "labrat-daemonset-token-0123456789";
  const server = createRedexerServer({
    actions,
    tokens: normalizeTokensConfig({ labrat: { token, actions: ["restart-alloy"] } }),
    ops: { "k8s-rollout-restart": createK8sRolloutRestartOp({ baseUrl: k8sUrl, token: "sa-jwt" }) },
    now: () => Date.parse("2027-01-02T05:00:00.000Z"),
    log: () => {},
  });
  const baseUrl = await listen(server);
  t.after(() => server.close());

  const res = await fetch(`${baseUrl}/actions/restart-alloy`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(res.status, 200);
  const payload = await res.json();
  assert.deepEqual(payload.result, {
    namespace: "observability",
    kind: "daemonsets",
    name: "alloy-journal",
    restartedAt: "2027-01-02T05:00:00.000Z",
    generation: 3,
  });
  assert.equal(requests[0].url, "/apis/apps/v1/namespaces/observability/daemonsets/alloy-journal");
});

test("k8s-clean-failed-jobs deletes only aged failed jobs up to maxDelete and ignores 404 races", async (t) => {
  const calls = [];
  const jobs = [
    { metadata: { name: "active-job", creationTimestamp: "2027-01-01T00:00:00Z" }, status: { active: 1, failed: 1 } },
    { metadata: { name: "succeeded-job", creationTimestamp: "2027-01-01T00:00:00Z" }, status: { succeeded: 1, failed: 1 } },
    { metadata: { name: "young-failed", creationTimestamp: "2027-01-02T04:45:00Z" }, status: { failed: 2 } },
    { metadata: { name: "old-failed-b", creationTimestamp: "2027-01-02T02:00:00Z" }, status: { failed: 1 } },
    {
      metadata: { name: "old-failed-a", creationTimestamp: "2027-01-02T01:00:00Z" },
      status: { conditions: [{ type: "Failed", status: "True", lastTransitionTime: "2027-01-02T01:30:00Z" }] },
    },
    { metadata: { name: "old-failed-c", creationTimestamp: "2027-01-02T03:00:00Z" }, status: { failed: 3 } },
  ];

  const mockK8s = http.createServer((req, res) => {
    calls.push({ method: req.method, url: req.url });
    if (req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ items: jobs }));
    }
    if (req.method === "DELETE" && req.url.includes("/old-failed-b")) {
      res.writeHead(404, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ message: "not found" }));
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ status: "Success" }));
  });
  const k8sUrl = await listen(mockK8s);
  t.after(() => mockK8s.close());

  const token = "labrat-jobs-token-0123456789";
  const actions = normalizeActionsConfig({
    actions: {
      "clean-obs-jobs": {
        op: "k8s-clean-failed-jobs",
        namespace: "observability",
        labelSelector: "app=backup",
        minAge: "1h",
        maxDelete: 2,
        cooldown: "5m",
      },
    },
  });

  const server = createRedexerServer({
    actions,
    tokens: normalizeTokensConfig({ labrat: { token, actions: ["clean-obs-jobs"] } }),
    ops: { "k8s-clean-failed-jobs": createK8sCleanFailedJobsOp({ baseUrl: k8sUrl, token: "sa-jwt" }) },
    now: () => Date.parse("2027-01-02T05:00:00.000Z"),
    log: () => {},
  });
  const baseUrl = await listen(server);
  t.after(() => server.close());

  const res = await fetch(`${baseUrl}/actions/clean-obs-jobs`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.result, {
    namespace: "observability",
    deleted: ["old-failed-a"],
    deletedCount: 1,
    skippedYoung: 1,
    remainingFailed: 2,
  });
  assert.deepEqual(calls, [
    { method: "GET", url: "/apis/batch/v1/namespaces/observability/jobs?labelSelector=app%3Dbackup" },
    { method: "DELETE", url: "/apis/batch/v1/namespaces/observability/jobs/old-failed-a?propagationPolicy=Background" },
    { method: "DELETE", url: "/apis/batch/v1/namespaces/observability/jobs/old-failed-b?propagationPolicy=Background" },
  ]);

  assert.throws(
    () => normalizeActionsConfig({
      actions: { bad: { op: "k8s-clean-failed-jobs", namespace: "observability", maxDelete: 0 } },
    }),
    /maxDelete/,
  );
  assert.throws(
    () => normalizeActionsConfig({
      actions: { bad: { op: "k8s-clean-failed-jobs", namespace: "observability", labelSelector: "a b" } },
    }),
    /labelSelector/,
  );
});

test("ssh-probe runs synchronously with strict zero-arg ssh flags and reports failure output", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "redexer-probe-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sshPath = path.join(dir, "ssh");
  writeFileSync(
    sshPath,
    [
      "#!/bin/bash",
      `printf '%s\\n' "$*" >> ${dir}/calls`,
      'probe="${*: -1}"',
      'if [ "$probe" = "fail-probe" ]; then echo "unit failed output" >&2; exit 2; fi',
      'echo "ok:$probe"',
    ].join("\n"),
  );
  chmodSync(sshPath, 0o755);

  const token = "labrat-probe-token-0123456789";
  let clock = Date.parse("2027-01-02T05:00:00.000Z");
  const actions = normalizeActionsConfig({
    actions: {
      "diag-worker-0": { op: "ssh-probe", host: "192.168.1.93", probe: "health", cooldown: "30s" },
      "bad-probe": { op: "ssh-probe", host: "192.168.1.93", probe: "fail-probe", cooldown: "30s" },
    },
  });
  const server = createRedexerServer({
    actions,
    tokens: normalizeTokensConfig({ labrat: { token, actions: ["diag-worker-0", "bad-probe"] } }),
    ops: { "ssh-probe": createSshProbeOp({ sshPath, keyPath: "/key", knownHostsPath: "/known" }) },
    now: () => clock,
    log: () => {},
  });
  const baseUrl = await listen(server);
  t.after(() => server.close());

  const okRes = await fetch(`${baseUrl}/actions/diag-worker-0`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(okRes.status, 200);
  const okBody = await okRes.json();
  assert.deepEqual(okBody.result, {
    host: "192.168.1.93",
    probe: "health",
    output: "ok:health\n",
  });
  assert.match(
    readFileSync(path.join(dir, "calls"), "utf8"),
    /StrictHostKeyChecking=yes .* labrat-ro@192\.168\.1\.93 health\n/,
  );

  const planRes = await fetch(`${baseUrl}/actions/diag-worker-0/plan`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(planRes.status, 404);

  const coolRes = await fetch(`${baseUrl}/actions/diag-worker-0`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(coolRes.status, 429);

  const failRes = await fetch(`${baseUrl}/actions/bad-probe`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(failRes.status, 502);
  const failBody = await failRes.json();
  assert.equal(failBody.output, "unit failed output\n");

  for (const bad of [{ probe: "-oProxyCommand=id" }, { probe: "a b" }, { host: "-x" }, { timeout: "500ms" }, { timeout: "5m" }]) {
    assert.throws(
      () => normalizeActionsConfig({ actions: { p: { op: "ssh-probe", host: "192.0.2.1", ...bad } } }),
      JSON.stringify(bad),
    );
  }
});
