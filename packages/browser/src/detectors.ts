import { BLOCK_VENDORS, CHALLENGE_PHRASES, CODE_CHANNELS, type ChallengeKind } from "./challenge-markers.js";

/**
 * Pure parsers for the bench targets. They take page HTML (as returned by `page.content()`)
 * and never touch the network, so tests run them on saved snippets.
 */

type TestStatus = "pass" | "fail" | "warn" | "untriggered";

interface DetectorTest {
  name: string;
  status: TestStatus;
  note: string;
}

export interface RebrowserResult {
  tests: DetectorTest[];
  passed: number;
  failed: number;
  warned: number;
  untriggered: number;
}

export interface SannysoftResult {
  rows: { name: string; status: "pass" | "fail" }[];
  passed: number;
  failed: number;
  failedNames: string[];
}

export interface ChallengeResult {
  title: string;
  markers: string[];
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
    if (code[0] === "#") {
      const n = code[1] === "x" || code[1] === "X" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      // A reference past the last code point stays as written: String.fromCodePoint would throw.
      return n <= 0x10ffff ? String.fromCodePoint(n) : whole;
    }
    // Only the table's own names: "&constructor;" is not an entity, whatever an object inherits.
    const name = code.toLowerCase();
    return Object.hasOwn(ENTITIES, name) ? ENTITIES[name]! : whole;
  });
}

/**
 * `html` through the end of the last match of `closer` (a global pattern). A pattern that must end
 * on that closer cannot match past it, and none of its attempts rescans the rest of a page that
 * never closes them: a page of many unclosed tags took time in the square of its length.
 */
function throughLast(html: string, closer: RegExp): string {
  let end = 0;
  for (const m of html.matchAll(closer)) end = m.index + m[0].length;
  return html.slice(0, end);
}

/** `html` through its last `>`, where any tag a pattern closes with `>` ends. */
function throughLastTag(html: string): string {
  return html.slice(0, html.lastIndexOf(">") + 1);
}

/**
 * The matches of `pattern` (sticky, opening with `<name\b` and reading the opening to its `>`), as
 * `matchAll` finds them, but tried only at the first opening of each run of openings that share one
 * `>`: from every later one the pattern reads the same `>` and the same rest, so it matches only where
 * the first did, and a match from the first holds the others. Trying each one read the run again.
 */
function* runMatches(html: string, name: string, pattern: RegExp): Generator<RegExpExecArray> {
  const open = new RegExp(`<${name}\\b`, "gi");
  let gt = -1;
  for (let m = open.exec(html); m; m = open.exec(html)) {
    if (m.index < gt) continue;
    gt = html.indexOf(">", m.index);
    if (gt < 0) gt = html.length;
    pattern.lastIndex = m.index;
    const found = pattern.exec(html);
    if (!found) continue;
    yield found;
    open.lastIndex = found.index + found[0].length;
  }
}

/** `pattern` replaced in `html` where it can match (before the last `closer`), the rest kept. */
function replaceClosed(html: string, closer: RegExp | undefined, pattern: RegExp, by: string): string {
  const head = closer ? throughLast(html, closer) : throughLastTag(html);
  return head.replace(pattern, by) + html.slice(head.length);
}

/** Drops comments, scripts, styles and templates: markup that is never shown as text. */
function stripInvisible(html: string): string {
  const text = replaceClosed(html, /-->/g, /<!--[\s\S]*?-->/g, " ");
  // Each element up to its first end tag, as `/<(script|...)\b[\s\S]*?<\/\1\s*>/gi` would; a tag
  // with no end tag after one opening is not looked for again.
  const open = /<(script|style|template|noscript)\b/gi;
  const closers = new Map<string, RegExp>();
  const unclosed = new Set<string>();
  let out = "";
  let from = 0;
  for (let m = open.exec(text); m; m = open.exec(text)) {
    const tag = m[1]!.toLowerCase();
    if (unclosed.has(tag)) continue;
    const close = closers.get(tag) ?? new RegExp(`<\\/${tag}\\s*>`, "gi");
    closers.set(tag, close);
    close.lastIndex = m.index + m[0].length;
    const end = close.exec(text);
    if (!end) {
      unclosed.add(tag);
      continue;
    }
    out += `${text.slice(from, m.index)} `;
    from = end.index + end[0].length;
    open.lastIndex = from;
  }
  return out + text.slice(from);
}

/** Visible-ish text of an HTML fragment, whitespace collapsed. */
export function textOf(html: string): string {
  return decodeEntities(replaceClosed(stripInvisible(html), undefined, /<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function rowsOf(html: string): string[] {
  return [...runMatches(throughLast(html, /<\/tr\s*>/gi), "tr", /<tr\b[^>]*>([\s\S]*?)<\/tr\s*>/iy)].map((m) => m[1]!);
}

function cellsOf(rowHtml: string): { attrs: string; inner: string }[] {
  return [...runMatches(throughLast(rowHtml, /<\/td\s*>/gi), "td", /<td\b([^>]*)>([\s\S]*?)<\/td\s*>/iy)].map((m) => ({
    attrs: m[1]!,
    inner: m[2]!,
  }));
}

const STATUS_BY_MARK: [string, TestStatus][] = [
  ["\u{1F7E2}", "pass"], // green circle
  ["\u{1F534}", "fail"], // red circle
  ["\u{1F7E1}", "warn"], // yellow circle
  ["⚪", "untriggered"], // white circle
];

/** Parses the result table of https://bot-detector.rebrowser.net/. */
export function parseRebrowser(html: string): RebrowserResult {
  // Only a run's first opening is tried: a later one reads a part of its attributes.
  const [table0] = runMatches(html, "table", /<table\b[^>]*id=["']detections-table["']/iy);
  const start = table0?.index ?? -1;
  const tests: DetectorTest[] = [];
  if (start >= 0) {
    const end = html.indexOf("</table", start);
    const table = html.slice(start, end < 0 ? undefined : end);
    for (const row of rowsOf(table)) {
      const cells = cellsOf(row);
      if (cells.length < 1) continue;
      const label = textOf(cells[0]!.inner);
      const mark = STATUS_BY_MARK.find(([m]) => label.startsWith(m));
      if (!mark) continue;
      const name = label.slice(mark[0].length).replace(/^️/, "").trim();
      const notesHtml = replaceClosed(cells[2]?.inner ?? "", /<\/pre\s*>/gi, /<pre\b[\s\S]*?<\/pre\s*>/gi, " ");
      const note = textOf(notesHtml).replace(/^[\u{1F534}\u{1F7E1}\u{1F7E2}⚪]️?\s*/u, "");
      tests.push({ name, status: mark[1], note: note.length > 200 ? `${note.slice(0, 197)}...` : note });
    }
  }
  const count = (s: TestStatus) => tests.filter((t) => t.status === s).length;
  return {
    tests,
    passed: count("pass"),
    failed: count("fail"),
    warned: count("warn"),
    untriggered: count("untriggered"),
  };
}

/** Counts the passed and failed rows of https://bot.sannysoft.com/. */
export function parseSannysoft(html: string): SannysoftResult {
  const rows: SannysoftResult["rows"] = [];
  for (const row of rowsOf(stripInvisible(html))) {
    const cells = cellsOf(row);
    if (cells.length < 2) continue;
    let status: "pass" | "fail" | undefined;
    for (const cell of cells.slice(1)) {
      const cls = /\bclass=["']([^"']*)["']/i.exec(cell.attrs)?.[1] ?? "";
      const words = cls.split(/\s+/);
      if (words.includes("failed")) status = "fail";
      else if (words.includes("passed") && status === undefined) status = "pass";
    }
    if (status) rows.push({ name: textOf(cells[0]!.inner), status });
  }
  const failedNames = rows.filter((r) => r.status === "fail").map((r) => r.name);
  return { rows, passed: rows.length - failedNames.length, failed: failedNames.length, failedNames };
}

/** Every phrase of every kind and language (`challenge-markers.ts`), in plain form. */
export const CHALLENGE_MARKERS: string[] = [...new Set(CHALLENGE_PHRASES.flatMap((g) => g.phrases))];

/** Text in the form the phrases are written in: lower case, no accents, straight apostrophes. */
function plain(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, " ");
}

function titleOf(html: string): string {
  const [m] = runMatches(throughLast(html, /<\/title\s*>/gi), "title", /<title\b[^>]*>([\s\S]*?)<\/title\s*>/iy);
  return m ? textOf(m[1]!) : "";
}

function bodyText(html: string): string {
  return textOf(bodyOf(html) ?? html);
}

/** The inside of a page's body element, or undefined when it has none. */
function bodyOf(html: string): string | undefined {
  const [m] = runMatches(throughLast(html, /<\/body\s*>/gi), "body", /<body\b[^>]*>([\s\S]*)<\/body\s*>/iy);
  return m?.[1];
}

/** The phrases and vendor marks in `text` (plain form), phrases first. */
function markersIn(text: string): string[] {
  return [
    ...CHALLENGE_MARKERS.filter((m) => text.includes(m)),
    ...BLOCK_VENDORS.filter((v) => !v.markup && v.pattern.test(text)).map((v) => v.marker),
  ];
}

/** Looks for challenge phrases and vendor marks in the page's visible text and title (not in scripts). */
export function detectChallenge(html: string): ChallengeResult {
  const title = titleOf(html);
  const text = bodyText(html);
  // A page that mentions an outage is not one: only a short page's title says the site is unavailable.
  const own = plain(text).length <= SHORT_PAGE ? plain(title) : "";
  const markers = markersIn(plain(`${title} ${text}`)).filter(
    (m) => KIND_OF.get(m) !== "unavailable" || own.includes(m),
  );
  return { title, markers };
}

export type { ChallengeKind };

/** The kind of each phrase. */
const KIND_OF = new Map<string, ChallengeKind>(
  CHALLENGE_PHRASES.flatMap((g) => g.phrases.map((p) => [p, g.kind] as const)),
);

/**
 * A locked account outranks a block, which outranks a request to prove it is you, which outranks
 * a captcha. A site that cannot serve the page ranks below them all: any of them says more (a
 * rate limit is a block, whatever else the page says). A session that ended ranks last (a sign-in
 * page can show any of the others).
 */
export const RANK: Record<ChallengeKind, number> = {
  locked: 7,
  block: 6,
  code: 5,
  verify: 4,
  captcha: 3,
  unavailable: 2,
  "signed-out": 1,
};

/** The marker of a page whose only sign is the browser's one-time-code field. */
const CODE_FIELD_MARKER = "one-time code field";
/** The marker of a captcha known by its picture or field, not by a phrase. */
const CAPTCHA_IMAGE_MARKER = "captcha image";

/**
 * Challenge pages are short: past this much visible text a phrase in the body is an article. The
 * text is counted at the common window width that shows the most (`longAtSomeWidth`), not only at
 * the one the page is read at.
 */
const SHORT_PAGE = 1500;

/**
 * The attributes of each run of `<input` openings, read as a pattern reads an opening's (up to the
 * next `>` or the end) but in one pass: openings that share one run are read once. `first` is the
 * first opening's, which holds every later one's; the browser makes one element of it. A page of
 * many unclosed inputs took time in the square of its length when each opening was read on its own.
 */
function openingRuns(html: string, names = "input"): { first: string }[] {
  return [...html.matchAll(new RegExp(`<(?:${names})\\b([^>]*>?)`, "gi"))].map((m) => ({ first: m[1]! }));
}

/**
 * A tag's attributes by name, as a browser reads them: names in lowercase, the first of a name
 * wins, a value quoted or not, and an attribute with no value has the empty one. `attrs` is the
 * text after the tag's name. A word inside another attribute's value ("type=radio" in a title) is
 * part of that value, never an attribute of its own.
 */
function attributesOf(attrs: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const a of attrs.matchAll(/([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
    const name = a[1]!.toLowerCase();
    if (!out.has(name)) out.set(name, a[2] ?? a[3] ?? a[4] ?? "");
  }
  return out;
}

/** An input's type as the browser reads it, in lowercase: a missing or unknown one is a text field. */
function typeOf(attrs: string): string {
  return (attributesOf(attrs).get("type") ?? "text").toLowerCase();
}

/** Input types a person does not type into: a box to tick, a file, a slider, a color, a button. */
const NOT_TYPED = new Set([
  "hidden",
  "submit",
  "button",
  "image",
  "reset",
  "checkbox",
  "radio",
  "file",
  "range",
  "color",
]);

/**
 * A field a person types into: a text area, or any input that takes text (an unknown type, or one
 * with stray spaces, is a text field to the browser). A checkbox, radio, file, range or color input
 * is not one, nor is a select or a button: a cookie-consent frame has them on any page. Of a run of
 * `<input` openings that one `>` closes, the browser makes one input of the first.
 */
function inputField(html: string): boolean {
  return /<textarea\b/i.test(html) || openingRuns(html).some((r) => !NOT_TYPED.has(typeOf(r.first)));
}

/**
 * Whether an element is editable: its `contenteditable` attribute bare, empty, "true" or
 * "plaintext-only", never "false" or the word inside another attribute's value.
 */
function editable(html: string): boolean {
  if (!/contenteditable/i.test(html)) return false;
  for (const tag of html.matchAll(/<[a-z][\w-]*\b([^<>]*)/gi)) {
    const value = attributesOf(tag[1]!).get("contenteditable");
    if (value !== undefined && ["", "true", "plaintext-only"].includes(value.toLowerCase())) return true;
  }
  return false;
}

/** Whether visible HTML has a field a person types into (not a hidden one, a box to tick or a button). */
function hasField(shown: string): boolean {
  return inputField(shown) || editable(shown);
}

/**
 * A page's body as the text read sees it at any width: scripts without their code, no comments.
 * `droppedAt` then finds what a person does not read at one width.
 */
function readableMarkup(html: string): string {
  // A link's text names where it goes. A vendor's script is known by its src.
  const page = bodyOf(html) ?? html;
  const head = throughLast(page, /<\/script\s*>/gi);
  let code = "";
  let from = 0;
  for (const m of runMatches(head, "script", /<script\b([^>]*)>[\s\S]*?<\/script\s*>/iy)) {
    code += `${head.slice(from, m.index)}<script${m[1]}>`;
    from = m.index + m[0].length;
  }
  return stripInvisible(code + page.slice(from));
}

/** The links of `whole` (from `readableMarkup`) and its elements hidden at `width`, which the text read leaves out. */
function droppedAt(whole: string, width: number): Spans {
  // A page repeats its attribute texts, so each is read once, until CACHE_LIMIT of them are kept or
  // most are found only once. A long one is read each time: looking it up costs about as much.
  const hidden = new Map<string, boolean>();
  let found = 0;
  return elementsWhere(whole, (tag, attrs) => {
    if (tag === "a") return true;
    if (!/hidden|style|class/i.test(attrs)) return false;
    if (attrs.length > LONG_ATTRS || hidden.size >= CACHE_LIMIT || hidden.size > 2 * found + 256)
      return isHidden(attrs, width);
    let h = hidden.get(attrs);
    if (h === undefined) {
      h = isHidden(attrs, width);
      hidden.set(attrs, h);
    } else found++;
    return h;
  });
}

/** Elements as the start and end of each in turn. */
type Spans = Int32Array;

// Offsets an Int32Array holds in the heap, where V8 keeps typed arrays up to 64 bytes.
const OFFSETS_IN_HEAP = 16;

/**
 * Offsets into a page, kept in an Int32Array that doubles when full. A page can have many elements,
 * and a plain array that long leaves each copy it outgrows to the next full collection.
 */
class Offsets {
  values = new Int32Array(OFFSETS_IN_HEAP);
  length = 0;
  push(value: number): void {
    if (this.length === this.values.length) {
      const grown = new Int32Array(this.length * 2);
      grown.set(this.values);
      this.values = grown;
    }
    this.values[this.length++] = value;
  }
  view(): Int32Array {
    // A short array lives in the heap, and a view of it moves it out, which costs more than a copy.
    return this.values.length > OFFSETS_IN_HEAP
      ? this.values.subarray(0, this.length)
      : this.values.slice(0, this.length);
  }
}

/** `whole` with each of `elements` (in order, none inside another) replaced by a space. */
function without(whole: string, elements: Spans): string {
  let shown = "";
  let from = 0;
  for (let i = 0; i < elements.length; i += 2) {
    shown += `${whole.slice(from, elements[i])} `;
    from = elements[i + 1]!;
  }
  return shown + whole.slice(from);
}

/** The text of each of `elements` in `html`, joined by " . ". */
function textsOf(html: string, elements: Spans): string {
  const texts: string[] = [];
  for (let i = 0; i < elements.length; i += 2) texts.push(textOf(html.slice(elements[i], elements[i + 1])));
  return texts.join(" . ");
}

/** Elements with no end tag: dropping one drops the tag alone. */
const VOID_TAGS = new Set(["area", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "wbr"]);

// The pattern `endOf` reads each tag name's openings and end tags with, made once per name.
const END_TAGS = new Map<string, RegExp>();

/**
 * Where the element that opens just before `start` ends: after its matching end tag, or -1 when a
 * tag of its name is found past `stop` first. `closed` is `html` through its last `>`, read once by
 * the caller for all its elements.
 */
function endOf(html: string, closed: string, tag: string, start: number, stop = Number.POSITIVE_INFINITY): number {
  let re = END_TAGS.get(tag);
  if (!re) {
    re = new RegExp(`<(/?)${tag}\\b[^>]*>`, "gi");
    if (END_TAGS.size < 256) END_TAGS.set(tag, re);
  }
  re.lastIndex = start;
  let depth = 1;
  for (let m = re.exec(closed); m; m = re.exec(closed)) {
    if (m.index > stop) return -1;
    depth += m[1] ? -1 : 1;
    if (depth === 0) return m.index + m[0].length;
  }
  return html.length;
}

/** A new pattern for opening tags each call: a literal costs less to make than a copy of one. */
const openTag = (): RegExp => /<([a-z][\w-]*)\b([^>]*)>/gi;
const OPEN_TAG = openTag();

/** Each element `pick` chooses that starts from `from` to `stop`, whole (nested ones are inside their parent's). */
function elementsWhere(
  html: string,
  pick: (tag: string, attrs: string) => boolean,
  from = 0,
  stop = html.length,
): Spans {
  const out = new Offsets();
  // A tag name may hold `_` (`<my_el>`); it stays a word, so `endOf` can put it in a pattern as is.
  const open = openTag();
  open.lastIndex = from;
  const closed = throughLastTag(html.slice(0, stop));
  for (let m = open.exec(closed); m; m = open.exec(closed)) {
    const tag = m[1]!.toLowerCase();
    if (!pick(tag, m[2]!)) continue;
    const after = m.index + m[0].length;
    const to = VOID_TAGS.has(tag) || m[2]!.trim().endsWith("/") ? after : endOf(html, closed, tag, after);
    out.push(m.index);
    out.push(to);
    open.lastIndex = to;
  }
  return out.view();
}

/**
 * Class names that hide an element in nearly every stylesheet: a sign-in page ships its error
 * message with one and drops it only after a failed attempt. Exact names only ("hidden-xs" shows
 * on wide screens); text kept for a screen reader ("sr-only", "visually-hidden") is not here.
 */
const HIDING_CLASSES = new Set(["hide", "is-hidden", "u-hidden", "display-none", "js-hidden", "ng-hide"]);

/**
 * The width the detector reads a page at unless told the page's own: the window Chrome opens on a
 * desktop (`display.ts` caps it at 1200). A breakpoint wider than the width does not apply; one
 * at exactly the width does.
 */
export const DESKTOP_WIDTH = 1200;
// Maps, not objects: a variant named after a member every object inherits (`constructor:hidden`) is no breakpoint.
const TAILWIND = new Map(Object.entries({ sm: 640, md: 768, lg: 1024, xl: 1280, "2xl": 1536 }));
const CONTAINER = new Map(
  Object.entries({
    "3xs": 256,
    "2xs": 288,
    xs: 320,
    sm: 384,
    md: 448,
    lg: 512,
    xl: 576,
    "2xl": 672,
    "3xl": 768,
    "4xl": 896,
    "5xl": 1024,
    "6xl": 1152,
    "7xl": 1280,
  }),
);
const BOOTSTRAP: Record<string, number> = { sm: 576, md: 768, lg: 992, xl: 1200, xxl: 1400 };
// xs starts just above 0, so a size shown inside its range beats another size hidden outside its own
// (at 0) as it does in Bootstrap's CSS: `visible-xs visible-sm` shows below 768.
const BOOTSTRAP3: Record<string, number> = { xs: Number.MIN_VALUE, sm: 768, md: 992, lg: 1200 };
const BOOTSTRAP3_NEXT: Record<string, number> = { xs: 768, sm: 992, md: 1200 };
const SHOWN =
  "block|inline|inline-block|flex|inline-flex|grid|inline-grid|table|table-row|table-cell|contents|flow-root|list-item";
const SHOWN_UTILITY = new RegExp(`^(?:${SHOWN})$`);
const BOOTSTRAP_DISPLAY = new RegExp(`^d-(?:(sm|md|lg|xl|xxl)-)?(none|${SHOWN})$`);

/**
 * What one class sets: which property, shown or not, from which width, and whether it is marked
 * important. Every Bootstrap display class is important; a Tailwind class only with its `!`.
 */
type ClassRule = { width: number; property: "display" | "visibility"; shown: boolean; important: boolean };

/**
 * From which width a Tailwind variant applies, or undefined when it is not a width. A `max-` variant
 * that still applies at the desktop width counts from 1, above a class with no variant, as its CSS
 * comes later; one that does not apply returns Infinity. A container variant (`@md`) is compared
 * with the window's width too, as the container's own width is not known from the HTML.
 */
function variantWidth(v: string, at: number): number | undefined {
  const px = (n: string, unit: string) => Number(n) * (unit === "px" ? 1 : 16);
  if (TAILWIND.has(v)) return TAILWIND.get(v);
  if (v.startsWith("@")) return CONTAINER.get(v.slice(1));
  let m = /^min-(?:\[(\d+(?:\.\d+)?)(px|rem|em)\]|([a-z0-9]+))$/.exec(v);
  if (m) return m[3] !== undefined ? TAILWIND.get(m[3]) : px(m[1]!, m[2]!);
  m = /^max-(?:\[(\d+(?:\.\d+)?)(px|rem|em)\]|([a-z0-9]+))$/.exec(v);
  if (!m) return undefined;
  const below = m[3] !== undefined ? TAILWIND.get(m[3]) : px(m[1]!, m[2]!);
  if (below === undefined) return undefined;
  return below > at ? 1 : Number.POSITIVE_INFINITY;
}

/**
 * What one class sets in a window `at` pixels wide; undefined for a class that sets neither
 * property or does not apply there.
 */
function classRule(name: string, at: number): ClassRule | undefined {
  const rule = (width: number, property: ClassRule["property"], shown: boolean, important: boolean) =>
    width > at ? undefined : { width, property, shown, important };
  // Most of these are important where they are defined (hide, is-hidden, u-hidden, ng-hide); read
  // all as important, since a page's own rule beats a Tailwind utility that is not.
  if (HIDING_CLASSES.has(name)) return rule(0, "display", false, true);
  // Every other rule below has a variant or the important mark, or names what it sets.
  if (!/[:!]|hid|vis|^d-/.test(name)) return undefined;
  // Bootstrap 3: each of xs, sm, md and lg is a range of widths. visible-<size> hides outside its
  // range and shows inside it; hidden-<size> hides inside its range and comes later in the CSS, so
  // it wins a tie. visible-print shows only on paper and comes after both: it wins at every width.
  const b3 = /^(?:visible-(xs|sm|md|lg|print)(?:-(?:block|inline|inline-block))?|hidden-(xs|sm|md|lg|print))$/.exec(
    name,
  );
  if (b3) {
    const [, shows, hides] = b3;
    const size = (shows ?? hides)!;
    // hidden-print hides only on paper.
    if (size === "print") return shows ? rule(at, "display", false, true) : undefined;
    const from = BOOTSTRAP3[size]!;
    const inside = at >= from && at < (BOOTSTRAP3_NEXT[size] ?? Number.POSITIVE_INFINITY);
    if (hides) return inside ? rule(from, "display", false, true) : undefined;
    return inside ? rule(from, "display", true, true) : rule(0, "display", false, true);
  }
  // Bootstrap 5 puts d-none last in each breakpoint and wins a tie with it, as here; Bootstrap 4 puts it first.
  const bs = BOOTSTRAP_DISPLAY.exec(name);
  if (bs) return rule(bs[1] ? BOOTSTRAP[bs[1]]! : 0, "display", bs[2] !== "none", true);
  // Tailwind: variants, then the utility. The important mark leads or follows the utility, never a variant.
  const parts = name.split(":");
  const last = parts.pop()!;
  const utility = last.replace(/^!|!$/, "");
  const important = utility !== last;
  let width = 0;
  for (const variant of parts) {
    const w = variantWidth(variant, at);
    if (w === undefined) return undefined;
    width = Math.max(width, w);
  }
  if (utility === "hidden") return rule(width, "display", false, important);
  if (utility === "invisible") return rule(width, "visibility", false, important);
  // A bare "block" or "visible" is too common a word to read as a display rule; with a variant or
  // the important mark (`!block`) it is Tailwind's.
  if ((parts.length || important) && SHOWN_UTILITY.test(utility)) return rule(width, "display", true, important);
  if ((parts.length || important) && utility === "visible") return rule(width, "visibility", true, important);
  return undefined;
}

/**
 * Whether a class list hides its element in a window `at` pixels wide. Per property (display,
 * visibility), an important class beats one that is not, then the widest breakpoint that applies
 * wins, and a hiding class wins a tie.
 */
function hidingClass(value: string, at: number): boolean {
  const won = new Map<string, ClassRule>();
  for (const name of value.split(/[\t\n\f\r ]+/)) {
    const r = classRule(name, at);
    if (!r) continue;
    const best = won.get(r.property);
    const beats =
      !best ||
      (r.important !== best.important
        ? r.important
        : r.width !== best.width
          ? r.width > best.width
          : !r.shown && best.shown);
    if (beats) won.set(r.property, r);
  }
  return [...won.values()].some((r) => !r.shown);
}

/**
 * Windows wide enough for each common breakpoint, a phone's included. A page is as long as its
 * text at the one of them that shows the most: a docs page whose contents show only on narrow screens is long at
 * 1280 too, and a block page that repeats its menu for phones and desktops is no longer for it.
 */
const ANY_WIDTH = [320, 480, 576, 640, 768, 992, 1024, 1200, 1280, 1400, 1536, 1920];

// Bound the visibility comparisons and the number of full page reads. Past the class budget the
// decision stays at the read width; past the width budget only the common widths are read.
const MAX_CLASS_LISTS = 512;
const MAX_WIDTHS = 32;

/**
 * Whether the page has more than `limit` characters of visible text at some window width. `here`
 * is its length at `width`, where `dropped` are the elements it leaves out. A width is read again
 * only when the page's classes hide a different set of elements there than at every width read so
 * far, so a page without breakpoint classes is read once.
 */
function longAtSomeWidth(page: string, width: number, here: number, limit: number, dropped: Spans): boolean {
  if (here > limit) return true;
  // Most pages have no class that depends on the width, and read the same at every width.
  if (!hasVisibilityKey(page)) return false;
  // `page` is the markup the text read uses, so a tag counts here exactly when its text counts there.
  const closed = throughLastTag(page);
  // Each class list met, a link's too, counts toward the class budget once per key, and each edge
  // of its custom and container ranges counts as two widths toward the width budget.
  const counted = new Set<string>();
  const widthsCounted = new Set(ANY_WIDTH);
  const samples = new Set(ANY_WIDTH);
  let edges = true;
  // Keys of the lists that can hide, in the order found; for each class value and attribute text,
  // what its tag is to the tag walk, cached up to CACHE_LIMIT entries each: its key's index, or
  // NO_LIST, or HIDDEN_LIST when it hides its element at every width.
  const keys = new Map<string, number>();
  const ofValue = new Map<string, number>();
  const ofAttrs = new Map<string, number>();
  const listOf = (attrs: string): number => {
    if (!/hidden|style|class/i.test(attrs)) return NO_LIST;
    let list = ofAttrs.get(attrs);
    if (list !== undefined) return list;
    const a = attributesOf(attrs);
    const value = a.get("class");
    list = value ? ofValue.get(value) : NO_LIST;
    if (list === undefined) {
      const [any, key] = keysOf(value!);
      if (any && !counted.has(any)) {
        counted.add(any);
        edges &&= addEdges(any, widthsCounted, samples);
      }
      list = key === undefined ? (hidingClass(value!, width) ? HIDDEN_LIST : NO_LIST) : keys.get(key);
      if (list === undefined) {
        list = keys.size;
        keys.set(key!, list);
      }
      if (ofValue.size < CACHE_LIMIT) ofValue.set(value!, list);
    }
    if (hiddenByAttributes(a)) list = HIDDEN_LIST;
    if (ofAttrs.size < CACHE_LIMIT) ofAttrs.set(attrs, list);
    return list;
  };
  // One pass over every opening tag the walk can read, keeping where the ones with a key start
  // (links left out), up to MAX_KEPT_TAGS.
  const keyed = new Offsets();
  const keyedLists = new Offsets();
  const open = openTag();
  for (let m = open.exec(closed); m; m = open.exec(closed)) {
    // A tag with no class neither counts nor has a key.
    if (!/class/i.test(m[2]!)) continue;
    const list = listOf(m[2]!);
    if (counted.size > MAX_CLASS_LISTS) return false;
    if (list < 0 || keyed.length > MAX_KEPT_TAGS || m[1]!.toLowerCase() === "a") continue;
    keyed.push(m.index);
    keyedLists.push(list);
  }
  const starts = keyed.view();
  const lists = keyedLists.view();
  const kept = starts.length <= MAX_KEPT_TAGS;
  const classes = [...keys.keys()];
  const hidesAt = (w: number) => classes.map((c) => (hidingClass(c, w) ? "1" : "0")).join("");
  const atWidth = hidesAt(width);
  const other = new Set<string>();
  // Past either bound only the common widths are read.
  for (const w of edges && kept ? samples : ANY_WIDTH) other.add(hidesAt(w));
  other.delete(atWidth);
  // A width's text read by walking the page, as `droppedAt` drops elements there.
  const dropsAt = (hides: string) => (tag: string, attrs: string) => {
    const list = tag === "a" ? LINK_LIST : listOf(attrs);
    return list < NO_LIST || (list >= 0 && hides[list] === "1");
  };
  const walked = (hides: string): number => {
    const drop = dropsAt(hides);
    return plain(textOf(without(page, elementsWhere(page, drop)))).length;
  };
  // Whether the text read is between tags at `at`, with `dropped` left out: nothing before it, no
  // `<` after the last `>` before it, or, where a dropped element ends with that `>`, the same at the element's start.
  const between = (at: number): boolean => {
    for (;;) {
      if (at <= 0) return true;
      const gt = closed.lastIndexOf(">", at - 1);
      if (closed.lastIndexOf("<", at - 1) > gt) return false;
      const e = around(dropped, gt);
      if (e < 0) return true;
      at = dropped[e]!;
    }
  };
  const opening = new RegExp(OPEN_TAG.source, "iy");
  // A width that drops only some of what `width` drops reads as `width` does, but for each element
  // with a key that `width` drops at the top level and the width keeps: there it reads that
  // element's own text, joined by a space. That holds for each such element in turn while it starts
  // between tags and nothing the width drops inside it ends past it. So the width is long when
  // those texts add up to more than `limit`, and short when `here` and each of them with its space
  // add up to no more. Undefined when that is not known.
  const readByKept = (hides: string): boolean | undefined => {
    if (!kept || [...hides].some((h, l) => h === "1" && atWidth[l] !== "1")) return undefined;
    let length = here;
    let texts = 0;
    for (let i = 0; i < starts.length && length <= limit; i++) {
      const at = starts[i]!;
      const d = around(dropped, at + 1);
      if (hides[lists[i]!] === "1" || dropped[d] !== at) continue;
      const to = dropped[d + 1]!;
      opening.lastIndex = at;
      const tag = opening.exec(closed)!;
      const inner = elementsWhere(page, dropsAt(hides), tag.index + tag[0].length, to);
      let text = "";
      let from = at;
      for (let j = 0; j < inner.length; j += 2) {
        if (inner[j + 1]! > to) return undefined;
        text += `${page.slice(from, inner[j])} `;
        from = inner[j + 1]!;
      }
      if (!between(at)) return undefined;
      const n = plain(textOf(text + page.slice(from, to))).length;
      texts += n;
      if (texts > limit) return true;
      length += n + 1;
    }
    return length <= limit ? false : undefined;
  };
  const longAt = (hides: string): boolean => readByKept(hides) ?? walked(hides) > limit;
  const walkEach = (): boolean => {
    for (const hides of other) if (longAt(hides)) return true;
    return false;
  };
  // Each part costs about as much as reading PART_COST characters, so one or two extra widths are walked.
  const worth = other.size > 2 && starts.length * PART_COST < other.size * page.length;
  const noneHides = !atWidth.includes("1");
  if (!kept || !(noneHides || worth)) return walkEach();
  // The elements dropped at every width (links, and tags hidden at every width), top level only, as
  // a walk over the tags finds them: the ones `width` drops, and inside each tag with a key that it
  // drops, the ones found there. One that ends past that tag leaves each width to the walk. When no
  // class hides anything at `width`, these are the ones it drops.
  const everyWidth = (tag: string, attrs: string) => (tag === "a" ? LINK_LIST : listOf(attrs)) < NO_LIST;
  const found = new Offsets();
  let clean = true;
  for (let d = 0; !noneHides && d < dropped.length; d += 2) {
    opening.lastIndex = dropped[d]!;
    const tag = opening.exec(closed)!;
    const to = dropped[d + 1]!;
    const inner = everyWidth(tag[1]!.toLowerCase(), tag[2]!)
      ? dropped.subarray(d, d + 2)
      : elementsWhere(page, everyWidth, tag.index + tag[0].length, to);
    for (let i = 0; i < inner.length; i++) found.push(inner[i]!);
    for (let i = 1; i < inner.length; i += 2) clean &&= inner[i]! <= to;
  }
  const always = noneHides ? dropped : found.view();
  // The tags with a key outside those, with their ends. Nested elements can each read the rest of
  // the page for their end, so these reads stop after as many characters as the page has, and give
  // -1 past it. A tag that ends inside an element dropped at every width that starts after it gives
  // -1 too: it is read by walking the page at each width that drops it.
  let budget = page.length;
  const outside = [new Offsets(), new Offsets(), new Offsets()];
  for (let i = 0; i < starts.length; i++) {
    if (around(always, starts[i]!) >= 0) continue;
    opening.lastIndex = starts[i]!;
    const tag = opening.exec(closed)!;
    const name = tag[1]!.toLowerCase();
    const after = tag.index + tag[0].length;
    let end = after;
    if (!VOID_TAGS.has(name) && !tag[2]!.trim().endsWith("/")) {
      end = budget > 0 ? endOf(page, closed, name, after, after + budget) : -1;
      budget = end < 0 ? 0 : budget - (end - after);
    }
    if ((always[around(always, end)] ?? -1) > tag.index) end = -1;
    outside[0]!.push(tag.index);
    outside[1]!.push(end);
    outside[2]!.push(lists[i]!);
  }
  const [keyStarts, ends, keyLists] = outside.map((k) => k.view()) as [Spans, Spans, Spans];
  // When no class hides anything at `width`, each width drops what `width` does and more, and so
  // shows no more text. That holds unless a tag with a key ends inside a dropped element that starts
  // after it, where the walk would go on inside that one, or starts where the text read is inside a
  // tag and no `>` that every width keeps comes after it, so dropping the tag ends that tag.
  if (noneHides) {
    const last = closed.length - 1;
    let closes = around(dropped, last) < 0;
    let inside = false;
    let crosses = false;
    for (let i = 0; i < ends.length; i++) {
      if (ends[i]! > last) closes = false;
      inside ||= !between(keyStarts[i]!);
      crosses ||= ends[i]! < 0;
    }
    if (!crosses && (closes || !inside)) return false;
    if (!worth) return walkEach();
  }
  // The page cut at the starts and ends of the tags with a key, with the elements dropped at every
  // width left out: each width's text is these parts but the ones its dropped tags cover, joined by
  // a space. Of each part, the length of its text in plain form, and whether that starts or ends
  // with a space. A cut inside a tag (after a stray `<`) changes the text next to it, so then each
  // width is walked.
  const cut = new Offsets();
  for (let i = 0; i < ends.length; i++) {
    cut.push(keyStarts[i]!);
    if (ends[i]! >= 0) cut.push(ends[i]!);
  }
  const cuts = cut.view().sort();
  // The first part that ends at `at`: the parts between equal cuts have no text.
  const partTo = (at: number): number => {
    let lo = 0;
    let hi = cuts.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cuts[mid]! < at) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  // A part's length is -1 when it has no text; its space bits are 1 at its start and 2 at its end.
  const lengths = new Int32Array(cuts.length + 1);
  const spaces = new Uint8Array(cuts.length + 1);
  for (let k = 0, j = 0, at = 0; clean && k <= cuts.length; k++) {
    const cut = cuts[k] ?? page.length;
    let part = "";
    for (; j < always.length && always[j]! < cut; j += 2) {
      part += `${page.slice(at, always[j])} `;
      at = always[j + 1]!;
    }
    part += page.slice(at, cut);
    at = cut;
    if (part.lastIndexOf("<") > part.lastIndexOf(">") && k < cuts.length) clean = false;
    const text = textOf(part);
    const p = plain(text);
    lengths[k] = text ? p.length : -1;
    spaces[k] = (/^\s/.test(p) ? 1 : 0) | (/\s$/.test(p) ? 2 : 0);
  }
  // The length of a width's text from the parts, or -1 when a tag it drops is to be walked.
  const fromParts = (hides: string): number => {
    let length = -1;
    let space = false;
    let k = 0;
    const take = (to: number) => {
      for (; k <= to; k++) {
        const n = lengths[k]!;
        if (n < 0) continue;
        const first = length < 0;
        length = first ? n : length + n + 1 - (space ? 1 : 0) - (spaces[k]! & 1);
        space = n ? (spaces[k]! & 2) > 0 : !first;
      }
    };
    for (let i = 0, from = 0; i < keyStarts.length; i++) {
      if (keyStarts[i]! < from || hides[keyLists[i]!] !== "1") continue;
      if (ends[i]! < 0) return -1;
      take(partTo(keyStarts[i]!));
      k = partTo(ends[i]!) + 1;
      from = ends[i]!;
    }
    take(cuts.length);
    return Math.max(length, 0);
  };
  for (const hides of other) {
    const length = clean ? fromParts(hides) : -1;
    if (length < 0 ? longAt(hides) : length > limit) return true;
  }
  return false;
}

const NO_LIST = -1;
const HIDDEN_LIST = -2;
const LINK_LIST = -3;
// Bounds on what one page read keeps: the caches of attribute texts and class values, and the tags
// with a key kept as offsets. A saved real page had at most 12,946 opening tags; past the last bound
// only the common widths are read, each by walking the page again.
const CACHE_LIMIT = 10_000;
// Past this many characters an attribute text is read again rather than looked up in a cache.
const LONG_ATTRS = 1000;
const MAX_KEPT_TAGS = 100_000;
// About how many characters of a full page read cost as much as reading one part's text.
const PART_COST = 200;

/**
 * Whether some class value in `page` has a key. Each `class=` after whitespace is read as
 * `attributesOf` reads it in its tag, where a quoted value cannot run past the tag's `>`, so this
 * finds every key of such a class that the tag walk reads, and maybe more. A page whose only keys
 * are in classes written right after a quote or a `/` is read at one width; once some other key is
 * found the tag walk reads those classes too. An unquoted value is read only while it can still be
 * a class with a key, and a quoted one up to its quote, so each character is read at most three
 * times, even with many `class=` in one value.
 */
function hasVisibilityKey(page: string): boolean {
  // The value is read ahead without being consumed, so a `class=` inside another value is read too.
  // An unquoted one is read once: the run is taken whole, and not shortened when what follows it fails.
  const value = /\sclass\s*=\s*(?="([^">]*)"|'([^'>]*)'|(?=([\w@.:![\]-]+))\3(?![^\s>]))/gi;
  const seen = new Set<string>();
  for (let m = value.exec(page); m; m = value.exec(page)) {
    const v = m[1] ?? m[2] ?? m[3]!;
    if (seen.has(v)) continue;
    if (keysOf(v)[1]) return true;
    if (seen.size < CACHE_LIMIT) seen.add(v);
  }
  return false;
}

/** Where in `elements` (in order, none inside another) the one that `at` lies strictly inside starts, or -1. */
function around(elements: Spans, at: number): number {
  let lo = 0;
  let hi = elements.length >> 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (elements[2 * mid + 1]! <= at) lo = mid + 1;
    else hi = mid;
  }
  return elements[2 * lo]! < at ? 2 * lo : -1;
}

/**
 * Counts in `counted` the edges of a key's custom and container ranges, each as its width rounded
 * up and the one below it, and adds to `samples` the edge rounded up and width 1, for the range
 * below them; false past the width budget. A max variant stops applying at the same edge where the
 * corresponding min variant starts. Every range starts at an edge, a common width or 1, so the edge
 * rounded up is the only sample a range needs.
 */
function addEdges(key: string, counted: Set<number>, samples: Set<number>): boolean {
  for (const part of key.split(/[\s:]+/)) {
    if (!part.startsWith("@") && !/^(min|max)-\[/.test(part)) continue;
    const edge = variantWidth(part.replace(/^max-/, "min-"), 0);
    if (edge === undefined || !Number.isFinite(edge) || edge < 1) continue;
    samples.add(1);
    samples.add(Math.ceil(edge));
    counted.add(Math.ceil(edge));
    if (edge > 1) counted.add(Math.ceil(edge) - 1);
    if (counted.size > MAX_WIDTHS) return false;
  }
  return true;
}

/**
 * The keys of a class list: toward the class budget, its classes that can set display or visibility
 * at some width or depend on the width; and to read it, only the ones that can set display or
 * visibility. Each is sorted and once each, and undefined when no class in it depends on the width.
 * Lists with the same key hide the same elements at every width, so `px-4 md:flex` and `px-8
 * md:flex` count once. A Bootstrap 3 `hidden-<size>` has no rule above its range, so it is named
 * here; every other class with a rule at some width has one at Infinity.
 */
function keysOf(value: string): [string | undefined, string | undefined] {
  const any = new Set<string>();
  const shown = new Set<string>();
  for (const name of value.split(/[\t\n\f\r ]+/)) {
    if (!name) continue;
    if (classRule(name, Number.POSITIVE_INFINITY) || /^hidden-(?:xs|sm|md|lg)$/.test(name)) shown.add(name);
    if (shown.has(name) || dependsOnWidth(name)) any.add(name);
  }
  const key = (names: Set<string>) => {
    const k = [...names].sort().join(" ");
    return k && dependsOnWidth(k) ? k : undefined;
  };
  return [key(any), key(shown)];
}

/**
 * Whether a class list holds a class whose effect can change with the window's width: a width
 * variant (`md:`, `min-[701px]:`, `max-lg:`, `@md:`) or a sized Bootstrap display class. `hover:`,
 * `focus:` or `dark:` never do, so a page full of them does not use up the class budget.
 */
function dependsOnWidth(value: string): boolean {
  for (const name of value.split(/\s+/)) {
    const variants = name.split(":").slice(0, -1);
    if (variants.some((v) => variantWidth(v, 0) !== undefined)) return true;
    const last = name.slice(name.lastIndexOf(":") + 1).replace(/^!/, "");
    if (BOOTSTRAP_DISPLAY.exec(last)?.[1] || /^(?:visible|hidden)-(?:xs|sm|md|lg)\b/.test(last)) return true;
  }
  return false;
}

/** An element a person does not see: `hidden`, `aria-hidden="true"`, a hiding class, or hidden by its style. */
function isHidden(attrs: string, width: number): boolean {
  const a = attributesOf(attrs);
  return hiddenByAttributes(a) || hidingClass(a.get("class") ?? "", width);
}

/** Hidden at every width by its attributes other than `class`. */
function hiddenByAttributes(a: Map<string, string>): boolean {
  return (
    a.has("hidden") ||
    /^true/i.test(a.get("aria-hidden") ?? "") ||
    /display\s*:\s*none|visibility\s*:\s*hidden/i.test(a.get("style") ?? "")
  );
}

/** A class or id that names a message: `alert-danger`, `errorMessage`, `lblError`, `validation-summary-errors`. */
const MESSAGE_NAME = /alert|error|danger|invalid|warning|msg|mensaje|message/i;

/**
 * A message the page shows as an alert or an error next to a form: `role="alert"`, a live
 * region, a class or id that names a message, or text styled red.
 */
function isAlert(attrs: string): boolean {
  const a = attributesOf(attrs);
  return (
    /^alert/i.test(a.get("role") ?? "") ||
    /^(polite|assertive)/i.test(a.get("aria-live") ?? "") ||
    MESSAGE_NAME.test(a.get("class") ?? "") ||
    MESSAGE_NAME.test(a.get("id") ?? "") ||
    /\bcolor\s*:\s*(red|#f00\b|#ff0000)/i.test(a.get("style") ?? "")
  );
}

/**
 * Block phrases that count next to a sign-in form wherever they show: no site writes "access
 * denied" as a warning, and they were found there before the form rule.
 */
const BLOCK_ANYWHERE: ReadonlySet<string> = new Set([
  "access denied",
  "request blocked",
  "you have been blocked",
  "you've been blocked",
]);

/** A password field the page still offers: a sign-in form, not a page that ended the sign-in. */
function passwordField(html: string): boolean {
  return openingRuns(html).some((r) => typeOf(r.first) === "password");
}

/** The field a browser fills a one-time code into (any language, any wording): `one-time-code` among its autocomplete tokens. */
function oneTimeCodeField(html: string): boolean {
  return openingRuns(html).some((r) =>
    (attributesOf(r.first).get("autocomplete") ?? "").toLowerCase().split(/\s+/).includes("one-time-code"),
  );
}

/** A field's name or id that says it takes a sign-in code (not "promo_code" or "postal_code"). */
const CODE_NAME =
  /^(code|codigo|otp|totp|token|pin|mfa|2fa)$|otp|totp|mfa|2fa|one.?time|verif|security.?code|auth.?code|sms.?code|email.?code/i;

/** A field that takes some other number: a card's, a postal code, a phone, an amount. */
const OTHER_NUMBER =
  /cc-|card|tarjeta|cartao|cvv|cvc|csc|postal|zip|\bcp\b|cep|phone|tel|celular|amount|monto|qty|quantity/i;

/** A card's number field: on its page a "security code" is the card's, not a sign-in's. */
const CARD_FIELD = /cc-|card|tarjeta|cartao/i;
/** A security code, by name: the card's next to a card field. */
const SECURITY_CODE = /security.?code|codigo.?de.?seguridad|codigo.?seguranca/i;
/** An image, canvas, field or frame whose source, name or class says captcha. */
const CAPTCHA_ELEMENT = /<(img|input|canvas|iframe)\b([^>]*)>/gi;

/**
 * A captcha a person sees: its picture, its field, or its widget's frame. The code such a page
 * asks for is the picture's, not a sign-in's. An invisible captcha (a hidden response field,
 * reCAPTCHA's or hCaptcha's invisible frame, a "protected by reCAPTCHA" notice) shows nothing to solve and
 * does not count: a sign-in's code page often carries one. Turnstile cannot be told from the markup:
 * measured on the vendor's public demo page, its frame sits in a closed shadow root (no iframe in
 * `page.content()`), the frame's own content shows only "Checking your Browser…" as its UI is in a
 * shadow root too, and whether a person sees the widget (managed, non-interactive or invisible) is
 * set in the vendor's dashboard. Its `div.cf-turnstile` alone does not count. The click in
 * `captcha.ts` still reaches the frame on the chrome engine, whose selectors go into closed shadow
 * roots (the camoufox engine's do not).
 */
function captchaShown(html: string): boolean {
  for (const [, tag = "", attrs = ""] of throughLastTag(html).matchAll(CAPTCHA_ELEMENT)) {
    const a = attributesOf(attrs);
    if (!["src", "id", "name", "class", "alt"].some((n) => /captcha/i.test(a.get(n) ?? ""))) continue;
    const t = tag.toLowerCase();
    const names = `${a.get("name") ?? ""} ${a.get("id") ?? ""}`;
    if (t === "input" && (typeOf(attrs) === "hidden" || /captcha[-_]?(?:response|token)/i.test(names))) continue;
    // reCAPTCHA's invisible frame (`size=invisible`), hCaptcha's (`frame=checkbox-invisible`).
    if (t === "iframe" && /size=invisible|checkbox-invisible|[?&#]invisible\b/i.test(a.get("src") ?? "")) continue;
    return true;
  }
  return false;
}

/**
 * A field to type a one-time code into: the browser's one-time-code field, an input named for a
 * code, one numeric input of 4 to 8 digits, or a row of at least four one-character boxes. A
 * captcha's field is not one, nor a security code next to a card's number.
 */
function codeField(html: string): boolean {
  if (oneTimeCodeField(html)) return true;
  const inputs = [...throughLastTag(html).matchAll(/<input\b([^>]*)>/gi)].map((m) => attributesOf(m[1]!));
  const attr = (attrs: Map<string, string>, name: string) => attrs.get(name);
  const card = inputs.some((attrs) =>
    [attr(attrs, "name"), attr(attrs, "id"), attr(attrs, "autocomplete")].some((v) => v && CARD_FIELD.test(v)),
  );
  let boxes = 0;
  for (const attrs of inputs) {
    const type = (attr(attrs, "type") ?? "text").toLowerCase();
    if (!["text", "tel", "number"].includes(type)) continue;
    const names = [attr(attrs, "name"), attr(attrs, "id")].filter((v): v is string => v !== undefined);
    if (names.some((v) => /captcha/i.test(v))) continue;
    if ([...names, attr(attrs, "autocomplete")].some((v) => v && OTHER_NUMBER.test(v))) continue;
    if (card && names.some((v) => SECURITY_CODE.test(v))) continue;
    if (names.some((v) => CODE_NAME.test(v))) return true;
    const max = Number(attr(attrs, "maxlength"));
    if (max === 1) boxes++;
    else if (attr(attrs, "inputmode") === "numeric" && max >= 4 && max <= 8) return true;
  }
  return boxes >= 4;
}

/**
 * True when every place `phrase` appears in `text` is inside a question ("¿Cuenta bloqueada?",
 * "Account locked?"): the link or hint a sign-in page shows to everyone, not the state of the
 * account.
 */
function onlyAsked(text: string, phrase: string): boolean {
  let found = false;
  for (let i = text.indexOf(phrase); i >= 0; i = text.indexOf(phrase, i + 1)) {
    found = true;
    const before = /[.!?\u00bf\u00a1](?=[^.!?\u00bf\u00a1]*$)/.exec(text.slice(0, i))?.[0];
    if (before === "\u00bf") continue;
    // The phrase's own sentence ends at the next mark; an opening "¿" or "¡" starts another one.
    const end = /[.!?\u00bf\u00a1]/.exec(text.slice(i + phrase.length));
    if (end?.[0] !== "?") return false;
    // "Account locked?" asks; "your account has been locked, need help?" states, then asks.
    const gap = text.slice(i + phrase.length, i + phrase.length + end.index);
    if (/[,;:]/.test(gap) || gap.trim().split(/\s+/).filter(Boolean).length > 2) return false;
  }
  return found;
}

/**
 * Whether a phrase found in the body counts. A locked account or an ended session asked about
 * in a question is a hint, not a state. On a page that still offers a password field, a lock or a
 * block counts only in an alert or error message: next to a sign-in form the same words are a
 * warning ("too many failed attempts will lock it") until the site shows them as the result. A
 * site that is unavailable says so in the main heading of a page with nothing to type into, or
 * anywhere when the page is a CDN's or a WAF's own (one that asks for no password). A working
 * page's banner, alert or footer ("down for maintenance on Sunday", "chat is temporarily
 * unavailable") is not the page's state, whatever its markup.
 */
function counts(
  phrase: string,
  where: { body: string; alerts: string; heading: string; fields: boolean; form: boolean; vendor: boolean },
) {
  const { body, alerts, heading, fields, form, vendor } = where;
  const kind = KIND_OF.get(phrase);
  // Any vendor mark found in the text (a reference number's shape, a name) is its own page's only
  // where no password is asked: a sign-in's footer can carry the same shape. A vendor's page
  // drawn in the site's template keeps its search box and stays the vendor's. A mark in the
  // markup (DataDome's frame, the px-captcha element) is not read here and counts next to a password too.
  if (kind === undefined) return !form;
  // On a vendor's page, or in the main heading of a page with nothing to type into: a working
  // page's banner or footer is not the page's state.
  if (kind === "unavailable") return vendor || (!fields && heading.includes(phrase));
  const asked = kind === "locked" || kind === "signed-out";
  if (asked && onlyAsked(body, phrase)) return false;
  if (form && (kind === "locked" || kind === "block") && !BLOCK_ANYWHERE.has(phrase))
    return alerts.includes(phrase) && !(asked && onlyAsked(alerts, phrase));
  return true;
}

/**
 * The challenge a page shows, for the reputation log and the agent: its kind and the phrases
 * and vendor marks that matched. Undefined for a normal page. A phrase counts in the title, or
 * in the visible text of a short page, so an article that mentions a captcha is not one; a title
 * that says the site is unavailable counts only on a short page too ("503 Service Unavailable" is
 * also a reference page's title). A page with only a vendor's mark is a block; one that also says
 * the site is unavailable (a CDN's or a WAF's origin error page) is unavailable.
 * `width` is the page's window in CSS pixels, for its breakpoint classes (`hidden xl:block`);
 * without it the page is read at `DESKTOP_WIDTH`. A width that is not a positive finite number
 * throws a `RangeError`.
 */
export function classifyChallenge(
  html: string,
  { width = DESKTOP_WIDTH }: { width?: number } = {},
): { kind: ChallengeKind; markers: string[] } | undefined {
  return readChallenge(html, { width }).found;
}

/** `classifyChallenge`'s verdict, and whether the page offers a field a person sees and types into. */
export function readChallenge(
  html: string,
  { width = DESKTOP_WIDTH }: { width?: number } = {},
): {
  found: { kind: ChallengeKind; markers: string[] } | undefined;
  fields: boolean;
} {
  // A width that is not a positive finite number would read every breakpoint wrong without a word.
  if (!(Number.isFinite(width) && width > 0))
    throw new RangeError(`width must be a positive finite number of CSS pixels, got ${width}`);
  const title = plain(titleOf(html));
  const page = readableMarkup(html);
  const dropped = droppedAt(page, width);
  const shown = without(page, dropped);
  const body = plain(textOf(shown));
  const alerts = plain(
    textsOf(
      shown,
      elementsWhere(shown, (_tag, attrs) => isAlert(attrs)),
    ),
  );
  const heading = plain(
    textsOf(
      shown,
      elementsWhere(shown, (tag) => tag === "h1"),
    ),
  );
  const form = passwordField(shown);
  // A page long at some width is long at every width: its classes may hide most of it here.
  const short = !longAtSomeWidth(page, width, body.length, SHORT_PAGE, dropped);
  const vendors = short
    ? BLOCK_VENDORS.filter((v) => v.markup && openingRuns(shown, v.markup).some((r) => v.pattern.test(r.first))).map(
        (v) => v.marker,
      )
    : [];
  // A code is asked for only where a field takes it: next to a password, only the browser's own
  // one-time-code field (the password comes first otherwise, and the code on the next page).
  const asksCode = codeField(shown) && (!form || oneTimeCodeField(shown));
  const vendor = vendors.length > 0 || (short && !form && BLOCK_VENDORS.some((v) => !v.markup && v.pattern.test(body)));
  const fields = hasField(shown);
  const where = { body, alerts, heading, fields, form, vendor };
  const inBody = short ? markersIn(body).filter((m) => counts(m, where)) : [];
  const inTitle = markersIn(title).filter((m) => short || KIND_OF.get(m) !== "unavailable");
  let markers = [...new Set([...inTitle, ...inBody])].filter((m) => asksCode || KIND_OF.get(m) !== "code");
  markers.push(...vendors);
  // The field alone says it only on a page of its own: next to a password a phrase must say it too.
  if (asksCode && !form && oneTimeCodeField(shown) && !markers.some((m) => KIND_OF.get(m) === "code"))
    markers.push(CODE_FIELD_MARKER);
  if (markers.some((m) => m === CODE_FIELD_MARKER || KIND_OF.get(m) === "code"))
    markers = [...markers, ...CODE_CHANNELS.filter((c) => c.pattern.test(body)).map((c) => c.marker)];
  if (!markers.length) return { found: undefined, fields };
  let kinds = markers
    .map((m) => (m === CODE_FIELD_MARKER ? "code" : KIND_OF.get(m)))
    .filter((k): k is ChallengeKind => k !== undefined);
  // A captcha's picture asks for its own code ("type the security code you see"): a captcha. Only
  // one a person sees wins over the code: a phrase alone (reCAPTCHA's notice) leaves the code.
  if (kinds.includes("code") && captchaShown(shown)) {
    kinds = kinds.filter((k) => k !== "code");
    if (!kinds.includes("captcha")) kinds.push("captcha");
    markers = markers.filter(
      (m) => m !== CODE_FIELD_MARKER && KIND_OF.get(m) !== "code" && !CODE_CHANNELS.some((c) => c.marker === m),
    );
    if (!markers.some((m) => KIND_OF.get(m) === "captcha")) markers.push(CAPTCHA_IMAGE_MARKER);
  }
  // A captcha a person sees is the page's question, whatever its text says about the site.
  if (kinds.includes("unavailable") && captchaShown(shown)) {
    kinds = kinds.filter((k) => k !== "unavailable");
    if (!kinds.includes("captcha")) kinds.push("captcha");
    markers = markers.filter((m) => KIND_OF.get(m) !== "unavailable");
    if (!markers.some((m) => KIND_OF.get(m) === "captcha")) markers.push(CAPTCHA_IMAGE_MARKER);
  }
  const kind = kinds.reduce<ChallengeKind>((best, k) => (RANK[k] > RANK[best] ? k : best), kinds[0] ?? "block");
  // Report order: phrases in table order, then vendor marks, then what a code page says.
  const order = [
    ...CHALLENGE_MARKERS,
    ...BLOCK_VENDORS.map((v) => v.marker),
    CODE_FIELD_MARKER,
    CAPTCHA_IMAGE_MARKER,
    ...CODE_CHANNELS.map((c) => c.marker),
  ];
  // A captcha that replaced both a code and an unavailable site is named once.
  return {
    found: { kind, markers: [...new Set(markers)].sort((a, b) => order.indexOf(a) - order.indexOf(b)) },
    fields,
  };
}
