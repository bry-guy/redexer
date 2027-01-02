import { spawn } from "node:child_process";

const MAX_OUTPUT = 64 * 1024;

export function createSshProbeOp({
  sshPath = "ssh",
  keyPath = process.env.REDEXER_SSH_KEY || "/etc/redexer/ssh/id_ed25519",
  knownHostsPath = process.env.REDEXER_SSH_KNOWN_HOSTS || "/etc/redexer/known_hosts",
  timeoutMs = 30_000,
} = {}) {
  return function runSshProbe(action) {
    const effectiveTimeoutMs = action.timeoutMs ?? timeoutMs;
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
      action.probe,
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
      }, effectiveTimeoutMs);
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code === 0) return resolve({ host: action.host, probe: action.probe, output });
        let why = `exit code ${code}`;
        if (timedOut) why = `probe timed out after ${effectiveTimeoutMs / 1000}s on ${action.host}`;
        else if (code === 255) why = "ssh failed";
        reject(Object.assign(new Error(why), { output }));
      });
    });
  };
}
