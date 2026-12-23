import { membership, concurrent, superseded } from "./authority.js";
import { restart, memoryRestart, retries } from "./cluster.js";
import { background, exit, tabReload, tabClose, offline } from "./lifecycle.js";
import { weak, delayedRoles } from "./weak.js";
import { hold } from "./hold.js";
import { verifyResilienceScope } from "./operations.js";
import { matrix } from "./runner.js";
import { duplex, buffer } from "./duplex.js";
await matrix(
  [
    membership,
    concurrent,
    superseded,
    restart,
    memoryRestart,
    ...retries,
    background,
    exit,
    tabReload,
    tabClose,
    offline,
    ...weak,
    ...delayedRoles,
    hold,
    ...duplex,
    buffer,
  ],
  verifyResilienceScope,
);
