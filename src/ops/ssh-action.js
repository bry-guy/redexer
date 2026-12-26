import { spawn } from "node:child_process";

const MAX_OUTPUT = 64 * 1024;

/**
 * Asks a host to run one of the actions installed there. Only the action's name and "plan" or "apply"
 * are sent; what they do is up to the host, whose authorized_keys must force the command.
 */
export function createSshActionOp({
  sshPath = "ssh",
  keyPath = process.env.REDEXER_SSH_KEY || "/etc/redexer/ssh/id_ed25519",
  knownHostsPath = process.env.REDEXER_SSH_KNOWN_HOSTS || "/etc/redexer/known_hosts",
  timeoutMs = 10 * 60_000,
} = {}) {
  return function runSshAction(action, { mode = "apply" } = {}) {
    const args = [
      "-F", "none", "-T", "-n",
      "-i", keyPath,
      "-p", String(action.port),
      "-o", "BatchMode=yes",
      "-o", "IdentitiesOnly=yes",
      "-o", "StrictHostKeyChecking=yes",
      "-o", `UserKnownHostsFile=${knownHostsPath}`,
      "-o", "GlobalKnownHostsFile=none",
      "-o", "ConnectTimeout=10",
      "-o", "ServerAliveInterval=15",
      `${action.user}@${action.host}`,
      `${action.remoteName} ${mode}`,
    ];
    return new Promise((resolve, reject) => {
      const child = spawn(sshPath, args, { stdio: ["ignore", "pipe", "pipe"] });
      let output = "";
      const add = (chunk) => {
        output = (output + chunk).slice(-MAX_OUTPUT);
      };
      child.stdout.setEncoding("utf8").on("data", add);
      child.stderr.setEncoding("utf8").on("data", add);
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, timeoutMs);
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code === 0) return resolve({ host: action.host, output });
        let why = `exit code ${code}`;
        if (timedOut) why = `no answer after ${timeoutMs / 1000}s; it may still be running on ${action.host}`;
        else if (code === 255) why = "ssh failed";
        reject(Object.assign(new Error(why), { output }));
      });
    });
  };
}
