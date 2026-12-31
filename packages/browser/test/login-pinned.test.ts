import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addIdentity } from "../src/identities.js";
import { LOGIN_SELECTORS, loginTool } from "../src/login-tool.js";
import { Redactor } from "../src/redact.js";
import { vaultAdd, vaultSetSubmit } from "../src/vault.js";
import { memorySecretStore } from "./helpers/memory-secret-store.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * `browser_login` fills the elements it found, and only those:
 * - even once marking them changed the attributes it found them by: the guard sets a text field's
 *   autocomplete off before the fill (`VaultGuard.markFields`), and a username or one-time code
 *   input that only its autocomplete names then matches no login selector;
 * - wherever the page has moved them, before or while each one is filled;
 * - a username, password or code input the page replaced is found again as before, when exactly
 *   one element of its kind that holds no other field matches;
 * - else it stops, and empties what it filled.
 * A stand-in page, without a browser; the same pages in a real Chrome are in login-tool.test.ts.
 */

const ORIGIN = "https://shop.example";
const LOGIN = `${ORIGIN}/login`;
const USERNAME = "ada@example.com";
const PASSWORD = "Vault-pass-1";
const PIN = "4826";
const TOTP = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";

const ALL_FIELDS = "input, select, textarea";

/**
 * A stand-in input: the login selectors it matches (`by`) are read from its attributes at each
 * query, as a browser's would be; an attribute selector (`[name]`, `[name="value"]`) is read from
 * its attributes.
 */
class Input {
  readonly tagName = "INPUT";
  readonly ownerDocument = { location: { origin: ORIGIN } };
  readonly form = null;
  value = "";
  autocomplete: string;
  private readonly attrs = new Map<string, string>();
  /** Runs once a value is filled in, as a page reacting to typing would. */
  onFill?: () => void;
  /** Its element cannot be read (`elementHandle` finds none), as one that leaves the page. */
  unreadable = false;

  constructor(
    public type: string,
    private readonly by: (selector: string, input: Input) => boolean,
    autocomplete = "",
    readonly ref?: string,
  ) {
    this.autocomplete = autocomplete;
  }

  matches(selector: string): boolean {
    if (selector === ALL_FIELDS) return true;
    const attr = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(selector);
    if (attr) return this.hasAttribute(attr[1]!) && (attr[2] === undefined || this.getAttribute(attr[1]!) === attr[2]);
    return this.by(selector, this);
  }
  hasAttribute(name: string): boolean {
    return name === "autocomplete" ? this.autocomplete !== "" : this.attrs.has(name);
  }
  getAttribute(name: string): string | null {
    return name === "autocomplete" ? this.autocomplete : (this.attrs.get(name) ?? null);
  }
  setAttribute(name: string, value: string): void {
    if (name === "autocomplete") this.autocomplete = value;
    else this.attrs.set(name, value);
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }
  closest(): null {
    return null;
  }
}

/** A text input that a login selector matches only while its autocomplete is `token`. */
const knownByAutocomplete = (selector: string, token: string) =>
  new Input("text", (s, i) => s === selector && i.autocomplete === token, token);
const usernameInput = () => knownByAutocomplete(LOGIN_SELECTORS.username, "username");
const passwordInput = (ref?: string) =>
  new Input("password", (s, i) => s === LOGIN_SELECTORS.password && i.type === "password", "", ref);
const textInput = () => new Input("text", () => false);

/**
 * A page of one frame of `inputs`, whose locators find their inputs again at each call, as
 * Playwright's do. `beforeFill` runs as each fill starts, before its locator finds its input.
 */
function pageOf(inputs: Input[], beforeFill?: (call: number) => void) {
  type Handle = { input: Input | null };
  const handles = new WeakSet<object>();
  let fills = 0;
  const frame = {
    url: () => LOGIN,
    locator: (selector: string) => locator(() => inputs.filter((i) => i.matches(selector))),
  };
  const handleOf = (input: Input): Handle => {
    const h = {
      input,
      ownerFrame: async () => frame,
      dispose: async () => {},
      evaluate: async (fn: (el: Input, arg: unknown) => unknown, arg?: unknown) => fn(input, arg),
    };
    handles.add(h);
    return h;
  };
  const unwrap = (arg: unknown) => (arg && handles.has(arg as object) ? (arg as Handle).input : arg);
  function locator(find: () => Input[]): Record<string, unknown> {
    const one = () => {
      const input = find()[0];
      if (!input) throw new Error("locator: Timeout 5000ms exceeded.");
      return input;
    };
    return {
      filter: () => locator(find),
      first: () => locator(() => find().slice(0, 1)),
      nth: (i: number) => locator(() => find().slice(i, i + 1)),
      count: async () => find().length,
      isVisible: async () => find().length > 0,
      fill: async (value: string) => {
        beforeFill?.(++fills);
        const input = one();
        input.value = value;
        input.onFill?.();
      },
      evaluate: async (fn: (el: Input, arg: unknown) => unknown, arg?: unknown) => fn(one(), unwrap(arg)),
      evaluateAll: async (fn: (els: Input[], arg: unknown) => unknown, arg?: unknown) => fn(find(), unwrap(arg)),
      // The field's form: none, on this page.
      evaluateHandle: async () => {
        const form = { input: null, dispose: async () => {} };
        handles.add(form);
        return form;
      },
      elementHandle: async () => {
        const input = find()[0];
        return input && !input.unreadable ? handleOf(input) : null;
      },
    };
  }
  return {
    url: () => LOGIN,
    frames: () => [frame],
    getByRef: (ref: string) => locator(() => inputs.filter((i) => i.ref === ref)),
  };
}

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
  addIdentity("pin", sb.env);
});
afterEach(() => sb.cleanup());

interface Login {
  totp?: boolean;
  /** A PIN in the vault, filled into the input whose ref is `e9`. */
  pin?: boolean;
  beforeFill?: (call: number) => void;
}

/** browser_login of site `shop` on a page of `inputs`; its result or error text, and whether it failed. */
async function login(inputs: Input[], o: Login = {}) {
  const store = memorySecretStore();
  await vaultAdd(
    "pin",
    "shop",
    {
      urls: [LOGIN],
      username: USERNAME,
      password: PASSWORD,
      ...(o.totp ? { totp: TOTP } : {}),
      ...(o.pin ? { fields: { pin: PIN } } : {}),
    },
    { env: sb.env, store },
  );
  vaultSetSubmit("pin", "confirm", { env: sb.env });
  const page = pageOf(inputs, o.beforeFill);
  const marked: Input[] = [];
  const ctx = {
    config: {},
    stock: { currentPage: () => page, call: async () => ({ content: [] }) },
    vault: {
      identity: { id: "pin", env: sb.env },
      redactor: new Redactor(),
      guard: {
        mark: () => {},
        // As the guard's page function does to each field it marks: a text field's autocomplete goes off.
        markFields: async (fields: Iterable<{ evaluate(fn: (el: Input) => void): Promise<unknown> }>) => {
          for (const field of fields)
            await field.evaluate((el) => {
              marked.push(el);
              if (el.type !== "password") el.autocomplete = "off";
            });
        },
      },
      store,
    },
  };
  try {
    const result = await loginTool().handle(ctx as never, {
      site: "shop",
      ...(o.pin ? { fields: { pin: "e9" } } : {}),
    });
    const text = result.content.map((c) => (c as { text?: string }).text ?? "").join("\n");
    return { text, error: result.isError === true, marked };
  } catch (error) {
    return { text: String((error as Error).message), error: true, marked };
  }
}

/** Which of `inputs` hold `value`, by their index. */
const holding = (inputs: Input[], value: string) => inputs.flatMap((i, n) => (i.value === value ? [n] : []));

describe("browser_login on fields known only by their autocomplete", () => {
  it("fills a username input of type text whose name does not say username", async () => {
    const username = usernameInput();
    const password = passwordInput();
    const { text, error } = await login([username, password]);
    expect(error, text).toBe(false);
    expect(text).toContain("Filled the username and password");
    expect(holding([username, password], USERNAME)).toEqual([0]);
    expect(holding([username, password], PASSWORD)).toEqual([1]);
    // The marking still happened: only the fill found the input by what it was when found.
    expect(username.autocomplete).toBe("off");
  });

  it("fills a one-time code input whose name does not say code", async () => {
    const code = knownByAutocomplete(LOGIN_SELECTORS.code, "one-time-code");
    const { text, error } = await login([code], { totp: true });
    expect(error, text).toBe(false);
    expect(text).toContain("Filled the one-time code");
    expect(code.value).toMatch(/^\d{6}$/);
  });

  it("leaves no attribute of its own on the page", async () => {
    const username = usernameInput();
    const password = passwordInput();
    await login([username, password]);
    for (const input of [username, password])
      expect((input as unknown as { attrs: Map<string, string> }).attrs.size).toBe(0);
  });
});

describe("browser_login on a page that changes its fields as they are filled", () => {
  it("fills each field in its own input after the page adds one before them as the username is typed", async () => {
    const inputs: Input[] = [];
    const added = textInput();
    const username = usernameInput();
    username.onFill = () => {
      if (!inputs.includes(added)) inputs.unshift(added);
    };
    const password = passwordInput();
    inputs.push(username, password);
    const { text, error } = await login(inputs);
    expect(error, text).toBe(false);
    expect(holding([username, password, added], USERNAME)).toEqual([0]);
    expect(holding([username, password, added], PASSWORD)).toEqual([1]);
  });

  it("fills the password in its own input when the page adds one before it as the password's fill starts", async () => {
    const inputs: Input[] = [];
    const added = textInput();
    const username = usernameInput();
    const password = passwordInput();
    inputs.push(username, password);
    const { text, error } = await login(inputs, {
      // Fill 1 is the username's, fill 2 the password's: the input lands after the password was found again.
      beforeFill: (call) => {
        if (call === 2) inputs.unshift(added);
      },
    });
    expect(error, text).toBe(false);
    expect(holding([username, password, added], USERNAME)).toEqual([0]);
    expect(holding([username, password, added], PASSWORD)).toEqual([1]);
  });

  it("fills a password input the page put in place of the found one, and never the PIN already filled", async () => {
    const inputs: Input[] = [];
    const username = usernameInput();
    const password = passwordInput();
    const pin = passwordInput("e9");
    const replacement = passwordInput();
    username.onFill = () => {
      if (inputs.includes(password)) inputs.splice(inputs.indexOf(password), 1, replacement);
    };
    inputs.push(username, password, pin);
    const { text, error, marked } = await login(inputs, { pin: true });
    expect(error, text).toBe(false);
    expect(text).toContain("Filled the pin, username and password");
    const all = [username, password, pin, replacement];
    expect(holding(all, USERNAME)).toEqual([0]);
    expect(holding(all, PIN)).toEqual([2]);
    expect(holding(all, PASSWORD)).toEqual([3]);
    // Marked as the found fields were, through the held elements.
    expect(marked).toEqual([username, password, pin, replacement]);
  });

  it("stops when the page removed the password input and only the PIN it filled is left of its kind", async () => {
    const inputs: Input[] = [];
    const username = usernameInput();
    const password = passwordInput();
    const pin = passwordInput("e9");
    username.onFill = () => {
      if (inputs.includes(password)) inputs.splice(inputs.indexOf(password), 1);
    };
    inputs.push(username, password, pin);
    const { text, error } = await login(inputs, { pin: true });
    expect(error).toBe(true);
    expect(text).toContain("the page removed or changed the password field");
    expect(text).toContain("the fields it had filled were emptied");
    expect(holding([username, password, pin], PASSWORD)).toEqual([]);
    expect(holding([username, password, pin], USERNAME)).toEqual([]);
    expect(pin.value).toBe("");
  });

  it("stops when the page put an input of another kind in place of the username input", async () => {
    const inputs: Input[] = [];
    const username = usernameInput();
    const email = new Input("email", (s) => s === LOGIN_SELECTORS.username);
    const password = passwordInput();
    inputs.push(username, password);
    const pin = passwordInput("e9");
    inputs.push(pin);
    const { text, error, marked } = await login(inputs, {
      pin: true,
      // Fill 1 is the PIN's: the username input is replaced before its own fill.
      beforeFill: (call) => {
        if (call === 1) inputs.splice(0, 1, email);
      },
    });
    expect(error).toBe(true);
    expect(text).toContain("the page removed or changed the username field");
    expect(holding([username, email, password, pin], USERNAME)).toEqual([]);
    expect(holding([username, email, password, pin], PASSWORD)).toEqual([]);
    expect(pin.value).toBe("");
    // Never taken for the username: not marked either.
    expect(marked).not.toContain(email);
  });

  it("puts no password into the password input once the page turned it into a text input", async () => {
    const username = usernameInput();
    const password = passwordInput();
    username.onFill = () => {
      password.type = "text";
    };
    const { text, error } = await login([username, password]);
    expect(error).toBe(true);
    expect(text).toContain("the page removed or changed the password field");
    expect(holding([username, password], PASSWORD)).toEqual([]);
    expect(username.value).toBe("");
  });

  it("stops when the page holds two copies of the password input, and fills neither", async () => {
    const inputs: Input[] = [];
    const username = usernameInput();
    const password = passwordInput();
    const copy = passwordInput();
    username.onFill = () => {
      // A copy of the element, its attributes included (`cloneNode`).
      const attrs = (password as unknown as { attrs: Map<string, string> }).attrs;
      for (const [k, v] of attrs) copy.setAttribute(k, v);
      if (!inputs.includes(copy)) inputs.push(copy);
    };
    inputs.push(username, password);
    const { text, error } = await login(inputs);
    expect(error).toBe(true);
    expect(text).toContain("the page removed or changed the password field");
    expect(holding([username, password, copy], PASSWORD)).toEqual([]);
  });

  it("empties what it filled when a fill fails partway", async () => {
    const username = usernameInput();
    const password = passwordInput();
    const { text, error } = await login([username, password], {
      beforeFill: (call) => {
        if (call === 2) throw new Error("locator.fill: Element is not editable");
      },
    });
    expect(error).toBe(true);
    expect(text).toContain("could not fill the password field");
    expect(text).toContain("the fields it had filled were emptied");
    expect(username.value).toBe("");
    expect(password.value).toBe("");
  });

  it("fills nothing when a field it found cannot be held", async () => {
    const username = usernameInput();
    username.unreadable = true;
    const password = passwordInput();
    const { text, error } = await login([username, password]);
    expect(error).toBe(true);
    expect(text).toContain("the username field left the page as browser_login found it; nothing was filled");
    expect(username.value).toBe("");
    expect(password.value).toBe("");
  });
});
