import { fork } from "node:child_process";
import { once } from "node:events";
import { domains, suites, type Domain } from "./suites.js";
import type { Receipt } from "./suite-coverage.js";

export async function runDomain(
  suiteId: string,
  domain: Domain,
  receipts: Receipt[],
) {
  const child = fork(
    new URL("./suite-worker.ts", import.meta.url),
    [suiteId, domain],
    {
      execArgv: ["--import", "tsx"],
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      env: {
        ...process.env,
        REDIS_URL: domain === "resilience" ? process.env.REDIS_URL : undefined,
        GITHUB_OUTPUT: undefined,
        GITHUB_STEP_SUMMARY: undefined,
      },
    },
  );
  let index = 0,
    active: Receipt | undefined,
    problem: string | undefined;
  child.on("message", (msg: Partial<Receipt>) => {
    if (msg.rejection && active) {
      active.rejection = msg.rejection;
      active = undefined;
      problem = "diagnostics-rejected";
    } else if (msg.files && active && !active.files) {
      active.files = msg.files;
      active = undefined;
    } else if (
      !active &&
      msg.scenarioId &&
      msg.scenarioId === suites[domain][index]?.id &&
      msg.runId &&
      msg.attemptId
    ) {
      active = {
        domain,
        scenarioId: msg.scenarioId,
        runId: msg.runId,
        attemptId: msg.attemptId,
      };
      receipts.push(active);
      console.log(domain, active.scenarioId, active.runId);
      index++;
    } else problem = "unexpected-receipt";
  });
  const [code] = await once(child, "close");
  if (problem || code !== 0 || active || index !== suites[domain].length)
    throw Error(domain + " " + (problem ?? "worker-failed"));
}

export async function schedule(
  run: (domain: Domain) => Promise<void>,
  now = () => performance.now(),
) {
  const start = now();
  await run("smoke");
  if (now() - start > 300000) throw Error("smoke timeout");
  // Each lane owns a separate Node event loop. Synchronous media encoding
  // must never stall another lane's time-sensitive browser sampling.
  const remaining = domains.filter((domain) => domain !== "smoke");
  const lanes = await Promise.allSettled(
    remaining.map(async (domain) => run(domain)),
  );
  for (const lane of lanes) if (lane.status === "rejected") throw lane.reason;
}
