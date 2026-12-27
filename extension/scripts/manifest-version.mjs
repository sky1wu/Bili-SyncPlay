// One version is written to npm packages and both extension manifests. Use
// the workspace's three components and Chromium's narrower numeric limits.
export function requireManifestVersion(version) {
  const parts = typeof version === "string" ? version.split(".") : [];
  if (
    parts.length !== 3 ||
    version === "0.0.0" ||
    !parts.every(
      (part) => /^(?:0|[1-9]\d{0,4})$/.test(part) && Number(part) <= 65535,
    )
  ) {
    throw new Error(
      `Invalid extension version "${version}". Expected X.Y.Z with integers from 0 to 65535, no leading zeros and at least one nonzero component.`,
    );
  }
  return version;
}
