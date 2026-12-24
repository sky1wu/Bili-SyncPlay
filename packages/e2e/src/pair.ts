import type { Run } from "./run.js";
import type { Diagnostics } from "./artifacts.js";
import type { Build } from "./build.js";
import type { prepareServer } from "./server.js";
import { browserClient, type PairLauncher } from "./browser.js";

export async function launchClients(
  run: Run,
  output: Diagnostics,
  metadata: Record<string, unknown>,
  server: Awaited<ReturnType<typeof prepareServer>>,
  chrome: Build,
  launch?: PairLauncher,
) {
  // Wait for both setups even when one fails so late disposers cannot escape cleanup.
  const results = await Promise.allSettled(
    (["owner", "member"] as const).map((role) =>
      output.step(role, () =>
        browserClient(
          run,
          chrome,
          server.bootstrap,
          server.ca,
          role,
          output,
          launch,
        ),
      ),
    ),
  );
  const [owner, member] = results.map((r) => {
    if (r.status === "rejected") throw r.reason;
    return r.value;
  });
  const pair = [owner, member];
  metadata.browser = owner.context.browser()?.version();
  metadata.origins = pair.map((c) => c.origin);
  return { owner, member, pair };
}

export async function launchPair(
  run: Run,
  output: Diagnostics,
  metadata: Record<string, unknown>,
  server: Awaited<ReturnType<typeof prepareServer>>,
  chrome: Build,
  launch?: PairLauncher,
) {
  const { owner, member, pair } = await launchClients(
    run,
    output,
    metadata,
    server,
    chrome,
    launch,
  );
  const service = await server.start(pair.map((c) => c.origin));
  metadata.port = new URL(service.url).port;

  return { owner, member, pair, service };
}
