import { createHash } from "node:crypto";
import process from "node:process";
import { createInterface } from "node:readline/promises";
import { AGENT_SESSION_VARIABLES, noInputReason } from "turno-core/cli";
import type { SecretStore } from "turno-core/secrets";
import { isValidIdentityId } from "./ids.js";
import { VAULT_NAMES } from "./vault.js";

export const RUN_CODE_WARNING = 1;

interface Site {
  origins: readonly string[];
  password?: boolean;
  totp: boolean;
  fields?: readonly string[];
  choices?: readonly string[];
  passkeys?: number;
  passkeyState?: Readonly<Record<string, { revoked?: boolean }>>;
}

/** Index metadata only. A null index could not be read. */
export interface RunCodeScope {
  identity: string;
  policy: boolean;
  sites: Readonly<Record<string, Site>> | null;
  others: Readonly<Record<string, number | null>>;
}

export interface RunCodeRecord {
  allow: string;
  warning: number;
  named: {
    sites: Record<string, string[]>;
    others: { identities: number; sites: number };
    policy: false;
  };
}

type Verdict =
  | { verdict: "allow"; source: "default" }
  | { verdict: "allow"; source: "person"; at: string }
  | { verdict: "deny"; source: "policy"; why: "policy" }
  | { verdict: "deny"; source: "person"; why: "off" }
  | { verdict: "deny"; source: "default"; why: "vault" | "unreadable" }
  | { verdict: "deny"; source: "person"; why: "stale"; change: string; site?: string };

function object(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  );
}

function exact(value: unknown, ...keys: string[]): value is Record<string, unknown> {
  return object(value) && Object.keys(value).length === keys.length && keys.every((k) => Object.hasOwn(value, k));
}

function count(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
}

function field(name: string) {
  return VAULT_NAMES.field.test(name) && !VAULT_NAMES.builtIn.has(name);
}

function validItems(items: unknown): items is string[] {
  if (!Array.isArray(items) || new Set(items).size !== items.length) return false;
  return Array.from(items).every(
    (item) =>
      typeof item === "string" &&
      (item === "password" ||
        item === "totp" ||
        (item.startsWith("field:") && field(item.slice(6))) ||
        /^passkey:[0-9a-f]{8}$/.test(item)),
  );
}

/** Preserve absence. Treat an invalid setting like an explicit refusal. */
export function readRunCode(value: unknown): RunCodeRecord | false | undefined {
  if (value === undefined) return undefined;
  if (!exact(value, "allow", "warning", "named")) return false;
  const { allow, warning, named } = value;
  if (
    typeof allow !== "string" ||
    !Number.isFinite(Date.parse(allow)) ||
    new Date(allow).toISOString() !== allow ||
    !count(warning) ||
    warning < 1 ||
    warning > RUN_CODE_WARNING ||
    !exact(named, "sites", "others", "policy")
  )
    return false;
  const { sites, others, policy } = named;
  if (
    policy !== false ||
    !object(sites) ||
    !exact(others, "identities", "sites") ||
    !count(others.identities) ||
    !count(others.sites) ||
    others.identities > others.sites ||
    (others.identities === 0 && others.sites !== 0) ||
    (!Object.keys(sites).length && !others.sites)
  )
    return false;
  const checked: Record<string, string[]> = {};
  for (const [key, items] of Object.entries(sites)) {
    if (!VAULT_NAMES.site.test(key) || !validItems(items)) return false;
    checked[key] = [...items];
  }
  return {
    allow,
    warning,
    named: { sites: checked, others: { identities: others.identities, sites: others.sites }, policy },
  };
}

function inventory(scope: RunCodeScope) {
  if (!isValidIdentityId(scope.identity) || !object(scope.sites) || !object(scope.others))
    throw new Error("Invalid vault inventory");
  const sites: Record<string, string[]> = {};
  for (const [key, site] of Object.entries(scope.sites)) {
    if (
      !Array.isArray(site.origins) ||
      !site.origins.length ||
      typeof site.totp !== "boolean" ||
      (site.password !== undefined && typeof site.password !== "boolean") ||
      (site.passkeyState !== undefined && !object(site.passkeyState))
    )
      throw new Error("Incomplete vault entry");
    const items: string[] = [];
    if (site.password !== false) items.push("password");
    if (site.totp) items.push("totp");
    for (const name of site.fields ?? []) if (!site.choices?.includes(name)) items.push(`field:${name}`);
    const active = Object.entries(site.passkeyState ?? {}).filter(([, state]) => !state.revoked);
    if ((site.passkeys ?? 0) !== active.length) throw new Error("Incomplete passkey index");
    for (const [id] of active) items.push(`passkey:${createHash("sha256").update(id).digest("hex").slice(0, 8)}`);
    if (!VAULT_NAMES.site.test(key) || !validItems(items)) throw new Error("Invalid vault entry");
    sites[key] = items;
  }
  const names: string[] = [];
  let total = 0;
  let unreadable = false;
  for (const [name, size] of Object.entries(scope.others)) {
    if (!isValidIdentityId(name) || name === scope.identity) throw new Error("Invalid identity list");
    if (size === null) unreadable = true;
    else if (!count(size)) throw new Error("Invalid site count");
    else if (size > 0) {
      names.push(name);
      total += size;
      if (!count(total)) throw new Error("Invalid site count");
    }
  }
  const named: RunCodeRecord["named"] = { sites, others: { identities: names.length, sites: total }, policy: false };
  return { named, names, unreadable, empty: !Object.keys(sites).length && !total };
}

export function runCodeDecision(scope: RunCodeScope, value: unknown, version = RUN_CODE_WARNING): Verdict {
  if (scope.policy !== false) return { verdict: "deny", source: "policy", why: "policy" };
  const record = readRunCode(value);
  if (record === false) return { verdict: "deny", source: "person", why: "off" };
  let current: ReturnType<typeof inventory>;
  try {
    current = inventory(scope);
  } catch {
    return { verdict: "deny", source: "default", why: "unreadable" };
  }
  if (current.unreadable) return { verdict: "deny", source: "default", why: "unreadable" };
  if (current.empty) return { verdict: "allow", source: "default" };
  if (!record) return { verdict: "deny", source: "default", why: "vault" };
  const stale = { verdict: "deny", source: "person", why: "stale" } as const;
  if (record.warning !== version) return { ...stale, change: "warning" };
  for (const [site, items] of Object.entries(current.named.sites)) {
    if (!Object.hasOwn(record.named.sites, site)) return { ...stale, site, change: site };
    const change = items.find((item) => !record.named.sites[site]!.includes(item));
    if (change) return { ...stale, site, change };
  }
  return { verdict: "allow", source: "person", at: record.allow };
}

const stores: Record<SecretStore["kind"], string> = {
  keychain: "the Keychain",
  libsecret: "the Secret Service and everything in your unlocked keyring",
  dpapi: "your encrypted files",
  command: "your configured secret helper",
};

function warning(scope: RunCodeScope, store: SecretStore["kind"], current: ReturnType<typeof inventory>) {
  const { named, names, unreadable } = current;
  const id = scope.identity;
  if (!Object.hasOwn(stores, store)) throw new Error("Unknown secret store");
  const lines = [
    `Allow browser_run_code_unsafe for "${id}"?`,
    "An agent can run code in the server with your account's access to this computer.",
    "It can read the whole secret store, including this vault, the vaults of other identities and your MCP server keys.",
    `This includes secrets available through ${stores[store]}.`,
  ];
  const entries = Object.entries(named.sites);
  for (const [key, items] of entries.slice(0, 20)) {
    const origins = scope.sites![key]!.origins;
    const host = new URL(origins[0]!).host;
    const more = origins.length - 1;
    const labels = items
      .filter((x) => !x.startsWith("passkey:"))
      .map((x) => (x === "totp" ? "one time codes" : x.replace(/^field:/, "")));
    const keys = items.length - labels.length;
    if (keys) labels.push(`${keys} passkey${keys === 1 ? "" : "s"}`);
    lines.push(
      `${key} (${host}${more ? `, ${more} more address${more === 1 ? "" : "es"}` : ""}): ${labels.join(", ") || "no active items"}`,
    );
  }
  if (entries.length > 20) lines.push(`${entries.length - 20} more sites. Run turno-browser vault list ${id}`);
  if (names.length)
    lines.push(
      `Other saved logins: ${named.others.sites} across ${names.slice(0, 5).join(", ")}${names.length > 5 ? ` and ${names.length - 5} more` : ""}`,
    );
  if (unreadable) lines.push("Some other vault indexes are unreadable.");
  lines.push(
    "Code can use your active sessions, copy cookies and saved data, and edit files and identity settings.",
    "A page can persuade the agent to send data elsewhere outside the browser. Output masking cannot prevent that.",
    "You cannot undo what the code has read. If you withdraw access, replace passwords, reset code generators and revoke passkeys at each site.",
    "After code runs, start a new agent session for browser_login or steps that need you.",
    "Review again after adding a login, passkey, code generator or secret field, or changing policy.",
    `To withdraw permission, run turno-browser set ${id} --run-code ask`,
  );
  return lines.join("\n");
}

export function runCodeWarning(scope: RunCodeScope, store: SecretStore["kind"]): string {
  return warning(scope, store, inventory(scope));
}

/** Return the value for a later settings write. Only the direct terminal reply counts. */
export async function writeRunCode(
  scope: RunCodeScope,
  store: SecretStore["kind"],
): Promise<RunCodeRecord | undefined> {
  const { env, stdin, stderr } = process;
  if (
    AGENT_SESSION_VARIABLES.some((name) => {
      const value = env[name];
      return !!value && value !== "0" && value.toLowerCase() !== "false";
    })
  )
    throw new Error("An agent session cannot give permission");
  if (!stdin.isTTY || !stderr.isTTY || noInputReason(env)) throw new Error("Use your own interactive terminal");
  if (scope.policy !== false) throw new Error("A policy prevents this permission");
  const current = inventory(scope);
  if (current.unreadable || current.empty) throw new Error("A readable inventory with saved logins is required");
  stderr.write(`${warning(scope, store, current)}\n`);
  const prompt = createInterface({ input: stdin, output: stderr });
  try {
    const answer = await prompt.question("Allow? [y/N] ");
    if (answer.trim().toLowerCase() !== "y") return undefined;
    return { allow: new Date().toISOString(), warning: RUN_CODE_WARNING, named: current.named };
  } finally {
    prompt.close();
  }
}
