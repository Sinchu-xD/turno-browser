// Run after pnpm native:oracle. Include boundary conversions and alternate the order of each pair.
import { redactorImplementation, redactorMatcher } from "../../packages/browser/dist/native.js";
import { makeDoc, secrets } from "../browser/lib/redact-docs.mjs";
import { median } from "../browser/lib/stats.mjs";

for (const [masked, bytes] of [
  [16, 16384],
  [256, 1048576],
  [4096, 4194304],
]) {
  const fixture = secrets(masked);
  const doc = makeDoc("snapshot", bytes, fixture) + fixture.masked[0];
  const times = { TS: { build: [], find: [] }, native: { build: [], find: [] } };
  for (let i = 0; i <= 30; i++) {
    let reference;
    for (const mode of i % 2 ? ["on", "off"] : ["off", "on"]) {
      process.env.TURNO_BROWSER_NATIVE = mode;
      const impl = redactorImplementation();
      if ((impl === "native") !== (mode === "on")) throw new Error("implementation unavailable");
      const start = performance.now();
      const matcher = redactorMatcher(fixture.masked);
      const built = performance.now();
      const found = [...matcher.find(doc)];
      const end = performance.now();
      if (redactorImplementation() !== impl) throw new Error("unexpected fallback");
      if (reference && (reference.length !== found.length || reference.some((s, j) => found[j] !== s)))
        throw new Error("different matches");
      reference = found;
      if (i) {
        times[impl].build.push(built - start);
        times[impl].find.push(end - built);
      }
    }
  }
  for (const op of ["build", "find"]) {
    for (const impl of ["TS", "native"]) {
      const samples = times[impl][op];
      // For 30 observations the nearest-rank p99 is the largest sample.
      console.log({ masked, bytes, op, impl, medianMs: median(samples), p99Ms: Math.max(...samples) });
    }
    if (process.argv.includes("--gate") && masked === 256 && median(times.native[op]) > median(times.TS[op])) {
      console.error(`native ${op} slower at the median workload`);
      process.exitCode = 1;
    }
  }
}
