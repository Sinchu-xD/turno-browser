import { execFileSync } from "node:child_process";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform !== "linux" || process.arch !== "x64") throw new Error("Callgrind baseline requires Linux x64");
const cwd = fileURLToPath(new URL("../native", import.meta.url));
const log = execFileSync("cargo", ["build", "--locked", "--release", "--bench", "redactor", "--message-format=json"], {
  cwd,
  encoding: "utf8",
});
const binary = log
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line))
  .find((item) => item.target?.name === "redactor" && item.executable)?.executable;
if (!binary) throw new Error("redactor bench missing");
const dir = mkdtempSync(join(tmpdir(), "turno-callgrind-"));
try {
  const path = join(dir, "instructions");
  execFileSync(
    "valgrind",
    [
      "--tool=callgrind",
      "--collect-atstart=no",
      "--toggle-collect=turno_find",
      `--callgrind-out-file=${path}`,
      binary,
      "--instructions",
    ],
    { stdio: "inherit" },
  );
  const counts = readFileSync(path, "utf8");
  const ir = Number(/^summary: (\d+)$/m.exec(counts)?.[1]);
  if (!/^events: Ir$/m.test(counts) || !(ir > 0)) throw new Error("missing instruction count");
  const baseline = Number(readFileSync(join(cwd, "turno-redactor/benches/instructions.txt"), "utf8"));
  console.log(`find: ${ir} instructions (baseline ${baseline})`);
  if (!(baseline > 0) || ir > baseline * 1.02) throw new Error("invalid baseline or regression above 2%");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
