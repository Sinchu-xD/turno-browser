import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addIdentity } from "../src/identities.js";
import { LOGIN_SELECTORS, loginTool } from "../src/login-tool.js";
import { Redactor } from "../src/redact.js";
import { vaultAdd, vaultSetSubmit } from "../src/vault.js";
import { memorySecretStore } from "./helpers/memory-secret-store.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * `browser_login` fills the fields it found, even once marking them changed the attributes it
 * found them by: the guard sets a text field's autocomplete off before the fill
 * (`VaultGuard.markFields`), and a username or one-time code input that only its autocomplete
 * names then matches no login selector. A stand-in page, without a browser; the sign-in form in a
 * real Chrome is in login-tool.test.ts.
 */

const LOGIN = "https://shop.example/login";
const USERNAME = "ada@example.com";
const PASSWORD = "Vault-pass-1";
const TOTP = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";

/** A stand-in input: which selectors it matches is read from its attributes at each query. */
interface Input {
  type: string;
  autocomplete: string;
  value: string;
  matches(selector: string): boolean;
}

const ALL_FIELDS = "input, select, textarea";

/** A text input that a login selector matches only while its autocomplete is `token`. */
function knownByAutocomplete(selector: string, token: string): Input {
  const input: Input = {
    type: "text",
    autocomplete: token,
    value: "",
    matches: (s) => s === ALL_FIELDS || (s === selector && input.autocomplete === token),
  };
  return input;
}

function passwordInput(): Input {
  return {
    type: "password",
    autocomplete: "current-password",
    value: "",
    matches: (s) => s === ALL_FIELDS || s === LOGIN_SELECTORS.password,
  };
}

/** A frame of `inputs`, whose locators find their inputs again at each call, as Playwright's do. */
function frameOf(inputs: Input[]) {
  type Handle = { input: Input; ownerFrame(): Promise<unknown>; dispose(): Promise<void> };
  const handles = new WeakSet<object>();
  const frame = {
    url: () => LOGIN,
    locator: (selector: string) => locator(() => inputs.filter((i) => i.matches(selector))),
  };
  const handleOf = (input: Input): Handle => {
    const h = { input, ownerFrame: async () => frame, dispose: async () => {} };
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
      fill: async (value: string) => {
        one().value = value;
      },
      evaluate: async (fn: (el: Input, arg: unknown) => unknown, arg?: unknown) => fn(one(), unwrap(arg)),
      evaluateAll: async (fn: (els: Input[], arg: unknown) => unknown, arg?: unknown) => fn(find(), unwrap(arg)),
      elementHandle: async () => (find()[0] ? handleOf(find()[0]!) : null),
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

/** browser_login of site `shop` on a page of `inputs`; its result text and whether it failed. */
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
  const result = await loginTool().handle(ctx as never, { site: "shop" });
  const text = result.content.map((c) => (c as { text?: string }).text ?? "").join("\n");
  return { text, error: result.isError === true };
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
