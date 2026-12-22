import { readFileSync } from "node:fs";
import https from "node:https";
import http from "node:http";

const DEFAULT_SA_TOKEN_PATH = "/var/run/secrets/kubernetes.io/serviceaccount/token";
const DEFAULT_SA_CA_PATH = "/var/run/secrets/kubernetes.io/serviceaccount/ca.crt";

export function createK8sRolloutRestartOp(opts = {}) {
  const tokenPath = opts.tokenPath ?? DEFAULT_SA_TOKEN_PATH;
  const caPath = opts.caPath ?? DEFAULT_SA_CA_PATH;
  const timeoutMs = opts.timeoutMs ?? 15_000;

  return async function runK8sRolloutRestart(action, { now = Date.now } = {}) {
    const baseUrl =
      opts.baseUrl ??
      (process.env.KUBERNETES_SERVICE_HOST && process.env.KUBERNETES_SERVICE_PORT
        ? `https://${process.env.KUBERNETES_SERVICE_HOST}:${process.env.KUBERNETES_SERVICE_PORT}`
        : null);
    if (!baseUrl) {
      throw new Error("Kubernetes API endpoint is not configured (KUBERNETES_SERVICE_HOST/PORT missing)");
    }

    const token = opts.token ?? readFileSync(tokenPath, "utf8").trim();
    const ca = opts.ca ?? (baseUrl.startsWith("https:") ? readFileSync(caPath) : undefined);
    const restartedAt = new Date(now()).toISOString();
    const body = JSON.stringify({
      spec: {
        template: {
          metadata: {
            annotations: {
              "kubectl.kubernetes.io/restartedAt": restartedAt,
            },
          },
        },
      },
    });

    const url = new URL(
      `/apis/apps/v1/namespaces/${encodeURIComponent(action.namespace)}/${action.kind}/${encodeURIComponent(action.targetName)}`,
      baseUrl,
    );
    const transport = url.protocol === "https:" ? https : http;

    const response = await new Promise((resolve, reject) => {
      const req = transport.request(
        url,
        {
          method: "PATCH",
          ca,
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
            "Content-Type": "application/strategic-merge-patch+json",
            "Content-Length": Buffer.byteLength(body),
          },
          timeout: timeoutMs,
        },
        (res) => {
          let raw = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => {
            if (raw.length < 65_536) raw += chunk;
          });
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: raw }));
        },
      );
      req.on("timeout", () => {
        req.destroy(new Error(`Kubernetes API PATCH timed out after ${timeoutMs}ms`));
      });
      req.on("error", reject);
      req.end(body);
    });

    if (response.status < 200 || response.status >= 300) {
      let detail = response.body.slice(0, 300);
      try {
        const parsed = JSON.parse(response.body);
        if (parsed?.message) detail = String(parsed.message);
      } catch {}
      throw new Error(`Kubernetes API returned ${response.status}: ${detail}`);
    }

    let generation = null;
    try {
      const parsed = JSON.parse(response.body);
      if (typeof parsed?.metadata?.generation === "number") generation = parsed.metadata.generation;
    } catch {}

    return {
      namespace: action.namespace,
      kind: action.kind,
      name: action.targetName,
      restartedAt,
      ...(generation !== null ? { generation } : {}),
    };
  };
}
