import { spawnSync } from "node:child_process";
import { copyFileSync } from "node:fs";
import { join } from "node:path";
import { Writable } from "node:stream";
import { sandbox } from "./helpers/sandbox.js";
import { afterEach, expect, it, vi } from "vitest";
import { MultiMatch } from "../src/multi-match.js";
import { onePassByEnv, Redactor, redactStream } from "../src/redact.js";
import { redactorImplementation, redactorMatcher } from "../src/native.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it.each([undefined, "off", "oracle"])("keeps TypeScript with flag %s", (flag) => {
  vi.stubEnv("TURNO_BROWSER_NATIVE", flag);
  const warn = vi.spyOn(console, "error");
  expect(redactorImplementation()).toBe("TS");
  expect(redactorMatcher(["abcd"])).toBeInstanceOf(MultiMatch);
  expect(warn).not.toHaveBeenCalled();
});

it("reports an absent addon only once and still matches", () => {
  const sb = sandbox();
  try {
    sb.write("package.json", '{"type":"module"}');
    for (const file of ["native.js", "multi-match.js"]) copyFileSync(join("dist", file), join(sb.home, file));
    const child = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      import {redactorMatcher, redactorImplementation} from "./native.js";
      for (let i=0; i<2; i++) {
        const matches = redactorMatcher(["abcd"]).find("abcd");
        if (!matches.has("abcd") || redactorImplementation() !== "TS") process.exit(1);
      }
    `,
      ],
      { cwd: sb.home, env: { ...sb.env, TURNO_BROWSER_NATIVE: "on" }, encoding: "utf8" },
    );
    expect(child.status).toBe(0);
    expect(child.stderr.trim().split("\n")).toEqual(["turno-browser: native redactor unavailable, using TS"]);
  } finally {
    sb.cleanup();
  }
});

it.runIf(process.env.NATIVE_ORACLE === "1")("runs the installed addon against the one-pass twin", async () => {
  vi.stubEnv("TURNO_BROWSER_NATIVE", "on");
  expect(onePassByEnv()).toBe(true);
  expect(redactorImplementation()).toBe("native");
  const words = ["shadow", "hadow", "adow", "\ud800\0end", "é\udfff😀", "shadow", "", "xxÿÿ!"];
  const native = redactorMatcher(words);
  const ts = new MultiMatch(words);
  let state = 123;
  for (let i = 0; i < 10_000; i++) {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    const doc = words.map((s, j) => ((state >>> j) & 1 ? s : String.fromCharCode((state >>> j) & 65535))).join("");
    if ([...native.find(doc)].join(",") !== [...ts.find(doc)].join(",")) throw new Error(`matcher difference at ${i}`);
  }
  const pair = ["off", "on"].map((flag) => {
    let id = 0;
    const r = new Redactor({ onePass: { from: 0 }, markId: () => `m${++id}` });
    r.maskStream(words, "[masked]");
    let result = "";
    const stream = new Writable({
      write(chunk, _encoding, done) {
        result += chunk.toString();
        done();
      },
    });
    redactStream(stream, r);
    return (input: string[]) => {
      vi.stubEnv("TURNO_BROWSER_NATIVE", flag);
      if (input.length === 1) return r.text(input[0]!);
      result = "";
      for (const chunk of input) stream.write(chunk);
      return result;
    };
  });
  const same = (...input: string[]) => {
    const [a, b] = pair.map((run) => run(input));
    if (a !== b) throw new Error("redactor difference");
    return a;
  };
  let splitCases = 0;
  let splitUnchanged = 0;
  let wholeUnchanged = 0;
  for (const alphabet of ["base64", "base64url"] as const) {
    for (const prefix of ["", "x", "xy"]) {
      const raw = Buffer.from(`${prefix}xxÿÿ!`).toString(alphabet).replace(/=+$/, "");
      for (const form of [raw, raw.padEnd(Math.ceil(raw.length / 4) * 4, "=")]) {
        if (same(form) === form) wholeUnchanged++;
        for (let at = 1; at < form.length; at++) {
          splitCases++;
          if (same(form.slice(0, at), form.slice(at)) === form) splitUnchanged++;
        }
      }
    }
  }
  console.info({ splitCases, splitUnchanged, wholeUnchanged });
  const fixtures = new URL("../../../bench/browser/lib/fixtures.mjs", import.meta.url);
  const site = await (await import(fixtures.href)).startSite();
  try {
    for (const path of ["/catalog", "/orders"]) {
      const url = new URL(path, site.url);
      if (url.hostname !== "127.0.0.1") throw new Error("expected a loopback fixture");
      const response = await fetch(url, { redirect: "error" });
      const document = await response.text();
      expect(response.ok && document.length > 10000).toBe(true);
      same(document.repeat(Math.ceil(1048576 / document.length)) + words.join(" "));
    }
  } finally {
    await site.close();
  }
  same(" ".repeat(8 * 1024 * 1024) + words.join(" "));
  expect(redactorImplementation()).toBe("native");
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  const oversized = Array<string>(2048).fill("a".repeat(1024));
  expect(redactorMatcher(oversized)).toBeInstanceOf(MultiMatch);
  expect(redactorImplementation()).toBe("TS");
  expect(native.find("shadow")).toEqual(ts.find("shadow"));
  expect(warn).toHaveBeenCalledTimes(1);
});
