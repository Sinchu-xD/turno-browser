#!/usr/bin/env node
// The license texts of what the turno-input binaries contain, for the release targets: the
// crates linked into turno-input, and the Rust standard library with what it links. Proc macros
// are left out: none of their code is in a binary. The release workflow attaches the result to
// each turno-input release as THIRD_PARTY_LICENSES.txt, so the texts describe the binaries they
// come with.
//   node scripts/crate-licenses.mjs [--addon] [--out <file>]
// --addon includes the optional Linux redactor in the native package notices.
// The standard library's part comes from the pinned toolchain's own sources (the rust-src
// component): its library Cargo.lock and vendored crates, resolved for `std` with every feature,
// so it is a superset of what a build links whichever std features the release used.
// Fails when the native license list excludes a linked crate or its text is missing.
// Needs cargo and the toolchain native/turno-input
// pins (it runs in CI and in the release workflow, not in pnpm check).
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const crate = fileURLToPath(new URL("../native/turno-input", import.meta.url));
const TARGETS = [
  "aarch64-apple-darwin",
  "x86_64-apple-darwin",
  "x86_64-unknown-linux-gnu",
  "aarch64-unknown-linux-gnu",
  // The static binaries of the npm packages turno-browser-native-linux-* (release.yml).
  "x86_64-unknown-linux-musl",
  "aarch64-unknown-linux-musl",
];
const LICENSE_FILE = /^(licen[cs]e|copying|notice|unlicense)/i;
// The folders of the standard library's sources with license files of their own, relative to
// library/. A Rust update that adds, moves or drops one fails here until someone reads its texts
// and updates this list. It does not see a tree that enters without a literal #[path] (through
// include!, a macro or a build script), so when the pinned toolchain changes, read std's tree again.
const STD_TREES = [
  "backtrace",
  "compiler-builtins",
  "compiler-builtins/libm",
  "portable-simd",
  "portable-simd/crates/core_simd",
  "stdarch/crates/core_arch",
];
// Run in the toolchain the crate pins, also from the standard library's folder.
const toolchain = /^channel\s*=\s*"([^"]+)"/m.exec(readFileSync(join(crate, "rust-toolchain.toml"), "utf8"))?.[1];
const run = (cmd, args, cwd = crate, env = {}) =>
  execFileSync(cmd, args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 << 20,
    env: { ...process.env, RUSTUP_TOOLCHAIN: toolchain, ...env },
  });

const { out, addon, list } = parseArgs({
  options: {
    out: { type: "string" },
    addon: { type: "boolean" },
    list: { type: "boolean" },
  },
}).values;
const problems = [];
const rule = "=".repeat(78);
const licenseFiles = (dir) =>
  readdirSync(dir)
    .filter((f) => LICENSE_FILE.test(f) && statSync(join(dir, f)).isFile())
    .sort();
const texts = (dir) => licenseFiles(dir).flatMap((f) => [`--- ${f} ---`, readFileSync(join(dir, f), "utf8").trimEnd()]);

/** The packages `cargo tree` reaches from `root` for the four targets, from `cargo metadata`. */
function linked(cwd, treeArgs, metaArgs, env = {}, targets = TARGETS) {
  const seen = new Set();
  for (const target of targets) {
    const tree = run(
      "cargo",
      ["tree", ...treeArgs, "-e", "normal,no-proc-macro", "--target", target, "--prefix", "none", "--format", "{p}"],
      cwd,
      env,
    );
    for (const line of tree.split("\n").filter(Boolean)) {
      const [name, v] = line.split(" ");
      seen.add(`${name} ${v.replace(/^v/, "")}`);
    }
  }
  const meta = JSON.parse(run("cargo", ["metadata", "--format-version", "1", ...metaArgs], cwd, env));
  const packages = meta.packages
    .filter((p) => seen.has(`${p.name} ${p.version}`))
    .sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
  if (packages.length !== seen.size)
    problems.push(`cargo metadata lists ${packages.length} of the ${seen.size} crates in ${cwd}`);
  return { packages, meta };
}

const section = (title, url, body) => [rule, title, url ?? "", "", ...body].join("\n");

// turno-input's own crates.
// --frozen: the queries read what cargo already fetched (the build or `cargo fetch --locked` before
// this) and write nothing.
const own = linked(crate, ["--frozen"], ["--frozen"], {}, addon ? TARGETS.filter((t) => t.endsWith("-musl")) : TARGETS);
const packages = own.packages.filter((p) => p.name !== "turno-input");
const workspace = dirname(crate);
if (addon) {
  const redactor = linked(
    workspace,
    ["--frozen", "-p", "turno-native"],
    ["--frozen"],
    {},
    TARGETS.filter((t) => t.endsWith("-linux-gnu")),
  );
  for (const p of redactor.packages) {
    if (p.source && !packages.some((q) => q.id === p.id)) packages.push(p);
  }
}
// Unicode-3.0 is a permissive, OSI-approved Unicode data license compatible with Apache-2.0.
const permitted = new Set(["MIT", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "OFL-1.1", "Unicode-3.0"]);
const sections = [];
for (const p of packages) {
  const valid = p.license?.split(" AND ").every((part) =>
    part
      .replace(/[()]/g, "")
      .split(" OR ")
      .some((license) => permitted.has(license)),
  );
  if (!valid) problems.push(`${p.name} ${p.version}: license ${p.license ?? "not declared"} is not allowed`);
  const dir = dirname(p.manifest_path);
  let files = texts(dir);
  if ((p.name === "napi" || p.name === "napi-sys") && !files.length) {
    // The two archives point at the same repository revision, whose root holds the MIT text.
    const revision = JSON.parse(readFileSync(join(dir, ".cargo_vcs_info.json"), "utf8")).git.sha1;
    if (revision !== "98c987fde39c24d6f59248efea50f7c0853122ad") throw new Error("Review native/napi-LICENSE.txt");
    files = [readFileSync(join(workspace, "napi-LICENSE.txt"), "utf8").trimEnd()];
  }
  if (!files.length) problems.push(`${p.name} ${p.version}: the crate ships no license file`);
  sections.push(section(`${p.name} ${p.version} (${p.license})`, p.repository, files));
}
if (list) {
  if (problems.length) throw new Error(problems.join("\n"));
  console.log(JSON.stringify(packages.map(({ name, version, license }) => [name, version, license]).sort()));
  process.exit(0);
}

// The standard library. Its workspace declares an unstable cargo feature, which RUSTC_BOOTSTRAP
// lets this cargo read; nothing is built.
const sysroot = run("rustc", ["--print", "sysroot"]).trim();
const library = join(sysroot, "lib", "rustlib", "src", "rust", "library");
const docs = join(sysroot, "share", "doc", "rust", "licenses");
const rustTexts = ["Apache-2.0.txt", "MIT.txt", "LLVM-exception.txt"].map((f) => join(docs, f));
for (const f of rustTexts) if (!existsSync(f)) problems.push(`the toolchain has no ${f}`);
const stdSections = [];
const inTree = [];
if (!existsSync(join(library, "Cargo.lock"))) {
  problems.push(
    `the toolchain has no standard library sources: run rustup component add rust-src --toolchain ${toolchain}`,
  );
} else {
  const boot = { RUSTC_BOOTSTRAP: "1" };
  const std = linked(library, ["--frozen", "-p", "std", "--all-features"], ["--frozen", "--all-features"], boot);
  const withFiles = new Map(); // folder under library/ -> what it covers
  const add = (d, what) => withFiles.set(d, [...new Set([...(withFiles.get(d) ?? []), what])]);
  // The nearest folder from `dir` up to library/ (excluded) with license files, if any.
  const licensed = (dir) => {
    let d = dir;
    while (d.startsWith(library + sep) && !licenseFiles(d).length) d = dirname(d);
    return d.startsWith(library + sep) ? d : undefined;
  };
  const scan = (dir) =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? scan(join(dir, e.name)) : e.name.endsWith(".rs") ? [join(dir, e.name)] : [],
    );
  for (const p of std.packages) {
    const dir = dirname(p.manifest_path);
    if (p.source) {
      // A vendored crates.io crate.
      if (!licenseFiles(dir).length) problems.push(`${p.name} ${p.version}: the crate ships no license file`);
      stdSections.push(section(`${p.name} ${p.version} (${p.license})`, p.repository, texts(dir)));
      continue;
    }
    // A crate of the Rust project: its own license files, if it or a folder above it has some.
    const own = licensed(dir);
    if (own) add(own, p.name);
    else inTree.push(p.name);
    // Sources it compiles in with #[path] from outside its folder (backtrace, stdarch, libm, ...).
    for (const file of existsSync(join(dir, "src")) ? scan(join(dir, "src")) : [])
      for (const m of readFileSync(file, "utf8").matchAll(/#\[path\s*=\s*"([^"]+)"\]/g)) {
        const target = resolve(dirname(file), m[1]);
        if (!existsSync(target) || !relative(dir, target).startsWith("..")) continue;
        const d = licensed(dirname(target));
        if (d) add(d, `${relative(library, d)} (compiled into ${p.name})`);
        else problems.push(`${relative(library, target)}, compiled into ${p.name}, has no license file above it`);
      }
  }
  const found = [...withFiles.keys()].map((d) => relative(library, d).split(sep).join("/"));
  for (const t of found.filter((t) => !STD_TREES.includes(t)))
    problems.push(`the standard library has a new folder with license files, ${t}: read them and add it to STD_TREES`);
  for (const t of STD_TREES.filter((t) => !found.includes(t)))
    problems.push(`the standard library no longer uses ${t}: check and remove it from STD_TREES`);
  for (const [d, names] of [...withFiles].sort())
    stdSections.push(
      section(`${relative(library, d)}: ${names.join(", ")}`, "https://github.com/rust-lang/rust", texts(d)),
    );
}

for (const p of problems) console.error(`crate licenses: ${p}`);
if (problems.length) process.exit(1);

const version = own.packages.find((p) => p.name === "turno-input").version;
const rustVersion = run("rustc", ["--version"]).trim().split(" ")[1];
const text = [
  `Third-party licenses of turno-input ${version}${addon ? " and turno-native" : ""}`,
  "",
  "The binaries contain the crates below and the Rust standard library with the crates",
  "it links. Each section names a crate, the license it declares and the license files it ships.",
  "",
  ...sections,
  "",
  rule,
  `Rust standard library ${rustVersion} (MIT OR Apache-2.0)`,
  "https://github.com/rust-lang/rust",
  "Copyrights in the Rust project are retained by their contributors.",
  `Also under these terms: ${inTree.sort().join(", ")}.`,
  "",
  ...rustTexts.flatMap((f) => [`--- ${f.split("/").pop()} ---`, readFileSync(f, "utf8").trimEnd()]),
  "",
  `The standard library's own license files and the crates it links, from the sources of Rust ${rustVersion}`,
  "(its library Cargo.lock, resolved for std with every feature, so this may list more than a binary holds):",
  "",
  ...stdSections,
  "",
].join("\n");
if (out) writeFileSync(out, text);
console.log(
  `ok  ${packages.length} crates, the Rust standard library and ${stdSections.length} of its sections, all with license files${out ? `: ${out}` : ""}`,
);
