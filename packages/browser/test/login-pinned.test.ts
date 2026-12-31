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
 * - wherever they are by the fill, when the page adds a field before them as one is typed;
 * - and never once the page removed one or changed its kind: it stops there, and empties what it
 *   filled.
 * A stand-in page, without a browser; the same pages in a real Chrome are in login-tool.test.ts.
 */

const LOGIN = "https://shop.example/login";
const USERNAME = "ada@example.com";
const PASSWORD = "Vault-pass-1";
const TOTP = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";

/** A stand-in input: which selectors it matches is read from its attributes at each query. */
interface Input {
  tagName: string;
  type: string;
  autocomplete: string;
  value: string;
  matches(selector: string): boolean;
  /** Runs once a value is filled in, as a page reacting to typing would. */
  onFill?: () => void;
  /** Its element cannot be read (`elementHandle` finds none), as one that leaves the page. */
  unreadable?: boolean;
}

const ALL_FIELDS = "input, select, textarea";

/** A text input that a login selector matches only while its autocomplete is `token`. */
function knownByAutocomplete(selector: string, token: string): Input {
  const input: Input = {
    tagName: "INPUT",
    type: "text",
    autocomplete: token,
    value: "",
    matches: (s) => s === ALL_FIELDS || (s === selector && input.autocomplete === token),
  };
  return input;
}

function passwordInput(): Input {
  const input: Input = {
    tagName: "INPUT",
    type: "password",
    autocomplete: "current-password",
    value: "",
    matches: (s) => s === ALL_FIELDS || (s === LOGIN_SELECTORS.password && input.type === "password"),
  };
  return input;
}

function hiddenInput(): Input {
  return { tagName: "INPUT", type: "hidden", autocomplete: "", value: "", matches: (s) => s === ALL_FIELDS };
}

/** A frame of `inputs`, whose locators find their inputs again at each call, as Playwright's do. */
function frameOf(inputs: Input[]) {
  type Handle = { input: Input };
  const handles = new WeakSet<object>();
  const frame = {
    url: () => LOGIN,
    locator: (selector: string) => locator(() => inputs.filter((i) => i.matches(selector))),
  };
  const fillInto = (input: Input, value: string) => {
    input.value = value;
    input.onFill?.();
  };
  const handleOf = (input: Input): Handle => {
    const h = {
      input,
      ownerFrame: async () => frame,
      dispose: async () => {},
      evaluate: async (fn: (el: Input, arg: unknown) => unknown, arg?: unknown) => fn(input, arg),
      fill: async (value: string) => fillInto(input, value),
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
      fill: async (value: string) => fillInto(one(), value),
      evaluate: async (fn: (el: Input, arg: unknown) => unknown, arg?: unknown) => fn(one(), unwrap(arg)),
      evaluateAll: async (fn: (els: Input[], arg: unknown) => unknown, arg?: unknown) => fn(find(), unwrap(arg)),
      elementHandle: async () => {
        const input = find()[0];
        return input && !input.unreadable ? handleOf(input) : null;
      },
    };
  }
  return frame;
}

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
  addIdentity("pin", sb.env);
});
afterEach(() => sb.cleanup());

/** browser_login of site `shop` on a page of `inputs`; its result or error text, and whether it failed. */
async function login(inputs: Input[], withTotp = false) {
  const store = memorySecretStore();
  await vaultAdd(
    "pin",
    "shop",
    { urls: [LOGIN], username: USERNAME, password: PASSWORD, ...(withTotp ? { totp: TOTP } : {}) },
    { env: sb.env, store },
  );
  vaultSetSubmit("pin", "confirm", { env: sb.env });
  const frame = frameOf(inputs);
  const page = { url: () => LOGIN, frames: () => [frame] };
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
              if (el.type !== "password") el.autocomplete = "off";
            });
        },
      },
      store,
    },
  };
  try {
    const result = await loginTool().handle(ctx as never, { site: "shop" });
    const text = result.content.map((c) => (c as { text?: string }).text ?? "").join("\n");
    return { text, error: result.isError === true };
  } catch (error) {
    return { text: String((error as Error).message), error: true };
  }
}

/** No input of `inputs` but `password` holds the password. */
function passwordOnlyIn(inputs: Input[], password?: Input): boolean {
  return inputs.every((i) => (i.value === PASSWORD) === (i === password));
}

describe("browser_login on fields known only by their autocomplete", () => {
  it("fills a username input of type text whose name does not say username", async () => {
    const username = knownByAutocomplete(LOGIN_SELECTORS.username, "username");
    const password = passwordInput();
    const { text, error } = await login([username, password]);
    expect(error, text).toBe(false);
    expect(text).toContain("Filled the username and password");
    expect(username.value === USERNAME, "the username input holds the username").toBe(true);
    expect(password.value === PASSWORD, "the password input holds the password").toBe(true);
    // The marking still happened: only the fill found the input by what it was when found.
    expect(username.autocomplete).toBe("off");
  });

  it("fills a one-time code input whose name does not say code", async () => {
    const code = knownByAutocomplete(LOGIN_SELECTORS.code, "one-time-code");
    const { text, error } = await login([code], true);
    expect(error, text).toBe(false);
    expect(text).toContain("Filled the one-time code");
    expect(code.value).toMatch(/^\d{6}$/);
  });
});

describe("browser_login on a page that changes its fields as they are filled", () => {
  it("fills each field where it is now, after the page adds one before them", async () => {
    const inputs: Input[] = [];
    const added = hiddenInput();
    const username = knownByAutocomplete(LOGIN_SELECTORS.username, "username");
    username.onFill = () => {
      if (!inputs.includes(added)) inputs.unshift(added);
    };
    const password = passwordInput();
    inputs.push(username, password);
    const { text, error } = await login(inputs);
    expect(error, text).toBe(false);
    expect(username.value === USERNAME, "the username input holds the username").toBe(true);
    expect(passwordOnlyIn([...inputs], password), "only the password input holds the password").toBe(true);
    expect(added.value).toBe("");
  });

  it("stops when the page replaces the password input, fills it nowhere and empties the username", async () => {
    const inputs: Input[] = [];
    const username = knownByAutocomplete(LOGIN_SELECTORS.username, "username");
    const password = passwordInput();
    const replacement = passwordInput();
    username.onFill = () => {
      if (inputs.includes(password)) inputs.splice(inputs.indexOf(password), 1, replacement);
    };
    inputs.push(username, password);
    const { text, error } = await login(inputs);
    expect(error).toBe(true);
    expect(text).toContain("the page removed or changed the password field");
    expect(text).toContain("the fields it had filled were emptied");
    expect(passwordOnlyIn([username, password, replacement]), "no input holds the password").toBe(true);
    expect(username.value).toBe("");
  });

  it("puts no password into the password input once the page turned it into a text input", async () => {
    const username = knownByAutocomplete(LOGIN_SELECTORS.username, "username");
    const password = passwordInput();
    username.onFill = () => {
      password.type = "text";
    };
    const { text, error } = await login([username, password]);
    expect(error).toBe(true);
    expect(text).toContain("the page removed or changed the password field");
    expect(passwordOnlyIn([username, password]), "no input holds the password").toBe(true);
    expect(username.value).toBe("");
  });

  it("fills nothing when a field it found cannot be held", async () => {
    const username = knownByAutocomplete(LOGIN_SELECTORS.username, "username");
    username.unreadable = true;
    const password = passwordInput();
    const { text, error } = await login([username, password]);
    expect(error).toBe(true);
    expect(text).toContain("the username field left the page as browser_login found it; nothing was filled");
    expect(username.value).toBe("");
    expect(password.value).toBe("");
  });
});
