export function kbText(value: unknown, max = 200) {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= max &&
    !value.includes("\u0000")
    ? value
    : undefined;
}

export function kbQuery(entries: Record<string, string | undefined>) {
  const query = new URLSearchParams();
  for (const [key, entry] of Object.entries(entries))
    if (entry) query.set(key, entry);
  const suffix = query.toString();
  return suffix ? `?${suffix}` : "";
}
