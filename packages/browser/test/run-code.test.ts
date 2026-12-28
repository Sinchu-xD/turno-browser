import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_SESSION_VARIABLES } from "turno-core/cli";
import {
  type RunCodeScope,
  type RunCodeRecord,
  RUN_CODE_WARNING,
  readRunCode,
  runCodeDecision,
  runCodeWarning,
  writeRunCode,
} from "../src/run-code.js";

const terminal = vi.hoisted(() => ({
  env: {} as NodeJS.ProcessEnv,
  stdin: { isTTY: true },
  stderr: { isTTY: true, write: vi.fn() },
  question: vi.fn(),
  close: vi.fn(),
}));
vi.mock("node:process", async (importOriginal) => {
  const actual = await importOriginal<{ default: NodeJS.Process }>();
  return {
    ...actual,
    default: Object.create(actual.default, {
      argv: { value: ["node", "test", "--yes"] },
      stdin: { value: terminal.stdin },
      stderr: { value: terminal.stderr },
      env: { get: () => terminal.env },
    }),
  };
});
vi.mock("node:readline/promises", () => ({ createInterface: () => terminal }));

const site = { origins: ["https://mail.example.com"], totp: false };
const scope: RunCodeScope = { identity: "work", sites: { mail: site }, others: {}, policy: false };
const empty = { ...scope, sites: {} };
const at = new Date(0).toISOString();
const record: RunCodeRecord = {
  allow: at,
  warning: RUN_CODE_WARNING,
  named: { sites: { mail: ["password"] }, others: { identities: 0, sites: 0 }, policy: false },
};
const decide = (s: RunCodeScope, raw: unknown = undefined) => runCodeDecision(s, raw);

beforeEach(() => {
  terminal.env = {};
  terminal.stdin.isTTY = terminal.stderr.isTTY = true;
  terminal.question.mockResolvedValue("y");
});
afterEach(() => vi.clearAllMocks());

describe("run code decisions", () => {
  it("distinguishes an empty inventory from unavailable data", () => {
    expect(decide(empty)).toEqual({ verdict: "allow", source: "default" });
    expect(decide(scope)).toEqual({ verdict: "deny", source: "default", why: "vault" });
    expect(decide(scope, record)).toEqual({ verdict: "allow", source: "person", at });
    expect(decide({ ...empty, others: { home: 1 } }).verdict).toBe("deny");
    expect(decide({ ...scope, sites: null }, record).verdict).toBe("deny");
    expect(decide({ ...scope, others: { home: null } }, record).verdict).toBe("deny");
    expect(decide({ ...scope, sites: { mail: { ...site, passkeys: 1 } } }, record).verdict).toBe("deny");
  });
  it("respects explicit refusal and policy precedence", () => {
    for (const s of [scope, empty]) {
      expect(decide(s, false)).toEqual({ verdict: "deny", source: "person", why: "off" });
      for (const r of [record, false, undefined])
        expect(decide({ ...s, policy: true }, r)).toEqual({ verdict: "deny", source: "policy", why: "policy" });
    }
  });
  it("names each new item even when totals stay equal", () => {
    for (const [sites, change] of [
      [{ shop: site }, "shop"],
      [{ mail: { ...site, totp: true } }, "totp"],
      [{ mail: { ...site, fields: ["pin"] } }, "field:pin"],
      [{ mail: { ...site, passkeys: 1, passkeyState: { abc: {} } } }, "passkey:ba7816bf"],
    ] as const) {
      expect(decide({ ...scope, sites }, record)).toMatchObject({ verdict: "deny", why: "stale", change });
    }
    expect(runCodeDecision(scope, record, RUN_CODE_WARNING + 1)).toMatchObject({
      verdict: "deny",
      why: "stale",
      change: "warning",
    });
  });
  it("ignores reductions, address changes, choices and password rotation", () => {
    const edited = {
      ...site,
      origins: ["https://new.example.com"],
      fields: ["branch"],
      choices: ["branch"],
      updated: new Date().toISOString(),
      passkeyState: { abc: { revoked: true } },
    };
    const prior = {
      ...record,
      named: { ...record.named, sites: { mail: ["password", "passkey:ba7816bf"], shop: ["password"] } },
    };
    expect(decide({ ...scope, sites: { mail: edited } }, prior).verdict).toBe("allow");
    expect(decide(empty, record).verdict).toBe("allow");
  });
});

it("accepts only complete records and never treats malformed input as permission", () => {
  expect(readRunCode(undefined)).toBeUndefined();
  expect(readRunCode(false)).toBe(false);
  expect(readRunCode(record)).toEqual(record);
  const named = record.named;
  for (const raw of [
    true,
    null,
    {},
    [],
    1,
    "allow",
    { ...record, extra: true },
    { ...record, allow: "invalid" },
    { ...record, warning: 0 },
    { ...record, warning: 1.5 },
    { ...record, warning: RUN_CODE_WARNING + 1 },
    ...[
      null,
      {},
      { ...named, policy: true },
      { ...named, other: true },
      { ...named, others: { identities: -1, sites: 0 } },
      ...[
        null,
        {},
        [],
        { mail: "password" },
        { mail: ["field:password"] },
        { mail: new Array(1) },
        { mail: ["password", "password"] },
        { mail: ["password", "unexpected"] },
        { mail: ["passkey:abc"] },
        { mail: ["field:"] },
        { "bad key": ["password"] },
      ].map((sites) => ({ ...named, sites })),
    ].map((named) => ({ ...record, named })),
  ]) {
    expect(readRunCode(raw)).toBe(false);
    expect(decide(scope, raw).verdict).toBe("deny");
    expect(decide(empty, raw).verdict).toBe("deny");
  }
});

it("requires both terminals and a fresh explicit reply", async () => {
  for (const stream of [terminal.stdin, terminal.stderr]) {
    stream.isTTY = false;
    await expect(writeRunCode(scope, "command")).rejects.toThrow(/terminal/);
    stream.isTTY = true;
  }
  for (const key of AGENT_SESSION_VARIABLES) {
    terminal.env = { [key]: "1", TURNO_NO_INPUT: "0" };
    await expect(writeRunCode(scope, "command")).rejects.toThrow(/agent/);
  }
  terminal.env = {};
  for (const s of [empty, { ...scope, policy: true }, { ...scope, sites: null }])
    await expect(writeRunCode(s, "command")).rejects.toThrow();
  expect(terminal.question).not.toHaveBeenCalled();
  for (const answer of ["", "n", "yes", "--yes"]) {
    terminal.question.mockResolvedValueOnce(answer);
    expect(await writeRunCode(scope, "command")).toBeUndefined();
  }
  expect(terminal.close).toHaveBeenCalledTimes(4);
});

it("pins the inventory seen before a terminal reply", async () => {
  const sites: Record<string, typeof site> = { mail: site };
  terminal.question.mockImplementationOnce(async () => {
    sites.shop = site;
    return "y";
  });
  const granted = await writeRunCode({ ...scope, sites }, "keychain");
  expect(granted?.named.sites).toEqual({ mail: ["password"] });
  expect(decide({ ...scope, sites }, granted)).toMatchObject({ verdict: "deny", why: "stale", site: "shop" });
});

it("handles a grant with only other saved logins", async () => {
  const s = { ...empty, others: { home: 2 } };
  const granted = await writeRunCode(s, "command");
  expect(granted?.named.sites).toEqual({});
  expect(decide(s, granted).source).toBe("person");
  expect(decide({ ...s, sites: { shop: site } }, granted).verdict).toBe("deny");
});

it("builds the record from the displayed inventory and saves no values", async () => {
  const id = "YWJj";
  const hash = createHash("sha256").update(id).digest("hex").slice(0, 8);
  const mail = {
    ...site,
    totp: true,
    fields: ["pin", "region"],
    choices: ["region"],
    passkeys: 1,
    passkeyState: { [id]: {}, old: { revoked: true } },
    privateKey: "fixtureMaterial",
    value: "fixtureValue",
  };
  const s = { ...scope, sites: { mail }, others: { personal: 2 } };
  const result = await writeRunCode(s, "libsecret");
  expect(terminal.stderr.write).toHaveBeenCalledBefore(terminal.question);
  expect(terminal.close).toHaveBeenCalledOnce();
  expect(result?.named).toEqual({
    sites: { mail: ["password", "totp", "field:pin", `passkey:${hash}`] },
    others: { identities: 1, sites: 2 },
    policy: false,
  });
  expect(result?.warning).toBe(RUN_CODE_WARNING);
  expect(readRunCode(result)).toEqual(result);
  expect(decide(s, result).verdict).toBe("allow");
  expect(decide({ ...s, sites: { mail: { ...mail, passkeyState: { abc: {} } } } }, result).verdict).toBe("deny");
  expect(JSON.stringify([result, terminal.stderr.write.mock.calls, terminal.question.mock.calls])).not.toMatch(
    /fixtureMaterial|fixtureValue|YWJj|region/,
  );
});

it("lists the affected stores and explains lasting consequences", () => {
  for (const [store, label] of [
    ["keychain", "Keychain"],
    ["libsecret", "unlocked keyring"],
    ["dpapi", "encrypted files"],
    ["command", "secret helper"],
  ] as const) {
    const text = runCodeWarning(scope, store);
    for (const part of [
      label,
      "MCP",
      "other identities",
      "cannot undo",
      "cookies",
      "browser_login",
      "--run-code ask",
      "mail.example.com",
    ])
      expect(text).toContain(part);
    expect(text.includes("unlocked keyring")).toBe(store === "libsecret");
    expect(text).not.toMatch(/[\u2013\u2014]|\d{4}-\d\d-/);
  }
});
it("limits lists and distinguishes passkeys from passwords", () => {
  const mail = {
    ...site,
    origins: [...site.origins, "https://other.example.com"],
    password: false,
    passkeys: 1,
    passkeyState: { abc: {} },
  };
  const text = runCodeWarning({ ...scope, sites: { mail, shop: site, bank: site }, others: { home: 2 } }, "command");
  expect(text.split("\n").find((line) => line.includes("mail ("))).toMatch(/1 more.*1 passkey/);
  expect(text.split("\n").find((line) => line.includes("mail ("))).not.toContain("password");
  expect(text).toContain("home");
  const sites = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`s${i}`, site]));
  const many = runCodeWarning({ ...scope, sites, others: { a: 1, b: 1, c: 1, d: 1, e: 1, f: 1, g: null } }, "command");
  expect(many.match(/mail\.example\.com/g)).toHaveLength(20);
  expect(many).toContain("turno-browser vault list work");
  expect(many).toContain("a, b, c, d, e and 1 more");
  expect(many).toContain("unreadable");
});
