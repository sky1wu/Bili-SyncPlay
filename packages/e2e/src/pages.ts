import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { verifyPageScope } from "./operations.js";
import { readiness, autoNext } from "./transitions.js";
import { bootstrap } from "./bootstrap.js";
import { navigation } from "./navigation.js";
import { defaults, addresses, failures } from "./addresses.js";
import { parseArgs } from "node:util";
import { execute } from "./runner.js";
import { identities } from "./identities.js";
import { settings, confirmation } from "./forms.js";
import { pageUI } from "./page-ui.js";

const { values } = parseArgs({ options: { scenario: { type: "string" } } });
const paths = await execute(
  [
    ...identities,
    settings,
    confirmation,
    pageUI,
    defaults,
    addresses,
    failures,
    navigation,
    bootstrap,
    ...readiness,
    autoNext,
  ],
  values.scenario,
);

if (!values.scenario) {
  const keys = new Set<string>();
  for (const path of paths) {
    const records = JSON.parse(
      await readFile(join(path, "evidence.json"), "utf8"),
    );
    for (const op of records.executions) keys.add(op.operationKey);
  }
  const count = verifyPageScope(keys);
  console.log(
    "Verified",
    count,
    "distinct operations across",
    paths.length,
    "scenarios",
  );
}
