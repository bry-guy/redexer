import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createRedexerServer } from "../src/app.js";
import { normalizeActionsConfig, normalizeTokensConfig } from "../src/config.js";
import { createSshActionOp } from "../src/ops/ssh-action.js";

const TOKENS = {
  agent: { token: "agent-token-0123456789", actions: ["mount", "backup"] },
  other: { token: "other-token-0123456789", actions: ["backup"] },
};

async function setup(t, script = 'echo "$mode output"') {
  const dir = mkdtempSync(path.join(tmpdir(), "redexer-runs-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sshPath = path.join(dir, "ssh");
  writeFileSync(sshPath, `#!/bin/bash\nprintf '%s\\n' "$*" >> ${dir}/calls\nmode="\${*: -1}"; mode="\${mode##* }"\n${script.replaceAll("DIR", dir)}\n`);
  chmodSync(sshPath, 0o755);
  const log = [];
  const server = createRedexerServer({
    actions: normalizeActionsConfig({
      actions: {
        mount: { op: "ssh-action", host: "192.0.2.1", cooldown: 0 },
        backup: { op: "ssh-action", host: "192.0.2.1", remoteName: "daily", cooldown: "1h" },
      },
    }),
    tokens: normalizeTokensConfig(TOKENS),
    ops: { "ssh-action": createSshActionOp({ sshPath, keyPath: "/key", knownHostsPath: "/known" }) },
    log: (entry) => log.push(entry),
  });
  t.after(() => server.close());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, url, { as = "agent" } = {}) => {
    const res = await fetch(base + url, { method, headers: { Authorization: `Bearer ${TOKENS[as].token}`, Connection: "close" } });
    return { status: res.status, body: await res.json() };
  };
  const done = async (id) => {
    for (let i = 0; i < 500; i++) {
      const { run } = (await call("GET", `/runs/${id}`)).body;
      if (run.status !== "running") return run;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("the run never ended");
  };
  return { dir, server, log, call, done };
}

test("a run reports its output, and only to its caller", async (t) => {
  const s = await setup(t);
  assert.equal((await s.call("POST", "/actions/mount/plan")).body.result.output, "plan output\n");
  const started = await s.call("POST", "/actions/mount");
  assert.equal(started.status, 202);
  assert.equal((await s.done(started.body.run.id)).output, "apply output\n");
  assert.equal((await s.call("GET", `/runs/${started.body.run.id}`, { as: "other" })).status, 404);
  assert.equal((await s.call("POST", "/actions/mount", { as: "other" })).status, 403);
  assert.equal((await s.call("POST", "/actions/mount/plan", { as: "other" })).status, 403);
  assert.deepEqual(s.log.filter((e) => e.run).map((e) => e.outcome), ["started", "succeeded"]);
  assert.ok(!JSON.stringify(s.log).includes(TOKENS.agent.token));
  assert.match(readFileSync(path.join(s.dir, "calls"), "utf8"), /StrictHostKeyChecking=yes .* infra-actions@192\.0\.2\.1 mount plan\n/);
});

test("a failure shows why, and still starts the cooldown", async (t) => {
  const s = await setup(t, 'echo "$mode of $*" | tail -c 20; exit 3');
  const run = await s.done((await s.call("POST", "/actions/backup")).body.run.id);
  assert.equal(run.status, "failed");
  assert.equal(run.error, "exit code 3");
  assert.match(run.output, /daily apply\n$/);
  assert.equal((await s.call("POST", "/actions/backup")).status, 429);
  assert.equal((await s.call("POST", "/actions/mount/plan")).status, 502);
});

test("one run of an action at a time, and stopping waits for it", async (t) => {
  const s = await setup(t, "sleep 0.3; touch DIR/finished");
  assert.equal((await s.call("POST", "/actions/mount")).status, 202);
  assert.equal((await s.call("POST", "/actions/mount")).status, 409);
  await s.server.finishRuns();
  assert.ok(existsSync(path.join(s.dir, "finished")));
});

test("ssh-action config is strict", () => {
  for (const bad of [{ host: "-oProxyCommand=id" }, { host: "a b" }, { user: "-l" }, { remoteName: "a b" }, { port: 0 }]) {
    assert.throws(() => normalizeActionsConfig({ actions: { x: { op: "ssh-action", host: "h", ...bad } } }), JSON.stringify(bad));
  }
});
