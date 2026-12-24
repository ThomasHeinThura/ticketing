/** Legacy timestamp columns store UTC wall-clock values, including SQL defaults. */
export function withUtcDatabaseSession(connectionString: string): string {
  const url = new URL(connectionString);
  const options = url.searchParams.get("options");
  // pg's connection-string options override Pool.options, so enforce UTC here.
  // Keep operator-supplied startup settings; the final timezone setting wins.
  // JIT is off by default: the reach predicates make many small expressions, and compiling
  // them took seconds for queries that run in milliseconds. An operator can turn it back on.
  url.searchParams.set(
    "options",
    `-c jit=off ${options ? `${options} ` : ""}-c TimeZone=UTC`,
  );
  return url.toString();
}
