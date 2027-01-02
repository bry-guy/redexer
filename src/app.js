import http from "node:http";
import { authenticateBearer } from "./config.js";
import { createK8sCleanFailedJobsOp } from "./ops/k8s-clean-failed-jobs.js";
import { createK8sRolloutRestartOp } from "./ops/k8s-rollout-restart.js";
import { createSshActionOp } from "./ops/ssh-action.js";
import { createSshProbeOp } from "./ops/ssh-probe.js";
import { createRuns } from "./runs.js";

const MAX_BODY_BYTES = 64 * 1024;

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(body);
}

function readBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let settled = false;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (!settled) chunks.push(chunk);
      if (size > maxBytes && !settled) {
        settled = true;
        reject(Object.assign(new Error("request body too large"), { status: 413 }));
        req.resume();
      }
    });
    req.on("end", () => {
      if (!settled) {
        settled = true;
        resolve(Buffer.concat(chunks).toString("utf8"));
      }
    });
    req.on("error", (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

export function createRedexerServer({
  actions,
  tokens,
  ops = {
    "k8s-rollout-restart": createK8sRolloutRestartOp(),
    "k8s-clean-failed-jobs": createK8sCleanFailedJobsOp(),
    "ssh-action": createSshActionOp(),
    "ssh-probe": createSshProbeOp(),
  },
  now = Date.now,
  log = (entry) => console.log(JSON.stringify(entry)),
}) {
  const lastTriggered = new Map();
  const inFlight = new Set();

  function audit(entry) {
    log({ ts: new Date(now()).toISOString(), event: "redexer_action", ...entry });
  }

  const runs = createRuns({ audit, now });

  const server = http.createServer(async (req, res) => {
    const startedAt = now();
    const method = req.method || "GET";
    const url = new URL(req.url || "/", "http://redexer.local");
    const pathname = url.pathname;

    if (pathname === "/healthz") {
      if (method !== "GET" && method !== "HEAD") return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      return sendJson(res, 200, { ok: true });
    }

    const caller = authenticateBearer(req.headers.authorization, tokens);
    if (!caller) {
      audit({ caller: null, path: pathname, method, status: 401, outcome: "unauthorized", durationMs: now() - startedAt });
      return sendJson(res, 401, { ok: false, error: "unauthorized" });
    }

    if (pathname === "/actions") {
      if (method !== "GET") return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      const allowed = [...actions.values()]
        .filter((a) => caller.actions.has(a.name))
        .map((a) => ({
          name: a.name,
          op: a.op,
          cooldownSeconds: Math.round(a.cooldownMs / 1000),
          ...(a.op === "ssh-action" ? { plan: true } : {}),
          lastTriggeredAt: lastTriggered.has(a.name) ? new Date(lastTriggered.get(a.name)).toISOString() : null,
        }));
      return sendJson(res, 200, { ok: true, caller: caller.caller, actions: allowed });
    }

    const runId = pathname.match(/^\/runs\/([0-9a-f-]{36})$/)?.[1];
    if (runId) {
      if (method !== "GET") return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      const run = runs.get(runId, caller.caller);
      return run ? sendJson(res, 200, { ok: true, run }) : sendJson(res, 404, { ok: false, error: "unknown_run" });
    }

    const match = pathname.match(/^\/actions\/([^/]+)(\/plan)?$/);
    if (!match) {
      return sendJson(res, 404, { ok: false, error: "not_found" });
    }

    let actionName = match[1];
    try {
      actionName = decodeURIComponent(actionName);
    } catch {}
    const planOnly = Boolean(match[2]);
    if (method !== "POST") {
      return sendJson(res, 405, { ok: false, error: "method_not_allowed" }, { Allow: "POST" });
    }

    const action = actions.get(actionName);
    if (!action) {
      audit({ caller: caller.caller, action: actionName, status: 404, outcome: "unknown_action", durationMs: now() - startedAt });
      return sendJson(res, 404, { ok: false, error: "unknown_action" });
    }

    if (!caller.actions.has(actionName)) {
      audit({ caller: caller.caller, action: actionName, op: action.op, status: 403, outcome: "forbidden", durationMs: now() - startedAt });
      return sendJson(res, 403, { ok: false, error: "forbidden" });
    }

    try {
      await readBody(req);
    } catch (err) {
      const status = err?.status === 413 ? 413 : 400;
      audit({ caller: caller.caller, action: actionName, op: action.op, status, outcome: "bad_request", durationMs: now() - startedAt });
      return sendJson(res, status, { ok: false, error: status === 413 ? "payload_too_large" : "bad_request" });
    }

    const handler = ops[action.op];
    if (!handler) {
      audit({ caller: caller.caller, action: actionName, op: action.op, status: 500, outcome: "missing_op", durationMs: now() - startedAt });
      return sendJson(res, 500, { ok: false, error: "unsupported_op" });
    }

    if (planOnly) {
      if (action.op !== "ssh-action") return sendJson(res, 404, { ok: false, error: "no_plan", action: actionName });
      const key = `${actionName}/plan`;
      if (inFlight.has(key)) return sendJson(res, 409, { ok: false, error: "in_flight", action: actionName });
      inFlight.add(key);
      try {
        const result = await handler(action, { now, mode: "plan" });
        audit({ caller: caller.caller, action: actionName, op: action.op, status: 200, outcome: "planned", durationMs: now() - startedAt });
        return sendJson(res, 200, { ok: true, action: actionName, op: action.op, result });
      } catch (err) {
        audit({ caller: caller.caller, action: actionName, op: action.op, status: 502, outcome: "plan_error", error: err.message, durationMs: now() - startedAt });
        return sendJson(res, 502, { ok: false, error: "plan_failed", message: err.message, output: err.output });
      } finally {
        inFlight.delete(key);
      }
    }

    const current = now();
    const prev = lastTriggered.get(actionName);
    if (prev !== undefined && action.cooldownMs > 0) {
      const remainingMs = prev + action.cooldownMs - current;
      if (remainingMs > 0) {
        const retryAfterSeconds = Math.max(1, Math.ceil(remainingMs / 1000));
        audit({
          caller: caller.caller,
          action: actionName,
          op: action.op,
          status: 429,
          outcome: "cooldown",
          retryAfterSeconds,
          durationMs: now() - startedAt,
        });
        return sendJson(
          res,
          429,
          {
            ok: false,
            error: "cooldown",
            action: actionName,
            retryAfterSeconds,
            lastTriggeredAt: new Date(prev).toISOString(),
          },
          { "Retry-After": String(retryAfterSeconds) },
        );
      }
    }

    if (inFlight.has(actionName) || runs.running(actionName)) {
      audit({ caller: caller.caller, action: actionName, op: action.op, status: 409, outcome: "in_flight", durationMs: now() - startedAt });
      return sendJson(res, 409, { ok: false, error: "in_flight", action: actionName });
    }

    if (action.op === "ssh-action") {
      // Counted from the start, so that a failing action can't be retried in a loop.
      lastTriggered.set(actionName, current);
      return sendJson(res, 202, { ok: true, run: runs.start(caller.caller, action, handler) });
    }

    inFlight.add(actionName);
    try {
      const result = await handler(action, { now });
      lastTriggered.set(actionName, now());
      audit({
        caller: caller.caller,
        action: actionName,
        op: action.op,
        status: 200,
        outcome: "ok",
        durationMs: now() - startedAt,
      });
      return sendJson(res, 200, { ok: true, action: actionName, op: action.op, result });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      audit({
        caller: caller.caller,
        action: actionName,
        op: action.op,
        status: 502,
        outcome: "error",
        error: message,
        durationMs: now() - startedAt,
      });
      return sendJson(res, 502, {
        ok: false,
        error: "action_failed",
        message,
        ...(typeof err?.output === "string" ? { output: err.output } : {}),
      });
    } finally {
      inFlight.delete(actionName);
    }
  });
  /** Waits for actions that are running. */
  server.finishRuns = () => runs.finish();
  return server;
}
