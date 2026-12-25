import { parseArgs } from "node:util";
import { createModel, modelLimit } from "./model.js";
import { execute, type Scenario } from "./runner.js";
import { smoke } from "./smoke.js";

const { values } = parseArgs({
  options: {
    seed: { type: "string", default: "701" },
    steps: { type: "string", default: String(modelLimit) },
  },
});
function decimal(value: string) {
  if (!/^[1-9][0-9]*$/.test(value))
    throw Error("Expected a positive decimal integer");
  return Number(value);
}
const model = createModel(decimal(values.seed), decimal(values.steps));
const journey = smoke(model);
const scenario: Scenario = {
  ...journey,
  async execute(run, output, metadata) {
    metadata.seed = model.report.seed;
    try {
      await journey.execute(run, output, metadata);
    } finally {
      await output.json("model", { ...model.report, ...model.failure() });
    }
  },
};
try {
  await execute([scenario]);
  console.log(
    "Verified model",
    model.report.seed,
    model.report.plan.length,
    "steps",
    Object.keys(model.report.edges).length,
    "edges",
  );
} catch {
  console.error(
    "Model failed. Shortest observed prefix and replay:",
    JSON.stringify(model.failure()),
  );
  process.exitCode = 1;
}
