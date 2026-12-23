import { roundFile } from "./soak-metrics.js";
import { appendFile } from "node:fs/promises";
import { verifyUpload, cleanupSuite } from "./suite-files.js";

const id = process.env.SUITE_ID;
if (!id) throw Error("Expected an E2E suite ID");
const command = process.argv[2];
if (command === "cleanup") {
  await cleanupSuite(id);
} else if (command === "verify") {
  const { GITHUB_OUTPUT, GITHUB_SHA, MANIFEST_HASH } = process.env;
  if (!GITHUB_OUTPUT || !GITHUB_SHA || !MANIFEST_HASH)
    throw Error("Missing artifact attestation");
  try {
    const { paths, bytes } = await verifyUpload(id, MANIFEST_HASH, GITHUB_SHA);
    let uploadBytes = bytes;
    if (Number(process.env.SOAK_ROUND) > 0) {
      const metrics = await roundFile(id, GITHUB_SHA, bytes);
      paths.push(metrics.path);
      uploadBytes += metrics.bytes;
    }
    await appendFile(
      GITHUB_OUTPUT,
      "files<<END_VERIFIED_E2E\n" +
        paths.join("\n") +
        "\nEND_VERIFIED_E2E\nbytes=" +
        uploadBytes +
        "\n",
    );
  } catch {
    throw Error(
      "Upload rejected: invalid manifest, unsafe file or changed contents",
    );
  }
} else throw Error("Unknown artifact command");
