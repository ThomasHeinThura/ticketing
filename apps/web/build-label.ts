export function buildLabel(version?: string, revision?: string) {
  if (version && version !== "0.0.0-edge" && version !== "0.0.0-dev") {
    return `v${version}`;
  }
  const channel = version === "0.0.0-edge" ? "Edge" : "Dev";
  return revision && /^[a-f0-9]{40}$/i.test(revision)
    ? `${channel} · ${revision.slice(0, 9)}`
    : channel;
}
