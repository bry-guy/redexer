import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";

const ACTION_NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const K8S_NAME = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
const SHA256_HEX = /^[a-f0-9]{64}$/;
const SUPPORTED_OPS = new Set(["k8s-rollout-restart", "ssh-action"]);
// No leading "-", which ssh would read as an option.
const SSH_NAME = /^[a-z0-9][a-z0-9._-]{0,252}$/;

function parseScalar(raw) {
  const s = raw.trim();
  if (s === "true") return true;
  if (s === "false") return false;
  if (s === "null" || s === "~") return null;
  if (/^-?\d+$/.test(s)) return Number(s);
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    if (s.startsWith('"')) {
      try { return JSON.parse(s); } catch { return s.slice(1, -1); }
    }
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (s.startsWith("[") && s.endsWith("]")) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(",").map((part) => parseScalar(part));
  }
  return s;
}

export function parseSimpleYaml(text) {
  const trimmed = text.trim();
  if (!trimmed) return {};
  if (trimmed.startsWith("{")) return JSON.parse(trimmed);

  const lines = text
    .split(/\r?\n/)
    .map((line) => {
      let inSingle = false;
      let inDouble = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === "'" && !inDouble) inSingle = !inSingle;
        else if (ch === '"' && !inSingle && line[i - 1] !== "\\") inDouble = !inDouble;
        else if (ch === "#" && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]))) {
          return line.slice(0, i);
        }
      }
      return line;
    })
    .map((line) => line.replace(/\s+$/, ""))
    .filter((line) => line.trim().length > 0);

  let idx = 0;
  const indentOf = (l) => l.length - l.trimStart().length;

  function parseBlock(minIndent) {
    if (idx >= lines.length) return {};
    const first = lines[idx];
    const baseIndent = indentOf(first);
    if (baseIndent < minIndent) return {};

    if (first.trimStart().startsWith("- ")) {
      const arr = [];
      while (idx < lines.length) {
        const line = lines[idx];
        const ind = indentOf(line);
        if (ind < baseIndent) break;
        if (ind > baseIndent) throw new Error(`Unexpected indentation in YAML list: "${line.trim()}"`);
        const content = line.trimStart();
        if (!content.startsWith("- ")) break;
        const rest = content.slice(2).trim();
        idx++;
        if (!rest) {
          arr.push(parseBlock(baseIndent + 1));
        } else if (/^[A-Za-z0-9_.-]+\s*:(?:\s|$)/.test(rest)) {
          const colon = rest.indexOf(":");
          const key = rest.slice(0, colon).trim();
          const val = rest.slice(colon + 1).trim();
          const obj = {};
          obj[key] = val ? parseScalar(val) : parseBlock(baseIndent + 2);
          if (idx < lines.length && indentOf(lines[idx]) > baseIndent) {
            const more = parseBlock(baseIndent + 1);
            if (more && typeof more === "object" && !Array.isArray(more)) Object.assign(obj, more);
          }
          arr.push(obj);
        } else {
          arr.push(parseScalar(rest));
        }
      }
      return arr;
    }

    const obj = {};
    while (idx < lines.length) {
      const line = lines[idx];
      const ind = indentOf(line);
      if (ind < baseIndent) break;
      if (ind > baseIndent) throw new Error(`Unexpected indentation in YAML mapping: "${line.trim()}"`);
      const content = line.trimStart();
      if (content.startsWith("- ")) break;
      const colon = content.indexOf(":");
      if (colon < 0) throw new Error(`Invalid YAML line: "${content}"`);
      const key = content.slice(0, colon).trim();
      const val = content.slice(colon + 1).trim();
      idx++;
      if (val) obj[key] = parseScalar(val);
      else if (idx < lines.length && indentOf(lines[idx]) > baseIndent) obj[key] = parseBlock(baseIndent + 1);
      else obj[key] = null;
    }
    return obj;
  }

  const parsed = parseBlock(0);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Config YAML must be a mapping");
  }
  return parsed;
}

export function parseDurationMs(value, fallbackMs = 15 * 60_000) {
  if (value === undefined || value === null || value === "") return fallbackMs;
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return Math.round(value * 1000);
  const str = String(value).trim();
  const match = str.match(/^(\d+)(ms|s|m|h)?$/);
  if (!match) throw new Error(`Invalid duration "${value}"`);
  const n = Number(match[1]);
  const unit = match[2] || "s";
  if (unit === "ms") return n;
  if (unit === "s") return n * 1000;
  if (unit === "m") return n * 60_000;
  return n * 3600_000;
}

export function normalizeActionsConfig(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Actions config must be an object");
  }
  const source = raw.actions;
  if (!source || typeof source !== "object" || Array.isArray(source)) {
    throw new Error("Actions config must contain an actions mapping");
  }
  const actions = new Map();
  for (const [name, spec] of Object.entries(source)) {
    if (!ACTION_NAME.test(name)) throw new Error(`Invalid action name "${name}"`);
    if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
      throw new Error(`Action "${name}" must be an object`);
    }
    const op = String(spec.op ?? "").trim();
    if (!SUPPORTED_OPS.has(op)) throw new Error(`Action "${name}": unsupported op "${op}"`);
    const cooldownMs = parseDurationMs(spec.cooldown, 15 * 60_000);
    if (op === "k8s-rollout-restart") {
      const namespace = String(spec.namespace ?? "").trim();
      if (!K8S_NAME.test(namespace)) throw new Error(`Action "${name}": invalid namespace "${namespace}"`);
      const deployment = spec.deployment != null ? String(spec.deployment).trim() : "";
      const statefulset = spec.statefulset != null ? String(spec.statefulset).trim() : "";
      if (Boolean(deployment) === Boolean(statefulset)) {
        throw new Error(`Action "${name}": set exactly one of deployment or statefulset`);
      }
      const targetName = deployment || statefulset;
      if (!K8S_NAME.test(targetName)) throw new Error(`Action "${name}": invalid target "${targetName}"`);
      actions.set(name, {
        name,
        op,
        namespace,
        kind: deployment ? "deployments" : "statefulsets",
        targetName,
        cooldownMs,
      });
    } else if (op === "ssh-action") {
      const host = String(spec.host ?? "").trim();
      const user = String(spec.user ?? "infra-actions").trim();
      const remoteName = String(spec.remoteName ?? name).trim();
      const port = Number(spec.port ?? 22);
      if (!SSH_NAME.test(host)) throw new Error(`Action "${name}": invalid host "${host}"`);
      if (!SSH_NAME.test(user)) throw new Error(`Action "${name}": invalid user "${user}"`);
      if (!ACTION_NAME.test(remoteName)) throw new Error(`Action "${name}": invalid remoteName "${remoteName}"`);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Action "${name}": invalid port`);
      actions.set(name, { name, op, host, user, port, remoteName, cooldownMs });
    }
  }
  if (actions.size === 0) throw new Error("Actions config must define at least one action");
  return actions;
}

export function loadActionsConfig(filePath) {
  const raw = parseSimpleYaml(readFileSync(filePath, "utf8"));
  return normalizeActionsConfig(raw);
}

export function sha256Buffer(value) {
  return createHash("sha256").update(String(value), "utf8").digest();
}

export function normalizeTokensConfig(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Tokens config must be an object mapping caller id to { token|sha256, actions }");
  }
  const entries = [];
  for (const [caller, spec] of Object.entries(raw)) {
    if (!caller || typeof caller !== "string") throw new Error("Token caller id must be a non-empty string");
    if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
      throw new Error(`Token entry "${caller}" must be an object`);
    }
    let digest;
    if (typeof spec.sha256 === "string" && spec.sha256.trim()) {
      const hex = spec.sha256.trim().toLowerCase();
      if (!SHA256_HEX.test(hex)) throw new Error(`Token entry "${caller}": invalid sha256 digest`);
      digest = Buffer.from(hex, "hex");
    } else if (typeof spec.token === "string" && spec.token.length >= 16) {
      digest = sha256Buffer(spec.token);
    } else {
      throw new Error(`Token entry "${caller}": requires token (>=16 chars) or sha256`);
    }
    const actions = Array.isArray(spec.actions)
      ? [...new Set(spec.actions.map((a) => String(a).trim()).filter(Boolean))]
      : [];
    if (!actions.length) throw new Error(`Token entry "${caller}": actions must be a non-empty list`);
    entries.push({ caller, digest, actions: new Set(actions) });
  }
  if (!entries.length) throw new Error("Tokens config must define at least one caller");
  return entries;
}

export function loadTokensConfig(filePath, env = process.env) {
  if (filePath && existsSync(filePath)) {
    const raw = JSON.parse(readFileSync(filePath, "utf8"));
    return normalizeTokensConfig(raw);
  }
  if (env.REDEXER_TOKEN && env.REDEXER_TOKEN_ACTIONS) {
    const actions = env.REDEXER_TOKEN_ACTIONS.split(",").map((s) => s.trim()).filter(Boolean);
    return normalizeTokensConfig({
      default: { token: env.REDEXER_TOKEN, actions },
    });
  }
  throw new Error(`No tokens file found at ${filePath} and REDEXER_TOKEN is not set`);
}

export function authenticateBearer(authHeader, tokenEntries) {
  if (typeof authHeader !== "string") return null;
  const match = authHeader.match(/^Bearer\s+(\S+)$/i);
  if (!match) return null;
  const presented = sha256Buffer(match[1]);
  let matched = null;
  for (const entry of tokenEntries) {
    if (timingSafeEqual(presented, entry.digest)) {
      matched = entry;
    }
  }
  return matched;
}
