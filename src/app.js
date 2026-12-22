import http from "node:http";
import { authenticateBearer } from "./config.js";
import { createK8sRolloutRestartOp } from "./ops/k8s-rollout-restart.js";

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

function drainBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let settled = false;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes && !settled) {
        settled = true;
        reject(Object.assign(new Error("request body too large"), { status: 413 }));
        req.resume();
      }
    });
    req.on("end", () => {
      if (!settled) {
        settled = true;
        resolve();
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
  ops = { "k8s-rollout-restart": createK8sRolloutRestartOp() },
  now = Date.now,
  log = (entry) => console.log(JSON.stringify(entry)),
}) {
  const lastTriggered = new Map();
  const inFlight = new Set();

  function audit(entry) {
    log({ ts: new Date(now()).toISOString(), event: "redexer_action", ...entry });
  }

  return http.createServer(async (req, res) => {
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
          lastTriggeredAt: lastTriggered.has(a.name) ? new Date(lastTriggered.get(a.name)).toISOString() : null,
        }));
      return sendJson(res, 200, { ok: true, caller: caller.caller, actions: allowed });
    }

    const match = pathname.match(/^\/actions\/([^/]+)$/);
    if (!match) {
      return sendJson(res, 404, { ok: false, error: "not_found" });
    }

    const actionName = decodeURIComponent(match[1]);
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
      await drainBody(req);
    } catch (err) {
      const status = err?.status === 413 ? 413 : 400;
      audit({ caller: caller.caller, action: actionName, op: action.op, status, outcome: "bad_request", durationMs: now() - startedAt });
      return sendJson(res, status, { ok: false, error: status === 413 ? "payload_too_large" : "bad_request" });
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

    if (inFlight.has(actionName)) {
      audit({ caller: caller.caller, action: actionName, op: action.op, status: 409, outcome: "in_flight", durationMs: now() - startedAt });
      return sendJson(res, 409, { ok: false, error: "in_flight", action: actionName });
    }

    const handler = ops[action.op];
    if (!handler) {
      audit({ caller: caller.caller, action: actionName, op: action.op, status: 500, outcome: "missing_op", durationMs: now() - startedAt });
      return sendJson(res, 500, { ok: false, error: "unsupported_op" });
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
      return sendJson(res, 502, { ok: false, error: "action_failed", message });
    } finally {
      inFlight.delete(actionName);
    }
  });
}
