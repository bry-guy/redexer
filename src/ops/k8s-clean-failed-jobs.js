import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";

const DEFAULT_SA_TOKEN_PATH = "/var/run/secrets/kubernetes.io/serviceaccount/token";
const DEFAULT_SA_CA_PATH = "/var/run/secrets/kubernetes.io/serviceaccount/ca.crt";
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

function k8sRequest(url, { method, token, ca, timeoutMs }) {
  const transport = url.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const req = transport.request(
      url,
      {
        method,
        ca,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
        },
        timeout: timeoutMs,
      },
      (res) => {
        let raw = "";
        let truncated = false;
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          if (raw.length < MAX_RESPONSE_BYTES) {
            raw += chunk.slice(0, MAX_RESPONSE_BYTES - raw.length);
          } else {
            truncated = true;
          }
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: raw, truncated }));
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error(`Kubernetes API ${method} timed out after ${timeoutMs}ms`));
    });
    req.on("error", reject);
    req.end();
  });
}

function isFailedJob(item) {
  const status = item?.status || {};
  if ((status.active || 0) > 0 || (status.succeeded || 0) > 0) return false;
  if ((status.failed || 0) > 0) return true;
  const conditions = Array.isArray(status.conditions) ? status.conditions : [];
  return conditions.some((c) => c?.type === "Failed" && c?.status === "True");
}

function failedTimestampMs(item) {
  const status = item?.status || {};
  const conditions = Array.isArray(status.conditions) ? status.conditions : [];
  const failedCond = conditions.find((c) => c?.type === "Failed" && c?.status === "True");
  const candidates = [
    status.completionTime,
    failedCond?.lastTransitionTime,
    item?.metadata?.creationTimestamp,
  ];
  for (const raw of candidates) {
    if (typeof raw === "string" && raw) {
      const parsed = Date.parse(raw);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return NaN;
}

function apiErrorDetail(body) {
  let detail = String(body || "").slice(0, 300);
  try {
    const parsed = JSON.parse(body);
    if (parsed?.message) detail = String(parsed.message);
  } catch {}
  return detail;
}

function selectEligibleFailedJobs(items, currentNow, minAgeMs) {
  const eligible = [];
  let skippedYoung = 0;
  for (const item of items) {
    if (!isFailedJob(item)) continue;
    const name = item?.metadata?.name;
    if (typeof name !== "string" || !name) continue;
    const ts = failedTimestampMs(item);
    if (!Number.isFinite(ts) || currentNow - ts < minAgeMs) {
      skippedYoung++;
      continue;
    }
    eligible.push({ name, ts });
  }
  eligible.sort((a, b) => a.ts - b.ts || a.name.localeCompare(b.name));
  return { eligible, skippedYoung };
}

function resolveKubernetesBaseUrl(opts) {
  if (opts.baseUrl) return opts.baseUrl;
  if (process.env.KUBERNETES_SERVICE_HOST && process.env.KUBERNETES_SERVICE_PORT) {
    return `https://${process.env.KUBERNETES_SERVICE_HOST}:${process.env.KUBERNETES_SERVICE_PORT}`;
  }
  throw new Error("Kubernetes API endpoint is not configured (KUBERNETES_SERVICE_HOST/PORT missing)");
}

export function createK8sCleanFailedJobsOp(opts = {}) {
  const tokenPath = opts.tokenPath ?? DEFAULT_SA_TOKEN_PATH;
  const caPath = opts.caPath ?? DEFAULT_SA_CA_PATH;
  const timeoutMs = opts.timeoutMs ?? 15_000;

  return async function runK8sCleanFailedJobs(action, { now = Date.now } = {}) {
    const baseUrl = resolveKubernetesBaseUrl(opts);
    const token = opts.token ?? readFileSync(tokenPath, "utf8").trim();
    const ca = opts.ca ?? (baseUrl.startsWith("https:") ? readFileSync(caPath) : undefined);

    const listUrl = new URL(`/apis/batch/v1/namespaces/${encodeURIComponent(action.namespace)}/jobs`, baseUrl);
    if (action.labelSelector) listUrl.searchParams.set("labelSelector", action.labelSelector);

    const listRes = await k8sRequest(listUrl, { method: "GET", token, ca, timeoutMs });
    if (listRes.status < 200 || listRes.status >= 300) {
      throw new Error(`Kubernetes API list returned ${listRes.status}: ${apiErrorDetail(listRes.body)}`);
    }
    if (listRes.truncated) {
      throw new Error("Kubernetes API job list exceeded response size limit");
    }

    const parsed = JSON.parse(listRes.body);
    const items = Array.isArray(parsed?.items) ? parsed.items : [];
    const { eligible, skippedYoung } = selectEligibleFailedJobs(items, now(), action.minAgeMs);
    const batch = eligible.slice(0, action.maxDelete);
    const deleted = [];

    for (const job of batch) {
      const delUrl = new URL(
        `/apis/batch/v1/namespaces/${encodeURIComponent(action.namespace)}/jobs/${encodeURIComponent(job.name)}`,
        baseUrl,
      );
      delUrl.searchParams.set("propagationPolicy", "Background");
      const delRes = await k8sRequest(delUrl, { method: "DELETE", token, ca, timeoutMs });
      if (delRes.status === 404) continue;
      if (delRes.status < 200 || delRes.status >= 300) {
        throw new Error(`Kubernetes API delete ${job.name} returned ${delRes.status}: ${apiErrorDetail(delRes.body)}`);
      }
      deleted.push(job.name);
    }

    return {
      namespace: action.namespace,
      deleted,
      deletedCount: deleted.length,
      skippedYoung,
      remainingFailed: Math.max(0, eligible.length - batch.length) + skippedYoung,
    };
  };
}
