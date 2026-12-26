import { randomUUID } from "node:crypto";

const KEEP = 50;

/** Runs of actions that can take longer than a request. They live in memory only. */
export function createRuns({ audit, now = Date.now }) {
  const runs = new Map();
  const view = ({ promise, ...run }) => run;

  async function execute(run, action, handler) {
    const end = (status, extra) => {
      Object.assign(run, { status, finishedAt: new Date(now()).toISOString(), ...extra });
      audit({ run: run.id, caller: run.caller, action: run.action, op: action.op, outcome: status, error: extra.error });
    };
    try {
      const { output } = await handler(action, { now, mode: "apply" });
      end("succeeded", { output });
    } catch (err) {
      end("failed", { error: err.message, output: err.output });
    }
  }

  return {
    running: (action) => [...runs.values()].some((run) => run.action === action && run.status === "running"),
    start(caller, action, handler) {
      const run = { id: randomUUID(), caller, action: action.name, status: "running", startedAt: new Date(now()).toISOString() };
      runs.set(run.id, run);
      for (const [id, old] of runs) {
        if (runs.size <= KEEP) break;
        if (old.status !== "running") runs.delete(id);
      }
      audit({ run: run.id, caller, action: action.name, op: action.op, outcome: "started" });
      run.promise = execute(run, action, handler);
      return view(run);
    },
    get(id, caller) {
      const run = runs.get(id);
      return run && run.caller === caller ? view(run) : null;
    },
    async finish() {
      await Promise.all([...runs.values()].map((run) => run.promise));
    },
  };
}
