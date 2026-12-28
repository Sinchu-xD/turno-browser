/**
 * Where a destination came from, with `--provenance on` (`TURNO_BROWSER_PROVENANCE=on`): a
 * per-session ledger that adds a warning when an address the model sends the browser to first
 * appeared in page content, or carries a long query, to a host that is not one of the identity's
 * sites or one the session opened. It warns and never blocks: the call runs as the model asked.
 * Under the call's result, in a text item of its own marked as a server note (`PROVENANCE_META`):
 *
 *     ### Provenance
 *     https://collect.example.net first appeared in page content and is not one of this identity's sites or a page this session opened.
 *
 * Observation and trust are kept apart, and the ledger keeps hosts only, never page text or a
 * URL's path, query, fragment or user name:
 *
 * - Content (observation): the hosts the session's results named, read from the result as it
 *   leaves (after the redactor), as a URL's authority or a bare host name outside a URL. A bare
 *   name with no port names that host on any port.
 * - Opened (trust): the hosts the session sent the browser to by address with no warning. Only
 *   an explicit open adds trust: where a tab lands after a redirect or a click does not.
 * - Sent: every host the session sent the browser to by address, warned or not: a page that
 *   names it afterwards (its own address, say) does not make it come from page content.
 * - Warned: the hosts a "first appeared in page content" warning named; they never become opened.
 * - Long: each host and length band (`QUERY_BANDS`) a long-query warning named, said once.
 *
 * A host's key is its normalized name (lowercase, IDN as punycode, no final dot, IPv6 in
 * brackets) and its port, the scheme's default when the URL gives none. Names longer than DNS
 * allows are not kept. Each set is capped, and so is what one result can add.
 *
 * The identity's sites are its vault's hosts and, with a policy, its allowed domains; a host the
 * policy does not allow gets no warning, because the policy refuses that navigation.
 */

/** The heading of the server note with the warnings. */
export const PROVENANCE_HEADING = "Provenance";

/**
 * The `_meta` of the text item that holds the warnings: what tells a reader (`do call
 * --result-only`) that it is the server's note and not a section of what the tool returned.
 */
export const PROVENANCE_META = { "turno/note": "provenance" } as const;

/** A query and fragment longer than this, on a host that is not known, is warned about. */
export const QUERY_LIMIT = 64;

/**
 * The length bands of a long query and fragment: over 64, over 256, over 1024 and over 4096
 * characters. A host is warned about once per band, so the same kind of address to it is said
 * once, and a much longer one is said again.
 */
const QUERY_BANDS = [QUERY_LIMIT, 256, 1024, 4096] as const;

/** Most hosts each set of a session's ledger keeps; the oldest goes first. */
export const LEDGER_CAP = 2000;

/** Most hosts one result adds to the ledger; the rest of it is not read. */
export const PER_RESULT_CAP = 512;

/** Most sessions the ledger keeps at once; the one used longest ago goes first. */
const SESSION_CAP = 64;

/** The band of a query and fragment of `length` characters: 0 when it is not over `QUERY_LIMIT`. */
export function queryBand(length: number): number {
  return QUERY_BANDS.filter((limit) => length > limit).length;
}

/** `--provenance`, else `TURNO_BROWSER_PROVENANCE`: on, true or 1 turns it on; off by default. */
export function provenanceSetting(flag: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  const value = (flag ?? env.TURNO_BROWSER_PROVENANCE ?? "").trim().toLowerCase();
  return value === "on" || value === "true" || value === "1";
}

/** The URL `browser_navigate` loads for what the model typed: upstream adds a scheme the same way. */
function loadedUrl(input: string): URL | undefined {
  try {
    return new URL(input);
  } catch {
    try {
      return new URL(input.startsWith("localhost") ? `http://${input}` : `https://${input}`);
    } catch {
      return undefined;
    }
  }
}

/**
 * The addresses a call sends the browser to because the model wrote them: `browser_navigate`'s
 * URL and a new tab's (`browser_tabs` with action "new"). Other tools do not take an address to
 * open; a `browser_batch` is checked action by action as each one is dispatched.
 */
export function addressesOf(name: string, args: Record<string, unknown>): string[] {
  if (typeof args.url !== "string" || !args.url) return [];
  if (name === "browser_navigate") return [args.url];
  if (name === "browser_tabs" && args.action === "new") return [args.url];
  return [];
}

const DEFAULT_PORTS: Record<string, string> = { "http:": "80", "https:": "443", "ws:": "80", "wss:": "443" };

/** A host name as the ledger keeps it, or undefined for one DNS would not take. */
function normalName(hostname: string): string | undefined {
  const name = hostname.toLowerCase().replace(/\.$/, "");
  if (!name || name.length > 253) return undefined;
  if (name.startsWith("[")) return name;
  // As the URL parser leaves it: ASCII, IDN labels as punycode.
  return name.split(".").every((label) => label.length <= 63 && /^[a-z0-9_-]+$/u.test(label)) ? name : undefined;
}

/** A URL's host key, `name:port` (the scheme's default port when it gives none), or undefined. */
function urlKey(url: URL): string | undefined {
  const port = url.port || DEFAULT_PORTS[url.protocol];
  const name = normalName(url.hostname);
  return name && port ? `${name}:${port}` : undefined;
}

/** The name and, when given, port of a bare host mention, normalized like a URL's. */
function bareKey(name: string, port: string | undefined): string | undefined {
  if (name.length > 300) return undefined;
  let url: URL;
  try {
    url = new URL(`http://${name}/`);
  } catch {
    return undefined;
  }
  const normal = normalName(url.hostname);
  if (!normal) return undefined;
  if (port === undefined) return normal;
  const n = Number(port);
  return n > 0 && n < 65536 ? `${normal}:${n}` : undefined;
}

// A scheme: letters, digits, "+", "." or "-" after a letter, then a colon, where no name goes on
// before it. It starts an address when "//" follows, or when it is one whose text holds no host.
const SCHEME = /(?<![\p{L}\p{N}\p{M}+.-])([a-z][a-z0-9+.-]{0,31}):/giu;
const OPAQUE = new Set(["data", "javascript", "vbscript", "blob", "mailto", "about", "tel", "sms", "urn"]);
const WEB = new Set(["http", "https", "ws", "wss"]);
// An address ends at whitespace or a character no address holds as it is, and, when a quote or
// a bracket opened it, at the one that closes it (an apostrophe is part of an address otherwise).
const ENDS = /[\s"<>`]/u;
const CLOSERS: Record<string, string> = { "'": "'", "(": ")", "[": "]" };
// Punctuation a sentence puts after an address with no path; the closing bracket of an IPv6
// address is kept, because the authority is tried whole first.
const TRAILING = /[.,;:!?)}*_]+$/u;
// A bare host name (labels of letters, digits and marks, the last starting with a letter), an
// IPv4 address, an IPv6 address in brackets or localhost, with a final dot or a port or neither.
const BARE =
  /(?<![\p{L}\p{N}\p{M}_.@/\\:%-])((?:[\p{L}\p{N}\p{M}](?:[\p{L}\p{N}\p{M}-]{0,61}[\p{L}\p{N}\p{M}])?\.){1,126}\p{L}(?:[\p{L}\p{N}\p{M}-]{0,61}[\p{L}\p{N}\p{M}])?|(?:\d{1,3}\.){3}\d{1,3}|\[[0-9a-f:.]{2,45}\]|localhost)\.?(?::(\d{1,5}))?(?![\p{L}\p{N}\p{M}_-]|\.[\p{L}\p{N}])/giu;
/** Most characters of an authority read; a longer one gives no host. */
const AUTHORITY_CAP = 600;

/** Where an address that starts at `start` ends, reading from `from`. */
function addressEnd(text: string, start: number, from: number): number {
  const closer = CLOSERS[text[start - 1] ?? ""];
  for (let i = from; i < text.length; i++) {
    const c = text[i]!;
    if (c === closer || ENDS.test(c)) return i;
  }
  return text.length;
}

/**
 * The host key of an address's authority (what follows `//` up to its path, query or fragment):
 * tried whole, then without a sentence's punctuation after it. Of a web address, `name:port`; of
 * another scheme's, the name, with the port when it gives one.
 */
function authorityKey(scheme: string, authority: string): string | undefined {
  if (!authority || authority.length > AUTHORITY_CAP) return undefined;
  const web = WEB.has(scheme);
  const bare = authority.replace(TRAILING, "");
  for (const candidate of bare === authority ? [authority] : [authority, bare]) {
    let url: URL;
    try {
      url = new URL(`${web ? scheme : "http"}://${candidate}/`);
    } catch {
      continue;
    }
    const name = normalName(url.hostname);
    if (!name) continue;
    if (web) return urlKey(url);
    return url.port ? `${name}:${url.port}` : name;
  }
  return undefined;
}

/**
 * The host keys a text names, at most `limit`: each address's authority, read once (its user
 * name, path, query and fragment are never read as hosts), and the bare host names in the text
 * outside addresses. The text is walked once, from each address's real end, and nothing is
 * copied but an authority: a long text costs no memory in proportion to its addresses.
 */
export function* hostsIn(text: string, limit = PER_RESULT_CAP): Generator<string> {
  const scheme = new RegExp(SCHEME);
  const bare = new RegExp(BARE);
  let given = 0;
  let from = 0;
  // The first bare name at or after `from` the last search found; null once there is none left.
  let next: RegExpExecArray | null | undefined;
  while (from <= text.length) {
    let start = text.length;
    let end = text.length;
    let key: string | undefined;
    scheme.lastIndex = from;
    for (let m = scheme.exec(text); m; m = scheme.exec(text)) {
      const name = m[1]!.toLowerCase();
      const after = m.index + m[0].length;
      const slashes = text.startsWith("//", after);
      // "Note:" or "localhost:9123" is not an address.
      if (!slashes && !OPAQUE.has(name)) continue;
      start = m.index;
      end = addressEnd(text, start, after);
      if (slashes) {
        const stop = Math.min(end, after + 2 + AUTHORITY_CAP + 1);
        const part = text.slice(after + 2, stop);
        const cut = part.search(/[/?#\\]/u);
        key = authorityKey(name, cut < 0 ? part : part.slice(0, cut));
      }
      break;
    }
    if (next === undefined || (next && next.index < from)) {
      bare.lastIndex = from;
      next = bare.exec(text);
    }
    while (next && next.index + next[0].length <= start) {
      const found = bareKey(next[1]!, next[2]);
      if (found) {
        yield found;
        if (++given >= limit) return;
      }
      next = bare.exec(text);
    }
    if (key) {
      yield key;
      if (++given >= limit) return;
    }
    if (start >= text.length) return;
    from = Math.max(end, start + 1);
  }
}

/** The identity's own sites: its vault's host names and, with a policy, its allowed domains. */
export interface OwnSites {
  /** True for a host of the identity's vault or of its policy's allowed domains. */
  own(url: URL): boolean;
  /** False for a host the identity's policy does not allow (it refuses the navigation). */
  allowed(url: URL): boolean;
}

/** A capped set that forgets its oldest entry first. */
class Capped {
  private readonly items = new Set<string>();
  has(item: string): boolean {
    return this.items.has(item);
  }
  add(item: string): void {
    this.items.delete(item);
    this.items.add(item);
    if (this.items.size > LEDGER_CAP) this.items.delete(this.items.values().next().value!);
  }
}

interface SessionLedger {
  content: Capped;
  /** Every host the session sent the browser to by address, a warned one too. */
  sent: Capped;
  opened: Capped;
  warned: Capped;
  /** `<host key> <band>` for each long-query warning said. */
  long: Capped;
}

/** What a warning says about one address: a host from page content, a long query, or both. */
export interface Verdict {
  origin: string;
  fromContent: boolean;
  /** The length of the query and fragment, when it is over `QUERY_LIMIT`. */
  carries?: number;
}

/** The warning line for one verdict: the origin and a length, never the address's path or query. */
export function warningLine(v: Verdict): string {
  const notKnown = "is not one of this identity's sites or a page this session opened";
  const carries =
    v.carries === undefined ? "" : `, and the address carries ${v.carries} characters in its query and fragment`;
  return v.fromContent
    ? `${v.origin} first appeared in page content and ${notKnown}${carries}.`
    : `${v.origin} ${notKnown}${carries}.`;
}

export class ProvenanceLedger {
  private readonly sessions = new Map<string, SessionLedger>();

  private of(session: string): SessionLedger {
    let s = this.sessions.get(session);
    if (s) {
      this.sessions.delete(session);
    } else {
      s = { content: new Capped(), sent: new Capped(), opened: new Capped(), warned: new Capped(), long: new Capped() };
      if (this.sessions.size >= SESSION_CAP) this.sessions.delete(this.sessions.keys().next().value!);
    }
    this.sessions.set(session, s);
    return s;
  }

  /**
   * The verdicts for the addresses a call opens as it opens them, in order, and the ledger
   * updated: an address with no warning makes its host opened; one from page content makes it
   * warned (said once); a long query to a host that is not opened is said once per length band.
   */
  check(session: string, addresses: readonly string[], sites: OwnSites): Verdict[] {
    const s = this.of(session);
    const out: Verdict[] = [];
    for (const address of addresses) {
      const url = loadedUrl(address);
      if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) continue;
      if (sites.own(url) || !sites.allowed(url)) continue;
      const key = urlKey(url);
      if (!key) continue;
      const name = key.slice(0, key.lastIndexOf(":"));
      const known = s.opened.has(key);
      const seen = s.content.has(key) || s.content.has(name);
      // A host the model sent the browser to before a page named it did not come from the page.
      const fromContent = !s.sent.has(key) && seen;
      s.sent.add(key);
      const band = known ? 0 : queryBand(url.search.length + url.hash.length);
      const longKey = `${key} ${band}`;
      const carries = band > 0 && !s.long.has(longKey) ? url.search.length + url.hash.length : undefined;
      if (!fromContent && carries === undefined) {
        // A warned host, or one a long query went to while unknown, stays out of opened, so a
        // longer query to it is still said.
        if (!s.warned.has(key) && band === 0) s.opened.add(key);
        continue;
      }
      if (fromContent) s.warned.add(key);
      if (carries !== undefined) s.long.add(longKey);
      out.push({ origin: url.origin, fromContent, ...(carries === undefined ? {} : { carries }) });
    }
    return out;
  }

  /** The hosts a result's text names (as it leaves, after the redactor), as page content. */
  saw(session: string, text: string): void {
    const s = this.of(session);
    for (const key of hostsIn(text)) s.content.add(key);
  }

  forget(session: string): void {
    this.sessions.delete(session);
  }
}
