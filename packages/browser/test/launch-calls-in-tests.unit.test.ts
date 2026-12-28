import { readFileSync, readdirSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * A test that starts Chrome straight from the driver (`chromium.launch(`,
 * `chromium.launchPersistentContext(`, `.launchServer(`) says `chromiumSandbox` itself, true or
 * false: the driver's own default for it is not what turno runs, so a test never inherits it.
 */

const packages = fileURLToPath(new URL("../..", import.meta.url));
const SELF = basename(fileURLToPath(import.meta.url));

// A call on a browser type. Firefox and WebKit have no Chrome sandbox, so theirs are left alone.
const CALL =
  /(?:\b(chromium|firefox|webkit)\s*\??\.\s*launch(?:PersistentContext|Server)?|\.\s*launch(?:PersistentContext|Server))\s*\(/g;

// Lines that name a launch as text, not as a call, besides comments: the line of the bundle the
// contract pins, and the cases the scan in launch-options.test.ts checks itself against.
const TEXT: Record<string, readonly string[]> = {
  "browser/test/upstream-contract.test.ts": [
    'expect(src).toContain("await browserType.launchPersistentContext(userDataDir, launchOptions)");',
  ],
  "browser/test/launch-options.test.ts": [
    '"chromium.launch({",',
    '"await chromium.launchPersistentContext(dir, {",',
    '"firefox.launchPersistentContext(dir, {})",',
    '"playwright()[name].launchPersistentContext(dir, options)",',
    '"chromium.launchServer({})",',
  ],
};

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.name === "node_modules"
      ? []
      : e.isDirectory()
        ? files(join(dir, e.name))
        : /\.(?:[cm]?ts|[cm]?js)$/.test(e.name)
          ? [join(dir, e.name)]
          : [],
  );
}

/** The arguments of the call whose `(` is at `open`: up to the bracket that closes it. */
function argumentsAt(text: string, open: number): string {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    if (depth === 0) return text.slice(open, i + 1);
  }
  return text.slice(open);
}

/** Each Chrome launch in `text` whose arguments do not say `chromiumSandbox`, as `line: code`. */
function unsaid(text: string, textLines: readonly string[] = []): string[] {
  return [...text.matchAll(CALL)].flatMap((m) => {
    if (m[1] === "firefox" || m[1] === "webkit") return [];
    const at = m.index ?? 0;
    const lineNo = text.slice(0, at).split("\n").length;
    const line = text.split("\n")[lineNo - 1]?.trim() ?? "";
    if (/^(?:\/\/|\/?\*)/.test(line) || textLines.includes(line)) return [];
    const args = argumentsAt(text, at + m[0].length - 1);
    return /\bchromiumSandbox\s*:/.test(args) ? [] : [`${lineNo}: ${line}`];
  });
}

describe("Chrome launches in tests", () => {
  it("say chromiumSandbox themselves", () => {
    const dirs = readdirSync(packages, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => join(packages, e.name, "test"))
      .filter((d) => {
        try {
          return readdirSync(d).length > 0;
        } catch {
          return false;
        }
      });
    expect(dirs.length).toBeGreaterThan(0);
    const found = dirs.flatMap((dir) =>
      files(dir)
        .filter((file) => basename(file) !== SELF)
        .flatMap((file) => {
          const rel = relative(packages, file).split("\\").join("/");
          return unsaid(readFileSync(file, "utf8"), TEXT[rel]).map((hit) => `${rel}:${hit}`);
        }),
    );
    expect(found).toEqual([]);
  });

  it("are found on one line or over several, and a said value passes either way", () => {
    for (const call of [
      'browser = await chromium.launch({ channel: "chrome", headless: true });',
      "const ctx = await chromium.launchPersistentContext(dir, {\n  headless: true,\n  env,\n});",
      "await pw.chromium.launch(options);",
      "playwright()[name].launchPersistentContext(dir, options)",
      "chromium.launchServer({})",
      "\"chromium.launch({ channel: 'chrome', timeout: 20000 })\",",
    ])
      expect(unsaid(call), call).toHaveLength(1);
    for (const call of [
      'chromium.launch({ channel: "chrome", chromiumSandbox: true });',
      "chromium.launchPersistentContext(dir, {\n  args: [f(x)],\n  chromiumSandbox: false,\n})",
      "firefox.launchPersistentContext(dir, {})",
      "webkit.launch()",
      "// A call on a browser type: `chromium.launch(`.",
      " * Starts it with `chromium.launch({ headless: true })`.",
      "engine.launch(request)",
      "createEngine(config).launch({ config })",
    ])
      expect(unsaid(call), call).toEqual([]);
  });

  it("read a call's own arguments only, not what follows it", () => {
    expect(unsaid("chromium.launch({ headless: true });\nconst o = { chromiumSandbox: true };")).toHaveLength(1);
  });
});
