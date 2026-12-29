import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Locator, Page } from "patchright-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AgentCursor, CursorInput } from "../src/agent-cursor.js";
import { HumanInput, humanizeTools, withHumanizeLevel } from "../src/human-input.js";
import { displayAction } from "../src/input-player.js";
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

it("reads the CLI boolean spellings without silently disabling a setting", () => {
  const settings = writeIdentitySettings("work", { osInput: true }, sb.env);
  for (const value of ["ON", " True ", "1", "YES"])
    expect(osInputEnabled(undefined, { TURNO_BROWSER_OS_INPUT: value })).toBe(true);
  for (const value of ["OFF", "fALse", "0", "NO"])
    expect(osInputEnabled(settings, { TURNO_BROWSER_OS_INPUT: value })).toBe(false);
  expect(osInputEnabled(settings, { TURNO_BROWSER_OS_INPUT: "unknown" })).toBe(true);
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
  width: 890,
  height: 740,
};

it("maps CSS coordinates to screen pixels without counting a right panel as a left inset", () => {
  const point = { x: 42, y: 65 };
  expect(screenPoint(metrics, point)).toEqual({ x: 114, y: 350 });
  expect(screenPoint({ ...metrics, innerWidth: 1200 }, point)).toEqual({ x: 114, y: 350 });
});

const fake = `#!/usr/bin/env node
const fs = require("node:fs");
const reply = require(${JSON.stringify(fileURLToPath(new URL("./fixtures/os-input-reply.cjs", import.meta.url)))});
const dir = process.env.TURNO_INPUT_LOCK_DIR;
const mode = fs.readFileSync(dir + "/mode", "utf8");
require("node:readline").createInterface({input: process.stdin}).on("line", line => {
  const {id, op, events} = JSON.parse(line);
  fs.appendFileSync(dir + "/requests", line + "\\n");
  if (op === "recover" && mode === "refuse-recover")
    return console.log(JSON.stringify({id, ok:false, code:"INPUT_REFUSED"}));
  if (op === "recover" && mode === "die-recover") process.exit(1);
  if (op === "post" && events.some(e=>e.type==="up") && fs.existsSync(dir+"/refuseUp"))
    return console.log(JSON.stringify({id, ok:false, code:"INPUT_REFUSED"}));
  const fault = op === "post" && ["killPost","takeOver","exitPost","timeoutPost"].find(f=>fs.existsSync(dir+"/"+f));
  if (fault) fs.unlinkSync(dir+"/"+fault);
  if (op === "post" && mode === "refuse-recover") process.exit(1);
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
  if (process.env.XAUTHORITY !== dir + "/auth") process.exit(2);
  const down = op === "post" && events.some(e=>e.type==="down");
  const person = () => console.log(JSON.stringify({event:"user-input", kind:"mouse", at:Date.now()}));
  if (down && mode === "person-post") person();
  reply({id, op, events}, mode === "wrong" ? "record" : process.env.DISPLAY, fault,
    message => console.log(JSON.stringify(message)), () => process.exit(1));
  if (down && mode === "person-held") setTimeout(()=>{person();person();},20);
  if (op === "post" && mode === "kill-held" && events.some(e=>e.type==="down"))
    setTimeout(()=>console.log(JSON.stringify({event:"kill"})),20);
  if (op === "post" && mode === "exit-held" && events.some(e=>e.type==="down")) {
    fs.writeFileSync(dir + "/mode", "");
    setTimeout(()=>process.exit(1),20);
  }
});
`;

function setup(mode = "", display = { display: ":42", xauthority: join(sb.home, "auth") }) {
  const path = sb.write("helper", fake, 0o755);
  sb.write("mode", mode);
  const requests = () =>
    readFileSync(join(sb.home, "requests"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  const bounds = { left: 20, top: 30, width: 1200, height: 850 };
  const frame = { id: "main", loaderId: "first" };
  const send = vi.fn(async (op: string, args: { expression?: string }) => {
    if (op === "Browser.getWindowForTarget") return { bounds };
    if (op === "Page.getFrameTree") return { frameTree: { frame } };
    if (op === "Page.createIsolatedWorld") return { executionContextId: 1 };
    if (op === "Runtime.evaluate" && args.expression?.includes("elementFromPoint")) {
      const document = {
        elementFromPoint: (x: number, y: number) => ({
          tagName: mode === "frame" && x > 350 && x < 550 && y > 280 && y < 480 ? "IFRAME" : "DIV",
        }),
      };
      return { result: { value: runInNewContext(args.expression, { document, ...metrics, visualViewport: metrics }) } };
    }
    if (op === "Runtime.evaluate") {
      if (args.expression?.includes("screenX")) return { result: { value: metrics } };
      const probe = requests().at(-1).events[0];
      // Simulate the same frame offset for any probe selected by the player.
      const seen = { x: (probe.x - 40) / 2 + 5 + 3, y: (probe.y - 240) / 2 + 10 - 2 };
      return { result: { value: mode === "miss" ? null : seen } };
    }
    throw Error(op);
  });
  const keyboard = { press: vi.fn(), insertText: vi.fn() };
  const mouse = { down: vi.fn(), up: vi.fn(), click: vi.fn(), move: vi.fn(), wheel: vi.fn() };
  const page = {
    keyboard,
    mouse,
    once: vi.fn(),
    bringToFront: vi.fn(),
    url: () => "about:blank",
    viewportSize: () => (mode === "viewport" ? null : { width: 900, height: 760 }),
    evaluate: () => new Promise<never>(() => {}),
    context: () => ({ newCDPSession: async () => ({ send, detach: vi.fn(async () => {}) }) }),
  } as unknown as Page;
  const dialog = vi.fn(() => false);
  const log = vi.fn();
  const takenOver = vi.fn();
  const player = new OsPlayer(page, {
    display,
    dialog,
    helper: () => ({ state: "ok", target: "linux-x64", path, version: "1", sha256: "test" }),
    log,
    takenOver,
  });
  const input = new HumanInput({ level: "light", seed: 1 }, { player: () => player, sleep: async () => {} });
  const view = input.wrapTab({ page }).page;
  return { player, view, requests, keyboard, mouse, takenOver, log, bounds, send, input, page, frame, dialog };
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
    expect(events).toContainEqual({ type: "char", ch: "A", holdMs: expect.any(Number) });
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
    expect(requests().map((r) => r.op)).toEqual([
      "hello",
      "watch",
      "post",
      "hello",
      "recover",
      "watch",
      "post",
      "releaseAll",
    ]);
    expect(
      requests()
        .filter((r) => r.op === "post")
        .map((r) => r.events[0].ch),
    ).toEqual(["a", "b"]);
    expect(keyboard.press).not.toHaveBeenCalled();
    expect(keyboard.insertText).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it("recovers held input before a different tab uses the same display", async () => {
    const display = { display: ":42", xauthority: join(sb.home, "auth") };
    const first = setup("once", display);
    try {
      await expect(first.view.keyboard.type("a")).rejects.toMatchObject({ code: "INPUT_HELPER" });
      const next = setup("", display);
      try {
        await next.view.keyboard.type("b");
      } finally {
        await next.player.close();
      }
      expect(next.requests().map((r) => r.op)).toEqual([
        "hello",
        "watch",
        "post",
        "hello",
        "recover",
        "watch",
        "hello",
        "watch",
        "post",
        "releaseAll",
      ]);
    } finally {
      await first.player.close();
    }
  });

  it("releases the drag button if a move leaves the visible area", async () => {
    const { player, requests } = setup();
    try {
      await player.prepare();
      await player.move(60, 70);
      await player.down();
      await expect(player.move(60, -1)).rejects.toMatchObject({ code: "INPUT_REFUSED" });
      expect(requests().at(-1).op).toBe("releaseAll");
    } finally {
      await player.close();
    }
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

  it.each(["hover", "click", "dblclick", "dragTo", "setChecked", "fallback"] as const)(
    "follows Playwright's locator point after %s across a drag and wheel",
    async (action) => {
      const { page, player, mouse, requests } = setup();
      const input = new HumanInput({ level: "auto", seed: 1 }, { player: () => player, sleep: async () => {} });
      const view = input.wrapTab({ page }).page;
      const locator = {
        hover: vi.fn(),
        click: vi.fn(),
        dblclick: vi.fn(),
        dragTo: vi.fn(),
        setChecked: vi.fn(),
        count: async () => 1,
        scrollIntoViewIfNeeded: vi.fn(),
        boundingBox: async () => (action === "fallback" ? null : { x: 400, y: 300, width: 50, height: 20 }),
      };
      const target = input.wrapLocator(locator as unknown as Locator, page);
      try {
        await input.play(() => view.mouse.click(100, 100));
        const count = requests().length;
        if (action === "hover") await target.hover();
        else if (action === "fallback") await target.click();
        else
          await withHumanizeLevel("off", async () => {
            if (action === "dragTo") await target.dragTo(target);
            else if (action === "setChecked") await target.setChecked(true);
            else await target[action]();
          });
        expect(locator[action === "fallback" ? "click" : action]).toHaveBeenCalledOnce();
        await withHumanizeLevel("light", () => view.mouse.wheel(0, 120));
        await input.play(() => view.mouse.down());
        await input.play(() => view.mouse.move(450, 310));
        await input.play(() => view.mouse.up());
        expect(mouse.wheel).toHaveBeenCalledExactlyOnceWith(0, 120);
        expect(mouse.down).toHaveBeenCalledOnce();
        expect(mouse.move).toHaveBeenCalledExactlyOnceWith(450, 310, undefined);
        expect(mouse.up).toHaveBeenCalledOnce();
        expect(requests()).toHaveLength(count);
      } finally {
        await player.close();
      }
    },
  );

  it("places an auto wheel at the preceding native click without changing its delta", async () => {
    const { page, player, mouse } = setup();
    const input = new HumanInput({ level: "auto", seed: 1 }, { player: () => player, sleep: async () => {} });
    const view = input.wrapTab({ page }).page;
    try {
      await input.play(() => view.mouse.click(100, 100));
      await input.play(() => view.mouse.wheel(3, 300));
      expect(mouse.move).toHaveBeenCalledExactlyOnceWith(100, 100);
      expect(mouse.move).toHaveBeenCalledBefore(mouse.wheel);
      expect(mouse.wheel).toHaveBeenCalledExactlyOnceWith(3, 300);
    } finally {
      await player.close();
    }
  });

  it("checks an opener's popup dialog while typing through the agent cursor", async () => {
    const { page, player, requests, dialog } = setup();
    const popup = {} as Page;
    const openerOf = new WeakMap([[popup, page]]);
    const alerts = new WeakSet<Page>();
    const cursor = new CursorInput({ draws: () => false } as unknown as AgentCursor, true);
    let sleeps = 0;
    const input = new HumanInput(
      { level: "light", seed: 1 },
      {
        player: (target) => {
          dialog.mockImplementation(() => alerts.has(popup) && openerOf.get(popup) === target);
          return player;
        },
        sleep: async () => {
          if (++sleeps === 2) alerts.add(popup);
        },
      },
    );
    const view = input.wrapTab(cursor.wrapTab({ page })).page;
    try {
      await expect(input.play(() => view.keyboard.type("abc"))).rejects.toMatchObject({ code: "INPUT_REFUSED" });
      expect(
        requests()
          .filter((r) => r.op === "post")
          .map((r) => r.events[0].ch),
      ).toEqual(["a"]);
    } finally {
      await player.close();
    }
  });

  it("shares the page player between cursor moves and stock button tools", async () => {
    const { page, player, mouse } = setup();
    const make = vi.fn((_page: Page) => player);
    const cursor = new CursorInput({ draws: () => false } as unknown as AgentCursor, true);
    const input = new HumanInput({ level: "auto", seed: 1 }, { player: make, sleep: async () => {} });
    const view = input.wrapTab(cursor.wrapTab({ page })).page;
    const raw = input.wrapTab({ page }).page;
    try {
      await withHumanizeLevel("light", () => view.mouse.move(120, 80));
      await raw.mouse.down();
      await raw.mouse.up();
      expect(make).toHaveBeenCalledTimes(1);
      expect(make.mock.calls[0]?.[0]).toBe(page);
      expect(mouse.down).not.toHaveBeenCalled();
    } finally {
      await player.close();
    }
  });

  it("focuses the target before each character of an insertion", async () => {
    const { page, player, requests } = setup();
    const posted: number[] = [];
    vi.mocked(page.bringToFront).mockImplementation(async () => {
      posted.push(posted.length ? requests().filter((r) => r.op === "post").length : 0);
    });
    try {
      await player.insertText("aéz");
      expect(posted).toEqual([0, 1, 2]);
    } finally {
      await player.close();
    }
  });

  it.each(["move", "up"] as const)("reports a lost drag before the next %s when the helper exits", async (first) => {
    const { player, view, requests } = setup("exit-held");
    try {
      await view.mouse.move(90, 80);
      await view.mouse.down();
      await expect.poll(() => player.dragging).toBe(false);
      const count = requests().filter((r) => r.op === "post").length;
      const move = () => view.mouse.move(120, 90);
      const up = () => view.mouse.up();
      await expect(first === "move" ? move() : up()).rejects.toMatchObject({
        code: "INPUT_REFUSED",
        message: expect.stringMatching(/exited.*Start a new drag/),
      });
      expect(requests().filter((r) => r.op === "post")).toHaveLength(count);
      expect(requests().filter((r) => r.op === "recover")).toHaveLength(1);
      if (first === "move") await up();
      await view.mouse.move(130, 100);
      await view.mouse.down();
      await view.mouse.up();
      expect(requests().filter((r) => r.op === "recover")).toHaveLength(1);
    } finally {
      await player.close();
    }
  });

  it.each(["exitPost", "timeoutPost"])("preserves the release notice after a drag post fails (%s)", async (fault) => {
    const { player, view, requests, takenOver } = setup();
    try {
      await view.mouse.move(90, 80);
      await view.mouse.down();
      sb.write(fault, "1");
      await expect(view.mouse.move(120, 90)).rejects.toMatchObject({ code: "INPUT_HELPER" });
      expect(player.dragging).toBe(false);
      expect(requests().filter((r) => r.op === "recover")).toHaveLength(1);
      const count = requests().length;
      await expect(view.mouse.move(130, 100)).rejects.toMatchObject({
        code: "INPUT_REFUSED",
        message: expect.stringMatching(/released when turno-input exited.*Start a new drag/),
      });
      expect(requests()).toHaveLength(count);
      expect(takenOver).not.toHaveBeenCalled();
    } finally {
      await player.close();
    }
  });

  it("lets a new press replace a lost drag at the last point", async () => {
    const { player, view, requests } = setup("exit-held");
    try {
      await view.mouse.move(90, 80);
      await view.mouse.down();
      await expect.poll(() => player.dragging).toBe(false);
      await view.mouse.down();
      await view.mouse.up();
      expect(requests().filter((r) => r.op === "recover")).toHaveLength(1);
      expect(
        requests()
          .filter((r) => r.op === "post")
          .slice(-2)
          .flatMap((r) => r.events),
      ).toEqual([
        { type: "move", x: 204, y: 384 },
        { type: "down", button: "left" },
        { type: "up", button: "left" },
      ]);
    } finally {
      await player.close();
    }
  });

  it.each(["exit-held", "person-held"])("stops a locator drag during its pause (%s)", async (mode) => {
    const { player, page, requests, takenOver } = setup(mode);
    const input = new HumanInput(
      { level: "light", seed: 1 },
      {
        player: () => player,
        sleep: async () => {
          if (player.dragging) await expect.poll(() => player.dragging).toBe(false);
        },
      },
    );
    const locator = {
      scrollIntoViewIfNeeded: vi.fn(),
      boundingBox: async () => ({ x: 50, y: 70, width: 80, height: 30 }),
    } as unknown as Locator;
    const target = { boundingBox: async () => ({ x: 350, y: 260, width: 80, height: 30 }) } as unknown as Locator;
    try {
      const drag = input.wrapLocator(locator, page).dragTo(target);
      if (mode === "person-held") {
        await expect(drag).rejects.toMatchObject({ code: "INPUT_TAKEN_OVER" });
        expect(takenOver).toHaveBeenCalledExactlyOnceWith(page);
      } else {
        await expect(drag).rejects.toMatchObject({
          code: "INPUT_REFUSED",
          message: expect.stringContaining("Start a new drag"),
        });
        expect(requests().filter((r) => r.op === "recover")).toHaveLength(1);
      }
      expect(
        requests()
          .filter((r) => r.op === "post")
          .at(-1)
          .events.at(-1).type,
      ).toBe("down");
    } finally {
      await player.close();
    }
  });

  it("keeps an auto drag on the transport of its starting move", async () => {
    const { page, player, mouse } = setup();
    const human = new HumanInput({ level: "auto" }, { player: () => player });
    const view = human.wrapTab({ page }).page;
    try {
      await view.mouse.move(70, 80);
      await view.mouse.down();
      await view.mouse.move(90, 110);
      await view.mouse.up();
      expect(mouse.move).toHaveBeenCalledTimes(2);
      expect(mouse.down).toHaveBeenCalledOnce();
      expect(mouse.up).toHaveBeenCalledOnce();
    } finally {
      await player.close();
    }
  });

  it("keeps a curved path inside the top edge and lands on the original target", async () => {
    const { player, page, requests } = setup();
    const input = new HumanInput({ level: "light", seed: 2 }, { player: () => player, sleep: async () => {} });
    const view = input.wrapTab({ page }).page;
    try {
      await view.mouse.move(230, 20);
      await view.mouse.move(830, 20);
      await view.mouse.click(230, 20);
      const moves = requests()
        .flatMap((r) => r.events ?? [])
        .filter((e) => e.type === "move");
      expect(Math.min(...moves.map((e) => e.y))).toBe(244);
      expect(moves.at(-1)).toEqual({ type: "move", x: 484, y: 264 });
    } finally {
      await player.close();
    }
  });

  it("keeps intermediate steps on screen when the viewport is taller than Xvfb", async () => {
    const { player, view, requests } = setup();
    try {
      await view.mouse.move(230, 420);
      await view.mouse.move(830, 420);
      await view.mouse.move(230, 420);
      const moves = requests()
        .flatMap((r) => r.events ?? [])
        .filter((e) => e.type === "move");
      expect(Math.max(...moves.map((e) => e.y))).toBe(1079);
      expect(moves.at(-1)).toEqual({ type: "move", x: 484, y: 1064 });
    } finally {
      await player.close();
    }
  });

  it.each(["down", "up", "wheel"] as const)(
    "restores the native point before a %s that starts on CDP",
    async (step) => {
      const { player, mouse } = setup();
      try {
        await player.prepare();
        await player.move(60, 70);
        await displayAction.run({ cdp: true, timeout: 5000, pending: new Set() }, async () => {
          if (step === "wheel") await player.wheel(0, 120);
          else await player[step]();
        });
        expect(mouse.move).toHaveBeenCalledExactlyOnceWith(60, 70);
        expect(mouse.move).toHaveBeenCalledBefore(mouse[step]);
      } finally {
        await player.close();
      }
    },
  );

  it("keeps a locator drag error when releasing the button fails", async () => {
    const { player, page, input } = setup();
    const failure = Error("target disappeared");
    const from = {
      scrollIntoViewIfNeeded: vi.fn(),
      boundingBox: async () => ({ x: 30, y: 45, width: 100, height: 30 }),
    } as unknown as Locator;
    const to = { boundingBox: vi.fn().mockRejectedValue(failure) } as unknown as Locator;
    try {
      sb.write("refuseUp", "1");
      const release = vi.spyOn(player, "releaseDrag").mockRejectedValueOnce(Error("release failed"));
      await expect(input.wrapLocator(from, page).dragTo(to)).rejects.toBe(failure);
      expect(release).toHaveBeenCalledOnce();
    } finally {
      await player.close();
    }
  });

  it("releases a locator drag if the call aborts in the pause after down", async () => {
    const { player, page, requests } = setup();
    const controller = new AbortController();
    const input = new HumanInput(
      { level: "light", seed: 1 },
      {
        player: () => player,
        sleep: async () => {
          if (player.dragging) controller.abort();
        },
      },
    );
    const from = {
      scrollIntoViewIfNeeded: vi.fn(),
      boundingBox: async () => ({ x: 30, y: 45, width: 100, height: 30 }),
    } as unknown as Locator;
    const to = { boundingBox: async () => ({ x: 300, y: 140, width: 100, height: 40 }) } as unknown as Locator;
    try {
      const locator = input.wrapLocator(from, page);
      await expect(input.play(() => locator.dragTo(to), controller.signal)).rejects.toThrow(/cancelled/);
      expect(requests().at(-1).op).toBe("releaseAll");
      expect(player.dragging).toBe(false);
    } finally {
      await player.close();
    }
  });

  it.each(["dialog", "refused", "move"] as const)("clears a wrapped drag after a %s interruption", async (kind) => {
    const display = { display: ":42", xauthority: join(sb.home, "auth") };
    const a = setup("", display);
    const b = setup("", display);
    try {
      await a.view.mouse.move(60, 70);
      await a.view.mouse.down();
      if (kind === "refused") sb.write("refuseUp", "1");
      else a.dialog.mockReturnValue(true);
      const action = kind === "move" ? a.view.mouse.move(90, 100) : a.view.mouse.up();
      await expect(action).rejects.toMatchObject({ code: "INPUT_REFUSED" });
      expect(a.requests().at(-1).op).toBe("releaseAll");
      expect(a.player.dragging).toBe(false);
      await b.player.prepare();
      a.dialog.mockReturnValue(false);
      await withHumanizeLevel("off", () => a.view.mouse.move(55, 65));
      expect(a.mouse.move).toHaveBeenCalledOnce();
    } finally {
      await a.player.close();
      await b.player.close();
    }
  });

  it.each(["hover", "click", "dblclick", "setChecked", "dragTo", "selectOption"] as const)(
    "refuses locator %s during a native drag without changing the button owner",
    async (method) => {
      const { player, page, view, input, requests, mouse } = setup();
      const locator = {
        [method]: vi.fn(),
        scrollIntoViewIfNeeded: vi.fn(),
        boundingBox: async () => ({ x: 300, y: 300, width: 80, height: 30 }),
      };
      const target = input.wrapLocator(locator as unknown as Locator, page);
      try {
        await view.mouse.move(100, 100);
        await view.mouse.down();
        const action =
          method === "setChecked"
            ? target.setChecked(true)
            : method === "dragTo"
              ? target.dragTo(target)
              : method === "selectOption"
                ? target.selectOption("first")
                : target[method]();
        await expect(action).rejects.toMatchObject({
          code: "INPUT_REFUSED",
          message: expect.stringMatching(/release.*button/i),
        });
        expect(locator[method]).not.toHaveBeenCalled();
        expect(player.dragging).toBe(true);
        await withHumanizeLevel("off", () => view.mouse.move(340, 315));
        await view.mouse.up();
        expect(mouse.up).not.toHaveBeenCalled();
        expect(mouse.move).not.toHaveBeenCalled();
        expect(requests().at(-1).events).toEqual([{ type: "up", button: "left" }]);
        expect(player.dragging).toBe(false);
      } finally {
        await player.close();
      }
    },
  );

  it.each(["move", "up"] as const)(
    "releases immediately and pauses on %s after a person intervenes between tools",
    async (step) => {
      const { player, view, requests, takenOver, page } = setup("person-held");
      try {
        await view.mouse.move(100, 100);
        await view.mouse.down();
        await expect.poll(() => player.dragging).toBe(false);
        expect(requests().filter((r) => r.op === "releaseAll")).toHaveLength(1);
        const count = requests().length;
        await expect(step === "move" ? view.mouse.move(120, 110) : view.mouse.up()).rejects.toMatchObject({
          code: "INPUT_TAKEN_OVER",
        });
        await view.mouse.up();
        expect(requests()).toHaveLength(count);
        await view.mouse.move(110, 110);
        expect(takenOver).toHaveBeenCalledExactlyOnceWith(page);
      } finally {
        await player.close();
      }
    },
  );

  it("releases a newly pressed button if a person's input precedes the post reply", async () => {
    const { player, view, requests, takenOver } = setup("person-post");
    try {
      await view.mouse.move(100, 100);
      await expect(view.mouse.down()).rejects.toMatchObject({ code: "INPUT_TAKEN_OVER" });
      expect(player.dragging).toBe(false);
      expect(requests().at(-1).op).toBe("releaseAll");
      expect(takenOver).toHaveBeenCalledOnce();
    } finally {
      await player.close();
    }
  });

  it.each(["move", "wheel"] as const)("pauses when a person takes over between drag steps during %s", async (step) => {
    const { player, page, requests, takenOver } = setup("person-held");
    const input = new HumanInput(
      { level: "light", seed: 1 },
      {
        player: () => player,
        now: () => 0,
        sleep: async () => {
          if (player.dragging) await expect.poll(() => player.dragging).toBe(false);
        },
      },
    );
    const view = input.wrapTab({ page }).page;
    try {
      await view.mouse.move(100, 100);
      await view.mouse.down();
      const action =
        step === "move" ? view.mouse.move(480, 340) : withHumanizeLevel("full", () => view.mouse.wheel(0, 720));
      await expect(action).rejects.toMatchObject({ code: "INPUT_TAKEN_OVER" });
      expect(takenOver).toHaveBeenCalledExactlyOnceWith(page);
      expect(requests().at(-1).op).toBe("releaseAll");
      await view.mouse.move(160, 130);
    } finally {
      await player.close();
    }
  });

  it("reports a takeover during drag focus only once", async () => {
    const { player, view, page, takenOver } = setup("person-held");
    try {
      await view.mouse.move(100, 100);
      await view.mouse.down();
      vi.mocked(page.bringToFront).mockImplementationOnce(async () => {
        await expect.poll(() => player.dragging).toBe(false);
      });
      await expect(view.mouse.move(480, 340)).rejects.toMatchObject({ code: "INPUT_TAKEN_OVER" });
      expect(takenOver).toHaveBeenCalledExactlyOnceWith(page);
      await view.mouse.move(160, 130);
    } finally {
      await player.close();
    }
  });

  it("keeps an unreported drag loss across a wheel step", async () => {
    const { player, view, requests } = setup("kill-held");
    try {
      await view.mouse.move(100, 100);
      await view.mouse.down();
      await expect.poll(() => player.dragging).toBe(false);
      await view.mouse.wheel(0, 120);
      const count = requests().length;
      await expect(view.mouse.up()).rejects.toThrow(/released after double Escape/);
      expect(requests()).toHaveLength(count);
      await view.mouse.move(160, 130);
    } finally {
      await player.close();
    }
  });

  it.each(["click", "off click", "hover", "box"] as const)(
    "forgets a previous drag loss after a new %s",
    async (action) => {
      const { player, view, page, input } = setup("kill-held");
      try {
        await view.mouse.move(100, 100);
        await view.mouse.down();
        await expect.poll(() => player.dragging).toBe(false);
        if (action === "click") await view.mouse.click(150, 120);
        else if (action === "off click") await withHumanizeLevel("off", () => view.mouse.click(150, 120));
        else if (action === "hover")
          await withHumanizeLevel("off", () =>
            input.wrapLocator({ hover: vi.fn() } as unknown as Locator, page).hover(),
          );
        else await input.clickIn(page, { x: 50, y: 50, width: 90, height: 40 });
        await view.mouse.move(160, 130);
      } finally {
        await player.close();
      }
    },
  );

  it.each(["dialog", "cdp", "focus", "key", "down", "click"] as const)(
    "releases a drag on a %s failure before posting",
    async (kind) => {
      const { player, view, page, dialog, requests } = setup();
      try {
        await view.mouse.move(100, 100);
        await view.mouse.down();
        if (kind === "focus") vi.mocked(page.bringToFront).mockImplementationOnce(() => new Promise<void>(() => {}));
        else if (kind !== "cdp") dialog.mockReturnValue(true);
        const action = displayAction.run({ cdp: kind === "cdp", timeout: 30, pending: new Set() }, () => {
          if (kind === "down") return view.mouse.down({ button: "right" });
          if (kind === "key") return player.press("a");
          if (kind === "click") return withHumanizeLevel("off", () => view.mouse.click(150, 120));
          return view.mouse.wheel(0, 120);
        });
        await expect(action).rejects.toThrow(kind === "focus" ? /Timed out/ : /INPUT_REFUSED/);
        expect(player.dragging).toBe(false);
        expect(requests().at(-1).op).toBe("releaseAll");
      } finally {
        await player.close();
      }
    },
  );

  it("releases a drag if a wheel pause fails before the next notch", async () => {
    const { player, page, requests } = setup();
    const input = new HumanInput(
      { level: "light", seed: 1 },
      {
        player: () => player,
        now: () => 0,
        sleep: async () => {
          if (player.dragging) throw Error("wheel pause interrupted");
        },
      },
    );
    const view = input.wrapTab({ page }).page;
    try {
      await view.mouse.move(100, 100);
      await view.mouse.down();
      await expect(withHumanizeLevel("full", () => view.mouse.wheel(0, 720))).rejects.toThrow(
        "wheel pause interrupted",
      );
      expect(player.dragging).toBe(false);
      expect(requests().at(-1).op).toBe("releaseAll");
    } finally {
      await player.close();
    }
  });

  it.each(["move", "wheel"] as const)("preserves the %s error if drag cleanup also fails", async (step) => {
    const { player, page } = setup();
    const failure = Error("pause interrupted");
    const input = new HumanInput(
      { level: "light", seed: 1 },
      {
        player: () => player,
        now: () => 0,
        sleep: async () => {
          if (player.dragging) throw failure;
        },
      },
    );
    const view = input.wrapTab({ page }).page;
    try {
      await view.mouse.move(100, 100);
      await view.mouse.down();
      const release = vi.spyOn(player, "releaseDrag").mockRejectedValueOnce(Error("release failed"));
      const action =
        step === "move" ? view.mouse.move(480, 340) : withHumanizeLevel("full", () => view.mouse.wheel(0, 720));
      await expect(action).rejects.toBe(failure);
      expect(release).toHaveBeenCalledOnce();
    } finally {
      await player.close();
    }
  });

  it("uses the held native button for the wheel under auto", async () => {
    const { player, page, mouse, requests } = setup();
    const input = new HumanInput({ level: "auto", seed: 1 }, { player: () => player, sleep: async () => {} });
    const view = input.wrapTab({ page }).page;
    try {
      await view.mouse.click(100, 100);
      await view.mouse.down();
      await view.mouse.wheel(0, 120);
      expect(requests().at(-1).events).toEqual([{ type: "wheel", dx: 0, dy: 1 }]);
      expect(mouse.move).not.toHaveBeenCalled();
      expect(mouse.wheel).not.toHaveBeenCalled();
      expect(player.dragging).toBe(true);
      await view.mouse.up();
    } finally {
      await player.close();
    }
  });

  it.each(["move", "wheel", "down", "key", "killPost", "kill"] as const)(
    "ends a held drag on %s interruption and reports it once",
    async (kind) => {
      const display = { display: ":42", xauthority: join(sb.home, "auth") };
      const b = setup("", display);
      const a = setup(kind === "kill" ? "kill-held" : "", display);
      try {
        await a.view.mouse.move(100, 100);
        await a.view.mouse.down();
        if (kind === "kill") {
          await expect.poll(() => a.player.dragging).toBe(false);
        } else {
          sb.write(kind === "killPost" ? "killPost" : "takeOver", "1");
          const interrupt = () => {
            if (kind === "move") return a.view.mouse.move(480, 340);
            if (kind === "key") return a.player.press("a");
            if (kind === "down") return a.view.mouse.down({ button: "right" });
            return a.view.mouse.wheel(0, 120);
          };
          await expect(interrupt()).rejects.toMatchObject({ code: "INPUT_TAKEN_OVER" });
          expect(a.takenOver).toHaveBeenCalledOnce();
        }
        expect(a.player.dragging).toBe(false);
        await b.player.prepare();
        if (kind === "kill") {
          await expect(a.view.mouse.up()).rejects.toMatchObject({
            code: "INPUT_REFUSED",
            message: expect.stringMatching(/Escape.*Start a new drag/),
          });
        } else {
          const count = a.requests().length;
          await a.view.mouse.up();
          expect(a.requests()).toHaveLength(count);
          expect(a.takenOver).toHaveBeenCalledOnce();
        }
        await a.view.mouse.move(150, 120);
        expect(a.mouse.up).not.toHaveBeenCalled();
      } finally {
        await a.player.close();
        await b.player.close();
      }
    },
  );

  it.each(["light", "off"] as const)(
    "a coordinate click at %s ends a native drag without a lost button warning",
    async (level) => {
      const { player, page, mouse } = setup();
      const input = new HumanInput(
        { level: "light", seed: 1 },
        { player: () => player, session: () => "old", sleep: async () => {} },
      );
      const view = input.wrapTab({ page }).page;
      try {
        await view.mouse.move(100, 100);
        await view.mouse.down();
        await withHumanizeLevel(level, () => view.mouse.click(130, 110));
        expect(player.dragging).toBe(false);
        expect(mouse.click).not.toHaveBeenCalled();
        expect(input.endSession("old")).toBeUndefined();
        await view.mouse.move(180, 170);
        await view.mouse.down();
        await view.mouse.up();
        expect(input.endSession("old")).toBeUndefined();
      } finally {
        await player.close();
      }
    },
  );

  it("stops a drag path when double Escape arrives between steps", async () => {
    const { player, page, requests } = setup("kill-held");
    let pausedAt = 0;
    const input = new HumanInput(
      { level: "light", seed: 1 },
      {
        player: () => player,
        sleep: async () => {
          if (player.dragging && !pausedAt) {
            pausedAt = requests().length;
            await expect.poll(() => player.dragging).toBe(false);
          }
        },
      },
    );
    const view = input.wrapTab({ page }).page;
    try {
      await view.mouse.move(100, 100);
      await view.mouse.down();
      await expect(view.mouse.move(480, 340)).rejects.toMatchObject({
        code: "INPUT_REFUSED",
        message: expect.stringMatching(/Escape.*Start a new drag/),
      });
      expect(pausedAt).toBeGreaterThan(0);
      expect(
        requests()
          .slice(pausedAt)
          .filter((r) => r.op === "post"),
      ).toHaveLength(0);
      await view.mouse.move(150, 130);
    } finally {
      await player.close();
    }
  });

  it("does not restore a button from a late reply after double Escape", async () => {
    const { player, view, takenOver } = setup();
    try {
      await view.mouse.move(100, 100);
      sb.write("killPost", "1");
      await expect(view.mouse.down()).rejects.toMatchObject({ code: "INPUT_TAKEN_OVER" });
      expect(player.dragging).toBe(false);
      expect(takenOver).toHaveBeenCalledOnce();
    } finally {
      await player.close();
    }
  });

  it("releases every drag for the session that ended", async () => {
    const a = setup();
    const b = setup();
    const input = new HumanInput(
      { level: "light", seed: 1 },
      { player: (page) => (page === a.page ? a.player : b.player), session: () => "one", sleep: async () => {} },
    );
    try {
      for (const { page } of [a, b]) {
        const view = input.wrapTab({ page }).page;
        await view.mouse.move(90, 80);
        await view.mouse.down();
      }
      await input.endSession("one");
      expect(a.player.dragging).toBe(false);
      expect(b.player.dragging).toBe(false);
    } finally {
      await a.player.close();
      await b.player.close();
    }
  });

  it("refocuses the drag tab for every move and release without probing again", async () => {
    const display = { display: ":42", xauthority: join(sb.home, "auth") };
    const a = setup("", display);
    const b = setup("", display);
    try {
      await a.view.mouse.move(60, 70);
      await a.view.mouse.down();
      const focus = vi.mocked(a.page.bringToFront);
      focus.mockClear();
      a.send.mockClear();
      await b.page.bringToFront();
      const start = a.requests().length;
      await a.view.mouse.move(160, 140);
      const moves = a
        .requests()
        .slice(start)
        .filter((r) => r.op === "post").length;
      expect(moves).toBeGreaterThan(1);
      expect(focus).toHaveBeenCalledTimes(moves);
      await b.page.bringToFront();
      await a.view.mouse.up();
      expect(focus).toHaveBeenCalledTimes(moves + 1);
      expect(a.send).not.toHaveBeenCalled();
    } finally {
      await a.player.close();
      await b.player.close();
    }
  });

  it("releases a native drag if the next call must use tab-scoped CDP", async () => {
    const { player, view, requests } = setup();
    try {
      await view.mouse.move(60, 70);
      await view.mouse.down();
      await expect(
        displayAction.run({ cdp: true, timeout: 5000, pending: new Set() }, () => view.mouse.up()),
      ).rejects.toMatchObject({ code: "INPUT_REFUSED" });
      expect(requests().at(-1).op).toBe("releaseAll");
      expect(player.dragging).toBe(false);
    } finally {
      await player.close();
    }
  });

  it("keeps a first press without a known point on CDP through move and up", async () => {
    const { player, input, view, mouse, page } = setup();
    try {
      await input.play(() => view.mouse.down());
      await input.play(() => view.mouse.move(123, 130));
      await input.play(() => view.mouse.up());
      expect(mouse.down).toHaveBeenCalledOnce();
      expect(mouse.move).toHaveBeenCalledWith(123, 130, undefined);
      expect(mouse.up).toHaveBeenCalledOnce();
      expect(page.bringToFront).not.toHaveBeenCalled();
    } finally {
      await player.close();
    }
  });

  it.each(["click", "dblclick", "hover"] as const)(
    "keeps the planned CDP path for %s after calibration fails",
    async (method) => {
      const { player, input, mouse, page } = setup("miss");
      const locator = {
        click: vi.fn(),
        dblclick: vi.fn(),
        hover: vi.fn(),
        scrollIntoViewIfNeeded: vi.fn(),
        boundingBox: async () => ({ x: 20, y: 40, width: 100, height: 35 }),
      };
      try {
        await input.wrapLocator(locator as unknown as Locator, page)[method]();
        expect(mouse.move.mock.calls.length).toBeGreaterThan(2);
        expect(locator[method]).toHaveBeenCalledWith(expect.objectContaining({ position: expect.anything() }));
      } finally {
        await player.close();
      }
    },
  );

  it("probes away from a click target at the center", async () => {
    const { player, requests, view } = setup();
    try {
      await view.mouse.click(450, 380);
      const events = requests().flatMap((r) => r.events ?? []);
      expect(Math.hypot(events[1].x - 930, events[1].y - 980)).toBeGreaterThan(200);
      expect(events.at(-4)).toEqual({ type: "move", x: 924, y: 984 });
    } finally {
      await player.close();
    }
  });

  it("reports the session release once and accepts the next drag", async () => {
    const { player, page } = setup();
    const input = new HumanInput(
      { level: "light", seed: 2 },
      { player: () => player, session: () => "old", sleep: async () => {} },
    );
    const view = input.wrapTab({ page }).page;
    try {
      await view.mouse.move(90, 80);
      await view.mouse.down();
      await input.endSession("old");
      await expect(view.mouse.up()).rejects.toMatchObject({ code: "INPUT_REFUSED" });
      await view.mouse.move(150, 150);
      await view.mouse.down();
      await view.mouse.up();
    } finally {
      await player.close();
    }
  });

  it("queues stock mouse buttons and follows the preceding move across calls", async () => {
    const { input, player, requests, page, mouse } = setup();
    const context = { ensureTab: async () => ({ page }) };
    const play = vi.spyOn(input, "play");
    const run = async (name: string, action: (m: Page["mouse"]) => Promise<void>) => {
      const tool = {
        schema: { name },
        handle: async (ctx: typeof context) => action((await ctx.ensureTab()).page.mouse),
      };
      const [wrapped] = humanizeTools([tool as unknown as UpstreamTool], input) as unknown as [typeof tool];
      await wrapped.handle(context);
    };
    try {
      await run("browser_mouse_move_xy", (m) => m.move(500, 300));
      await run("browser_mouse_down", (m) => m.down());
      await run("browser_mouse_move_xy", (m) => m.move(350, 200));
      await run("browser_mouse_up", (m) => m.up());
      expect(play).toHaveBeenCalledTimes(4);
      expect(mouse.down).not.toHaveBeenCalled();
      expect(mouse.up).not.toHaveBeenCalled();
      const events = requests().flatMap((r) => r.events ?? []);
      expect(events[events.findIndex((e) => e.type === "down") - 1]).toEqual({ type: "move", x: 1024, y: 824 });
      expect(events.slice(-2)).toEqual([
        { type: "move", x: 724, y: 624 },
        { type: "up", button: "left" },
      ]);
      await withHumanizeLevel("off", () => run("browser_mouse_move_xy", (m) => m.move(100, 90)));
      await run("browser_mouse_down", (m) => m.down());
      await run("browser_mouse_up", (m) => m.up());
      expect(mouse.down).toHaveBeenCalledOnce();
      expect(mouse.up).toHaveBeenCalledOnce();
    } finally {
      await player.close();
    }
  });

  it.each(["down", "up", "wheel"])(
    "restores the tab and its point before %s after another tab clicks",
    async (kind) => {
      const display = { display: ":42", xauthority: join(sb.home, "auth") };
      const a = setup("", display);
      const b = setup("", display);
      try {
        await a.view.mouse.move(500, 300);
        await b.view.mouse.click(120, 80);
        vi.mocked(a.page.bringToFront).mockClear();
        const start = a.requests().length;
        if (kind === "wheel") await a.view.mouse.wheel(0, 120);
        else if (kind === "down") await a.view.mouse.down();
        else await a.view.mouse.up();
        expect(a.page.bringToFront).toHaveBeenCalled();
        const events = a
          .requests()
          .slice(start)
          .flatMap((r) => r.events ?? []);
        expect(events.slice(-2)).toEqual([{ type: "move", x: 1024, y: 824 }, expect.objectContaining({ type: kind })]);
        if (kind === "down") await a.view.mouse.up();
      } finally {
        await a.player.close();
        await b.player.close();
      }
    },
  );

  it.each(["timeout", "session"])("releases an abandoned drag on %s while the tab stays open", async (why) => {
    const display = { display: ":42", xauthority: join(sb.home, "auth") };
    const a = setup("", display);
    const b = setup("", display);
    const input = new HumanInput(
      { level: "light", seed: 1 },
      {
        player: () => a.player,
        session: () => "one",
        actionTimeout: why === "timeout" ? 80 : 5000,
        sleep: async () => {},
      },
    );
    const view = input.wrapTab({ page: a.page }).page;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await view.mouse.move(500, 300);
      await view.mouse.down();
      if (why === "session") {
        await input.endSession("other");
        await expect(b.player.prepare()).rejects.toMatchObject({ code: "INPUT_BUSY" });
        await input.endSession("one");
      } else {
        await vi.advanceTimersByTimeAsync(60_000);
        expect(a.requests().at(-1).op).toBe("post");
        await vi.advanceTimersByTimeAsync(540_000);
      }
      vi.useRealTimers();
      await expect.poll(() => a.requests().at(-1).op).toBe("releaseAll");
      await input.play(async () => {}); // Wait for the helper reply before acting outside the queue.
      const reason = why === "session" ? /button was released.*session/ : /button was released.*10 minutes/;
      await expect(view.mouse.move(520, 315)).rejects.toThrow(reason);
      await view.mouse.up();
      await b.player.prepare();
      expect(b.page.bringToFront).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      await a.player.close();
      await b.player.close();
    }
  });

  it("lets a page already using CDP act during another tab's drag", async () => {
    const display = { display: ":42", xauthority: join(sb.home, "auth") };
    const a = setup("", display);
    const b = setup("miss", display);
    try {
      await b.player.prepare();
      await a.view.mouse.move(500, 300);
      await a.view.mouse.down();
      await b.player.click(50, 70);
      await b.player.press("a");
      expect(b.mouse.click).toHaveBeenCalledOnce();
      expect(b.keyboard.press).toHaveBeenCalledOnce();
    } finally {
      await a.player.close();
      await b.player.close();
    }
  });

  it.each([false, true])("aims within the visible part of a tall element, fully outside = %s", async (outside) => {
    const { input, player, page, requests } = setup();
    const box = { x: 45, y: outside ? 800 : 360, width: 140, height: 3000 };
    const locator = { click: vi.fn(), scrollIntoViewIfNeeded: vi.fn(), boundingBox: async () => box };
    try {
      await input.wrapLocator(locator as unknown as Locator, page).click();
      expect(locator.click).toHaveBeenCalledOnce();
      const click = locator.click.mock.calls[0]![0];
      if (outside) expect(click?.trial).toBeFalsy();
      else {
        expect(click.trial).toBe(true);
        expect(click.position.y).toBeGreaterThanOrEqual(0);
        expect(click.position.y).toBeLessThan(68);
        const events = requests().flatMap((r) => r.events ?? []);
        expect(events).toContainEqual({ type: "down", button: "left" });
      }
    } finally {
      await player.close();
    }
  });

  it("clears refused recovery once and leaves other tabs on X11", async () => {
    const display = { display: ":42", xauthority: join(sb.home, "auth") };
    const a = setup("refuse-recover", display);
    try {
      await expect(a.player.press("a")).rejects.toMatchObject({ code: "INPUT_HELPER" });
      await a.player.press("b");
      expect(a.keyboard.press).toHaveBeenCalledOnce();
      const b = setup("", display);
      try {
        await b.player.press("c");
      } finally {
        await b.player.close();
      }
      expect(a.requests().filter((r) => r.op === "recover")).toHaveLength(1);
      expect(a.log).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/recovery.*refused.*CDP/i));
      expect(b.keyboard.press).not.toHaveBeenCalled();
    } finally {
      await a.player.close();
    }
  });

  it("keeps a drag on one transport if a later call changes level", async () => {
    const { input, player, view, mouse, requests } = setup();
    try {
      await input.play(() => view.mouse.move(200, 150));
      await input.play(() => view.mouse.down());
      await withHumanizeLevel("off", () => input.play(() => view.mouse.move(310, 220)));
      await input.play(() => view.mouse.up());
      expect(mouse.move).not.toHaveBeenCalled();
      expect(mouse.up).not.toHaveBeenCalled();
      expect(
        requests()
          .flatMap((r) => r.events ?? [])
          .slice(-2),
      ).toEqual([
        { type: "move", x: 644, y: 664 },
        { type: "up", button: "left" },
      ]);
    } finally {
      await player.close();
    }
  });

  it("does not probe after the window changes during a drag", async () => {
    const { player, view, bounds, requests } = setup();
    try {
      await view.mouse.move(500, 300);
      await view.mouse.down();
      bounds.width++;
      await view.mouse.move(510, 305);
      await view.mouse.up();
      const events = requests().flatMap((r) => r.events ?? []);
      const drag = events.slice(events.findIndex((e) => e.type === "down") + 1, -1);
      expect(drag.every((e) => e.x > 990 && e.x < 1070)).toBe(true);
    } finally {
      await player.close();
    }
  });

  it("does not probe from another tab while the display has a button held", async () => {
    const display = { display: ":42", xauthority: join(sb.home, "auth") };
    const first = setup("", display);
    const second = setup("", display);
    try {
      await first.view.mouse.move(500, 300);
      await first.view.mouse.down();
      await expect(second.player.prepare()).rejects.toMatchObject({ code: "INPUT_BUSY" });
      expect(second.page.bringToFront).not.toHaveBeenCalled();
      await first.view.mouse.up();
      await second.player.prepare();
      expect(second.page.bringToFront).toHaveBeenCalledOnce();
    } finally {
      await first.player.close();
      await second.player.close();
    }
  });

  it.each(["light", "full"] as const)("uses Chrome's measured 120 pixels per notch at %s", async (level) => {
    const { player, view, requests } = setup();
    try {
      await withHumanizeLevel(level, () => view.mouse.wheel(0, 600));
      const steps = requests()
        .flatMap((r) => r.events ?? [])
        .filter((e) => e.type === "wheel");
      expect(steps.reduce((sum, e) => sum + e.dy, 0)).toBe(5);
    } finally {
      await player.close();
    }
  });

  it("inserts control characters literally and keeps an intentional Enter", async () => {
    const { player, view, requests, keyboard } = setup();
    try {
      await view.keyboard.type("a\tb\n");
      await player.insertText("q\nr");
      await view.keyboard.press("\t");
      await view.keyboard.press("\n");
      expect(keyboard.insertText.mock.calls.map((c) => c[0]).join("")).toBe("\tq\nr");
      const events = requests().flatMap((r) => r.events ?? []);
      expect(events.filter((e) => e.type === "char").map((e) => e.ch)).toEqual(["a", "b"]);
      expect(events.filter((e) => e.type === "key" && e.down).map((e) => e.key)).toEqual(["Enter", "Tab", "Enter"]);
    } finally {
      await player.close();
    }
  });

  it.each(["calibration", "focus"])("bounds a stalled %s and releases the display", async (stage) => {
    const { player, input, page, send, keyboard, mouse, log } = setup();
    const never = new Promise<never>(() => {});
    if (stage === "calibration") send.mockReturnValueOnce(never);
    else vi.mocked(page.bringToFront).mockReturnValueOnce(never);
    try {
      const action = input.play(
        () => (stage === "calibration" ? player.click(120, 180) : player.press("a")),
        undefined,
        120,
      );
      await input.play(async () => {}, undefined, 700);
      await action;
      if (stage === "calibration") expect(mouse.click).toHaveBeenCalledOnce();
      else expect(keyboard.press).toHaveBeenCalledOnce();
      expect(log).toHaveBeenCalledOnce();
    } finally {
      await player.close();
    }
  });

  it("bounds an initial viewport read and retries X11 on the next action", async () => {
    const { input, player, view, mouse, requests } = setup("viewport");
    try {
      const move = input.play(() => view.mouse.move(50, 60), undefined, 120);
      await input.play(async () => {}, undefined, 700);
      await move;
      expect(mouse.move).toHaveBeenCalledExactlyOnceWith(50, 60);
      await input.play(() => view.mouse.down());
      await input.play(() => view.mouse.up());
      expect(mouse.down).toHaveBeenCalledOnce();
      expect(mouse.up).toHaveBeenCalledOnce();
      await input.play(() => player.press("a"));
      expect(requests().at(-1).events[0].ch).toBe("a");
    } finally {
      await player.close();
    }
  });

  it.each(["chord", "click", "off click"])("holds the queue until a delayed CDP %s settles", async (kind) => {
    const { player, input, keyboard, mouse, view } = setup("miss");
    const order: string[] = [];
    let release!: () => void;
    let start!: () => void;
    const started = new Promise<void>((resolve) => {
      start = resolve;
    });
    const target = kind === "chord" ? keyboard.press : mouse.click;
    target.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          start();
          release = () => {
            order.push("sent");
            resolve();
          };
        }),
    );
    const result = input
      .play(
        () =>
          kind === "chord"
            ? player.press("ControlOrMeta+a")
            : kind === "click"
              ? player.click(55, 60)
              : withHumanizeLevel("off", () => view.mouse.click(55, 60)),
        undefined,
        100,
      )
      .then(
        () => order.push("done"),
        () => order.push("failed"),
      );
    await started;
    const next = input.play(async () => order.push("next"), undefined, 1000);
    try {
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(order).toEqual([]);
    } finally {
      release();
      await Promise.all([result, next]);
      await player.close();
    }
    expect(order[0]).toBe("sent");
    expect(order.slice(1).sort()).toEqual(["done", "next"]);
    expect(target).toHaveBeenCalledOnce();
  });

  it.each(["client", "watchdog"])(
    "releases the queue on %s cancellation and isolates pending CDP input",
    async (source) => {
      const { player, page, keyboard } = setup();
      const controller = new AbortController();
      const input = new HumanInput(
        { level: "light" },
        {
          player: () => player,
          watchdog: vi.fn().mockReturnValueOnce(source === "watchdog" ? controller.signal : undefined),
        },
      );
      let finish!: () => void;
      const started = new Promise<void>((ready) => {
        keyboard.press.mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              finish = resolve;
              ready();
            }),
        );
      });
      const first = input
        .play(() => player.press("ControlOrMeta+a"), source === "client" ? controller.signal : undefined)
        .catch((e) => e);
      await started;
      const next = input.play(async () => 42);
      controller.abort();
      try {
        expect(await Promise.race([next, new Promise((resolve) => setTimeout(() => resolve("still held"), 250))])).toBe(
          42,
        );
        expect(await first).toBeInstanceOf(Error);
        await expect(input.play(() => player.press("Enter"))).rejects.toThrow(/pending|unconfirmed/);
        expect(keyboard.press).toHaveBeenCalledOnce();
        finish();
        await new Promise((resolve) => setImmediate(resolve));
        await input.play(() => player.press("Enter"));
        expect(page.bringToFront).toHaveBeenCalledOnce();
      } finally {
        finish();
        await Promise.all([first, next]);
        await player.close();
      }
    },
  );

  it("uses only tab-scoped CDP elsewhere until a cancelled command settles", async () => {
    const display = { display: ":42", xauthority: join(sb.home, "auth") };
    const a = setup("", display);
    const b = setup("", display);
    const controller = new AbortController();
    let finish!: () => void;
    const started = new Promise<void>((ready) => {
      a.keyboard.press.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
            ready();
          }),
      );
    });
    const action = a.input.play(() => a.player.press("ControlOrMeta+a"), controller.signal).catch((e) => e);
    await started;
    controller.abort();
    const other = a.input.play(() => b.player.press("Enter"));
    try {
      await expect.poll(() => b.keyboard.press.mock.calls.length, { timeout: 500 }).toBe(1);
      expect(b.page.bringToFront).not.toHaveBeenCalled();
      finish();
      await Promise.all([action, other]);
      await a.input.play(() => b.player.press("Enter"));
      expect(b.page.bringToFront).toHaveBeenCalledOnce();
    } finally {
      finish();
      await Promise.all([action, other]);
      await a.player.close();
      await b.player.close();
    }
  });

  it("stops before another X11 post while a modal dialog is open", async () => {
    const { player, view, dialog, requests } = setup();
    try {
      await view.keyboard.press("a");
      dialog.mockReturnValue(true);
      await expect(view.keyboard.press("Enter")).rejects.toThrow(/dialog/);
      expect(requests().filter((r) => r.op === "post")).toHaveLength(1);
    } finally {
      await player.close();
    }
  });

  it("returns on a modal during a CDP click and isolates the outstanding command", async () => {
    const { player, input, page, mouse } = setup("miss");
    let finish!: () => void;
    const opened = new Promise<void>((resolve) => {
      mouse.click.mockImplementationOnce(
        () =>
          new Promise<void>((done) => {
            finish = done;
            resolve();
          }),
      );
    });
    const tab = {
      page,
      raceAgainstNewModalState: async (action: () => Promise<void>) => {
        await Promise.race([action(), opened]);
        return [{ type: "dialog" }];
      },
    };
    const view = input.wrapTab(tab);
    const result = input.play(() => view.raceAgainstNewModalState(() => view.page.mouse.click(85, 65)));
    try {
      await opened;
      await expect(
        Promise.race([result, new Promise((resolve) => setTimeout(() => resolve("blocked"), 250))]),
      ).resolves.toEqual([{ type: "dialog" }]);
      await expect(input.play(() => player.press("Enter"))).rejects.toThrow(/unconfirmed/);
    } finally {
      finish();
      await result;
      await player.close();
    }
  });

  it("waits for typing to stop when the upstream modal race returns early", async () => {
    const { player, page, requests, dialog } = setup();
    let release!: () => void;
    let modal!: () => void;
    const opened = new Promise<void>((resolve) => {
      modal = resolve;
    });
    const pause = new Promise<void>((resolve) => {
      release = resolve;
    });
    let sleeps = 0;
    const input = new HumanInput(
      { level: "light" },
      {
        player: () => player,
        sleep: async () => {
          if (++sleeps === 2) {
            dialog.mockReturnValue(true);
            modal();
            await pause;
          }
        },
      },
    );
    let loop!: Promise<unknown>;
    const order: string[] = [];
    const tab = {
      page,
      raceAgainstNewModalState: async (action: () => Promise<void>) => {
        loop = action()
          .catch((e) => e)
          .finally(() => order.push("ended"));
        await opened;
        return [{ type: "dialog" }];
      },
    };
    const tool = {
      schema: { name: "browser_type" },
      handle: async (ctx: { ensureTab(): Promise<typeof tab> }) => {
        const view = await ctx.ensureTab();
        await view.raceAgainstNewModalState(() => view.page.keyboard.type("abc"));
      },
    };
    const [wrapped] = humanizeTools([tool as unknown as UpstreamTool], input) as unknown as [typeof tool];
    const result = wrapped.handle({ ensureTab: async () => tab }).catch((e) => e);
    await opened;
    const next = input.play(async () => order.push("next"));
    await new Promise((resolve) => setImmediate(resolve));
    try {
      expect(order).toEqual([]);
    } finally {
      release();
      await Promise.all([loop, result, next]);
      await player.close();
    }
    expect(order).toEqual(["ended", "next"]);
    expect(requests().filter((r) => r.op === "post")).toHaveLength(1);
  });

  it("recovers an interrupted post before another action arrives", async () => {
    const { player, view, requests } = setup("once");
    try {
      await expect(view.keyboard.type("a")).rejects.toMatchObject({ code: "INPUT_HELPER" });
      expect(requests().map((r) => r.op)).toEqual(["hello", "watch", "post", "hello", "recover", "watch"]);
    } finally {
      await player.close();
    }
  });

  it("retries a pending character if the helper dies during recovery before its post", async () => {
    const display = { display: ":42", xauthority: join(sb.home, "auth") };
    const next = setup("die-recover", display);
    await next.view.keyboard.type("x");
    const first = setup("exit", display);
    try {
      await expect(first.view.keyboard.type("a")).rejects.toMatchObject({ code: "INPUT_HELPER" });
      sb.write("mode", "die-recover");
      await expect(first.view.keyboard.type("b")).rejects.toMatchObject({ code: "INPUT_HELPER" });
      sb.write("mode", "");
      await next.view.keyboard.type("c");
      expect(
        next
          .requests()
          .flatMap((r) => r.events ?? [])
          .map((e) => e.ch),
      ).toEqual(["x", "a", "b", "c"]);
    } finally {
      await first.player.close();
      await next.player.close();
    }
  });

  it("queues tools in order, removes cancelled calls and respects the deadline", async () => {
    const { input, player } = setup();
    const order: number[] = [];
    let release!: () => void;
    const held = new Promise<void>((done) => {
      release = done;
    });
    const tool = {
      schema: { name: "browser_type" },
      handle: async (_ctx: object, n: number, _r?: unknown, _signal?: AbortSignal) => {
        order.push(n);
        if (n === 1) await held;
      },
    };
    const [wrapped] = humanizeTools([tool as unknown as UpstreamTool], input) as unknown as [typeof tool];
    const first = wrapped.handle({}, 1);
    const next = wrapped.handle({}, 2).catch((e) => e);
    const controller = new AbortController();
    const cancelled = wrapped.handle({}, 3, undefined, controller.signal).catch((e) => e);
    controller.abort();
    const last = wrapped.handle({}, 4).catch((e) => e);
    try {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const late = input.play(async () => order.push(5), undefined, 15).catch((e) => e);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(await late).toMatchObject({ code: "INPUT_BUSY" });
      expect(order).toEqual([1]);
      expect(await cancelled).toBeInstanceOf(Error);
    } finally {
      vi.useRealTimers();
      release();
      await Promise.all([first, next, last]);
      await player.close();
    }
    expect(order).toEqual([1, 2, 4]);
  });

  it.each(["fill", "press", "clickIn"])(
    "queues standalone %s behind the same guard as a stock action",
    async (action) => {
      const { input, player, page } = setup();
      let release!: () => void;
      const held = input.play(
        () =>
          new Promise<void>((done) => {
            release = done;
          }),
      );
      await Promise.resolve();
      const locator = { evaluate: vi.fn(async () => ({ text: true, focused: true, empty: true })), focus: vi.fn() };
      const wrapped = input.wrapLocator(locator as unknown as Locator, page);
      const waiting =
        action === "fill"
          ? wrapped.fill("a")
          : action === "press"
            ? wrapped.press("Enter")
            : input.clickIn(page, { x: 30, y: 50, width: 40, height: 40 });
      await new Promise((resolve) => setTimeout(resolve, 15));
      try {
        expect(locator.evaluate).not.toHaveBeenCalled();
        expect(locator.focus).not.toHaveBeenCalled();
        expect(page.bringToFront).not.toHaveBeenCalled();
      } finally {
        release();
        await held;
        await waiting;
        await player.close();
      }
    },
  );

  it("allows focus to reach a field after an X11 click", async () => {
    const { input, page, player, requests } = setup();
    let reads = 0;
    const locator = {
      evaluate: async () => ({ text: true, focused: ++reads >= 3, empty: true, hints: { pagePassword: true } }),
      click: vi.fn(),
      count: async () => 1,
      scrollIntoViewIfNeeded: vi.fn(),
      boundingBox: async () => ({ x: 20, y: 40, width: 100, height: 30 }),
      press: vi.fn(),
    };
    try {
      await input.wrapLocator(locator as unknown as Locator, page).fill("q");
    } finally {
      await player.close();
    }
    expect(locator.press).not.toHaveBeenCalled();
    expect(requests().flatMap((r) => r.events ?? [])).toContainEqual(expect.objectContaining({ ch: "q" }));
  });

  it("probes outside a frame at the center", async () => {
    const { player, requests } = setup("frame");
    try {
      await player.prepare();
    } finally {
      await player.close();
    }
    const last = requests()
      .flatMap((r) => r.events ?? [])
      .at(-1);
    expect(last.x < 730 || last.x > 1130 || last.y < 780 || last.y > 1180).toBe(true);
  });

  it("moves away first even when the pointer starts on the probe", async () => {
    const { player, requests } = setup();
    try {
      await player.prepare();
    } finally {
      await player.close();
    }
    const moves = requests().flatMap((r) => r.events ?? []);
    expect(moves).toHaveLength(2);
    expect(moves[0]).not.toEqual(moves[1]);
  });

  it("falls back for the page once when no probe event arrives", async () => {
    const { player, view, mouse, log } = setup("miss");
    try {
      await view.mouse.click(100, 80);
      await view.mouse.click(120, 80);
    } finally {
      await player.close();
    }
    expect(mouse.click).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/calibrat.*CDP/i));
  });

  it("reuses the world until the document changes", async () => {
    const { player, send, frame } = setup();
    try {
      await player.prepare();
      await player.prepare();
      expect(send.mock.calls.filter(([op]) => op === "Page.createIsolatedWorld")).toHaveLength(1);
      frame.loaderId = "next";
      await player.prepare();
      expect(send.mock.calls.filter(([op]) => op === "Page.createIsolatedWorld")).toHaveLength(2);
    } finally {
      await player.close();
    }
  });

  it.each([
    [42, -20],
    [900, 50],
    [50, 600],
    [4, 20],
  ])("refuses a point outside the viewport or display (%i,%i)", async (x, y) => {
    const { player, requests } = setup();
    try {
      await expect(player.click(x!, y!)).rejects.toMatchObject({ code: "INPUT_REFUSED" });
    } finally {
      await player.close();
    }
    expect(
      requests()
        .flatMap((r) => r.events ?? [])
        .some((e) => e.type === "down"),
    ).toBe(false);
  });

  it("budgets all sleeps and holds before timing out", async () => {
    const { player } = setup();
    const timers = vi.spyOn(globalThis, "setTimeout");
    try {
      await player.press("a", { delay: 15000 });
      await player.press("Tab", { delay: 16000 });
      const waits = timers.mock.calls.map((c) => Number(c[1]));
      expect(waits.some((n) => n >= 25000 && n < 26000)).toBe(true);
      expect(waits.some((n) => n >= 26000)).toBe(true);
    } finally {
      timers.mockRestore();
      await player.close();
    }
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
    expect(requests().filter((r) => r.op === "hello")).toHaveLength(3);
    expect(requests().filter((r) => r.op === "recover")).toHaveLength(2);
    expect(requests().filter((r) => r.op === "post")).toHaveLength(2);
    expect(keyboard.press.mock.calls.map((c) => c[0])).toEqual(["c"]);
    expect(log).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/exited.*CDP/));
  });
});
