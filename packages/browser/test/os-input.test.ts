import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "patchright-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HumanInput, humanizeTools } from "../src/human-input.js";
import { OsPlayer, osInputEnabled, screenPoint } from "../src/os-input.js";
import { writeIdentitySettings } from "../src/settings.js";
import type { UpstreamTool } from "../src/upstream.js";
import { cli, fakeIo, real } from "./cli/helpers.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
});
afterEach(() => sb.cleanup());

it("only writes format 21 when osInput is set and lets the server override it", () => {
  expect(osInputEnabled(undefined, {})).toBe(false);
  const settings = writeIdentitySettings("work", { osInput: true }, sb.env);
  expect(settings.version).toBe(21);
  expect(osInputEnabled(settings, {})).toBe(true);
  expect(osInputEnabled(settings, { TURNO_BROWSER_OS_INPUT: "off" })).toBe(false);
  expect(osInputEnabled(undefined, { TURNO_BROWSER_OS_INPUT: "on" })).toBe(true);
  expect(writeIdentitySettings("work", { osInput: null }, sb.env).version).toBe(1);
});

it("sets, removes and validates the identity switch", async () => {
  const api = await real();
  api.addIdentity("work", sb.env);
  const set = (value: string) => cli(api).run("set", ["work", "--os-input", value], fakeIo(sb.env));
  await expect(set("bad")).rejects.toThrow(/--os-input/);
  await set("on");
  expect(api.checkIdentitySettings("work", sb.env).settings?.osInput).toBe(true);
  await set("off");
  expect(api.checkIdentitySettings("work", sb.env).settings?.osInput).toBeUndefined();
});

const metrics = {
  screenX: 20,
  screenY: 30,
  outerWidth: 1200,
  outerHeight: 850,
  innerWidth: 900,
  innerHeight: 760,
  devicePixelRatio: 2,
  offsetLeft: 5,
  offsetTop: 10,
  scale: 1,
};

it("maps CSS coordinates to screen pixels without counting a right panel as a left inset", () => {
  const point = { x: 42, y: 65 };
  expect(screenPoint(metrics, point)).toEqual({ x: 114, y: 350 });
  expect(screenPoint({ ...metrics, innerWidth: 1200 }, point)).toEqual({ x: 114, y: 350 });
});

const fake = `#!/usr/bin/env node
const fs = require("node:fs");
const dir = process.env.TURNO_INPUT_LOCK_DIR;
const mode = fs.readFileSync(dir + "/mode", "utf8");
require("node:readline").createInterface({input: process.stdin}).on("line", line => {
  const {id, op, events} = JSON.parse(line);
  fs.appendFileSync(dir + "/requests", line + "\\n");
  if (op === "post" && mode === "once") {
    fs.writeFileSync(dir + "/mode", "");
    process.exit(1);
  }
  if (op === "post" && mode === "exit") process.exit(1);
  if (op === "hello" && mode === "hello-once") {
    fs.writeFileSync(dir + "/mode", "");
    process.exit(1);
  }
  if (op === "post" && mode.startsWith("INPUT_"))
    return console.log(JSON.stringify({id, ok:false, code:mode, message:"test error"}));
  const result = op === "hello"
    ? { platform:"linux", display:mode === "wrong" ? "record" : process.env.DISPLAY }
    : { posted:events?.length };
  if (process.env.XAUTHORITY !== dir + "/auth") process.exit(2);
  console.log(JSON.stringify({id, ok:true, result}));
});
`;

function setup(mode = "") {
  const path = sb.write("helper", fake, 0o755);
  sb.write("mode", mode);
  const requests = () =>
    readFileSync(join(sb.home, "requests"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  const bounds = { left: 20, top: 30, width: 1200, height: 850 };
  const send = vi.fn(async (op: string, args: { expression?: string }) => {
    if (op === "Browser.getWindowForTarget") return { bounds };
    if (op === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
    if (op === "Page.createIsolatedWorld") return { executionContextId: 1 };
    if (op === "Runtime.evaluate")
      return { result: { value: args.expression?.includes("screenX") ? metrics : { x: 453, y: 378 } } };
    throw Error(op);
  });
  const keyboard = { press: vi.fn(), insertText: vi.fn() };
  const mouse = { click: vi.fn(), move: vi.fn(), wheel: vi.fn() };
  const page = {
    keyboard,
    mouse,
    once: vi.fn(),
    bringToFront: vi.fn(),
    url: () => "about:blank",
    viewportSize: () => ({ width: 900, height: 760 }),
    context: () => ({ newCDPSession: async () => ({ send, detach: vi.fn(async () => {}) }) }),
  } as unknown as Page;
  const log = vi.fn();
  const takenOver = vi.fn();
  const player = new OsPlayer(page, {
    display: { display: ":42", xauthority: join(sb.home, "auth") },
    helper: () => ({ state: "ok", target: "linux-x64", path, version: "1", sha256: "test" }),
    log,
    takenOver,
  });
  const input = new HumanInput({ level: "light", seed: 1 }, { player: () => player, sleep: async () => {} });
  const view = input.wrapTab({ page }).page;
  return { player, view, requests, keyboard, mouse, takenOver, log, bounds, send, input, page };
}

describe.skipIf(process.platform === "win32")("turno-input", () => {
  it("calibrates once per window geometry and plays the path, button, wheel and keys", async () => {
    const { player, view, requests, mouse, keyboard, send, bounds } = setup();
    try {
      await view.mouse.click(42, 65, { delay: 32 });
      await view.mouse.move(55, 70);
      const calibrations = () =>
        send.mock.calls.filter(
          ([op, args]) => op === "Runtime.evaluate" && args.expression?.includes("addEventListener"),
        ).length;
      expect(calibrations()).toBe(1);
      bounds.left++;
      await view.mouse.move(57, 72);
      bounds.width++;
      await view.mouse.move(59, 74);
      expect(calibrations()).toBe(3);
      await view.mouse.wheel(100, -200);
      await view.mouse.wheel(0, 30);
      await view.keyboard.press("Enter", { delay: 24 });
      await view.keyboard.type("A");
      await view.keyboard.press("ControlOrMeta+a");
      expect(keyboard.press).toHaveBeenCalledExactlyOnceWith("ControlOrMeta+a", expect.anything());
      expect(mouse.click).not.toHaveBeenCalled();
    } finally {
      await player.close();
    }
    const rows = requests();
    expect(rows[0].op).toBe("hello");
    expect(rows.at(-1).op).toBe("releaseAll");
    const posts = rows.filter((r) => r.op === "post");
    expect(posts.every((r) => Number.isInteger(r.waitMs))).toBe(true);
    const events = posts.flatMap((r) => r.events);
    expect(events).toContainEqual({ type: "move", x: 108, y: 354 });
    expect(events).toContainEqual({ type: "wheel", dx: 1, dy: -2 });
    expect(events).toContainEqual({ type: "wheel", dx: 0, dy: 1 });
    expect(events).toContainEqual({ type: "char", ch: "A" });
    expect(posts.map((r) => r.events)).toContainEqual([
      { type: "key", key: "Enter", down: true },
      { type: "sleep", ms: 24 },
      { type: "key", key: "Enter", down: false },
    ]);
    expect(
      events.slice(
        events.findIndex((e) => e.type === "down"),
        events.findIndex((e) => e.type === "up") + 1,
      ),
    ).toEqual([
      { type: "down", button: "left" },
      { type: "sleep", ms: 32 },
      { type: "up", button: "left" },
    ]);
  });

  it("commits just the untypable character through CDP", async () => {
    const { player, view, keyboard } = setup("INPUT_UNTYPABLE");
    try {
      await view.keyboard.type("é");
    } finally {
      await player.close();
    }
    expect(keyboard.insertText).toHaveBeenCalledExactlyOnceWith("é");
  });

  it.each(["INPUT_BUSY", "INPUT_REFUSED", "INPUT_HELPER", "INPUT_TAKEN_OVER"])(
    "propagates %s without a second action",
    async (code) => {
      const { player, view, keyboard, takenOver } = setup(code);
      try {
        await expect(view.keyboard.type("abc")).rejects.toMatchObject({ code });
      } finally {
        await player.close();
      }
      expect(takenOver).toHaveBeenCalledTimes(code === "INPUT_TAKEN_OVER" ? 1 : 0);
      expect(keyboard.press).not.toHaveBeenCalled();
    },
  );

  it("does not retry a locator click when a person takes over during the path", async () => {
    const { player, mouse, input, page, takenOver } = setup("INPUT_TAKEN_OVER");
    const locator = {
      click: vi.fn(),
      scrollIntoViewIfNeeded: vi.fn(),
      boundingBox: async () => ({ x: 20, y: 40, width: 100, height: 30 }),
    };
    try {
      await expect(input.wrapLocator(locator as unknown as Locator, page).click()).rejects.toMatchObject({
        code: "INPUT_TAKEN_OVER",
      });
    } finally {
      await player.close();
    }
    expect(locator.click).not.toHaveBeenCalled();
    expect(mouse.click).not.toHaveBeenCalled();
    expect(takenOver).toHaveBeenCalledOnce();
  });

  it("refuses another backend before posting", async () => {
    const { player, view, requests } = setup("wrong");
    try {
      await expect(view.keyboard.type("a")).rejects.toMatchObject({ code: "INPUT_REFUSED" });
    } finally {
      await player.close();
    }
    expect(requests().some((r) => r.op === "post")).toBe(false);
  });

  it("fails the input a helper exited during, without playing it again, and keeps the page on X11", async () => {
    const { player, view, requests, keyboard, log } = setup("once");
    try {
      await expect(view.keyboard.type("a")).rejects.toMatchObject({ code: "INPUT_HELPER" });
      await view.keyboard.type("b");
    } finally {
      await player.close();
    }
    expect(requests().map((r) => r.op)).toEqual(["hello", "watch", "post", "hello", "watch", "post", "releaseAll"]);
    expect(
      requests()
        .filter((r) => r.op === "post")
        .map((r) => r.events[0].ch),
    ).toEqual(["a", "b"]);
    expect(keyboard.press).not.toHaveBeenCalled();
    expect(keyboard.insertText).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it("starts a new helper when one exits before any input", async () => {
    const { player, view, requests, keyboard } = setup("hello-once");
    try {
      await view.keyboard.type("a");
    } finally {
      await player.close();
    }
    expect(requests().map((r) => r.op)).toEqual(["hello", "hello", "watch", "post", "releaseAll"]);
    expect(keyboard.press).not.toHaveBeenCalled();
  });

  it("keeps overlapping input tools from moving focus between posts", async () => {
    const { input, player } = setup();
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    const tool = { schema: { name: "browser_type" }, handle: (_ctx: object) => promise };
    const [wrapped] = humanizeTools([tool as unknown as UpstreamTool], input) as unknown as [typeof tool];
    const first = wrapped.handle({});
    try {
      await expect(wrapped.handle({})).rejects.toMatchObject({ code: "INPUT_BUSY" });
    } finally {
      resolve();
      await first;
      await player.close();
    }
    await wrapped.handle({});
  });

  it("restarts once, then logs once and keeps the page on CDP", async () => {
    const { player, view, requests, keyboard, log } = setup("exit");
    try {
      await expect(view.keyboard.type("a")).rejects.toMatchObject({ code: "INPUT_HELPER" });
      await expect(view.keyboard.type("b")).rejects.toMatchObject({ code: "INPUT_HELPER" });
      await view.keyboard.type("c");
    } finally {
      await player.close();
    }
    expect(requests().filter((r) => r.op === "hello")).toHaveLength(2);
    expect(keyboard.press.mock.calls.map((c) => c[0])).toEqual(["c"]);
    expect(log).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/exited.*CDP/));
  });
});
