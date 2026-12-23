import { verifyResilienceScope } from "./operations.js";
import { matrix } from "./runner.js";
import { suites } from "./suites.js";

await matrix(suites.resilience, verifyResilienceScope);
