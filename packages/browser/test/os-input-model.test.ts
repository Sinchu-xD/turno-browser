import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import type { Page } from "patchright-core";
import { expect, it, vi } from "vitest";
import { HumanInput } from "../src/human-input.js";
import { InputError } from "../src/input-player.js";
import { OsPlayer } from "../src/os-input.js";

// Each column describes one call or notification on a calibrated page. Faults
// interrupt a single move post. The next call after a pause starts a new action.
const events = [
  "move",
  "wheel",
  "up",
  "down",
  "key",
  "takeOver",
  "person",
  "exitPost",
  "timeoutPost",
  "killPost",
  "escape",
] as const;
type Step = (typeof events)[number];
type Phase = "idle" | "down" | "moving" | "up" | "reported" | "person" | "exit" | "escape";
type Result = "OK" | "INPUT_TAKEN_OVER" | "INPUT_HELPER" | "INPUT_REFUSED";
type Cell = {
  result: Result;
  posts: string;
  next: Phase;
  changed?: true;
};
type Row = Record<Step, Cell>;
const notices: Partial<Record<Phase, string>> = {
  person: "when a person took over",
  exit: "when turno-input exited",
  escape: "after double Escape",
};
const held = (phase: Phase) => phase === "down" || phase === "moving";
const ok = (next: Phase, posts = ""): Cell => ({ result: "OK", posts, next });
const takeover = (posts: string): Cell => ({ result: "INPUT_TAKEN_OVER", posts, next: "reported" });
const failed: Cell = { result: "INPUT_HELPER", posts: "move recover", next: "idle" };
// Mark cells whose result, posts or pending notice change.
const lost: Cell = { ...failed, next: "exit", changed: true };
const pause: Cell = { ...takeover(""), changed: true };

function free(phase: "idle" | "up" | "reported"): Row {
  const stopped = phase === "reported";
  return {
    move: ok(stopped ? phase : "idle", "move"),
    wheel: ok(phase, "move wheel"),
    up: stopped ? { ...ok(phase), changed: true } : ok("up", "move up"),
    down: ok("down", "move down"),
    key: ok(phase, "char"),
    takeOver: takeover("move"),
    person: ok(phase),
    exitPost: { ...failed, next: phase },
    timeoutPost: { ...failed, next: phase },
    killPost: takeover("move"),
    escape: ok(phase),
  };
}

function drag(phase: "down" | "moving"): Row {
  return {
    move: ok("moving", "move"),
    wheel: ok(phase, "wheel"),
    up: ok("up", "up"),
    down: ok("down", "down"),
    key: ok(phase, "char"),
    takeOver: takeover("move releaseAll"),
    person: ok("person", "releaseAll"),
    exitPost: lost,
    timeoutPost: lost,
    killPost: takeover("move"),
    escape: ok("escape"),
  };
}

function pending(phase: "exit" | "escape" | "person"): Row {
  const stop: Cell = phase === "person" ? pause : { result: "INPUT_REFUSED", posts: "", next: "idle" };
  return {
    move: stop,
    up: stop,
    takeOver: stop,
    exitPost: stop,
    timeoutPost: stop,
    killPost: stop,
    down: phase === "person" ? pause : ok("down", "move down"),
    wheel: phase === "person" ? pause : ok(phase, "move wheel"),
    key: phase === "person" ? pause : ok(phase, "char"),
    person: ok(phase),
    escape: ok(phase),
  };
}

const table: Record<Phase, Row> = {
  idle: free("idle"),
  down: drag("down"),
  moving: drag("moving"),
  up: free("up"),
  reported: free("reported"),
  person: pending("person"),
  exit: pending("exit"),
  escape: pending("escape"),
};

const reply = createRequire(import.meta.url)("./fixtures/os-input-reply.cjs");
let postDeadline: () => void;
let spawnHelper: () => unknown;
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawn: () => spawnHelper(),
}));

// Keep the helper protocol and request timer, replacing the pipe to the child
// with an in-memory stream so each order can start on a fresh display.
function helper() {
  let fault: Step | undefined;
  let posts: string[] = [];
  let notify: (event: object) => void;
  let signals = 0;
  spawnHelper = () => {
    const child = new EventEmitter();
    const stdout = Object.assign(new EventEmitter(), { resume() {}, pause() {} });
    notify = (event) => stdout.emit("data", Buffer.from(JSON.stringify(event) + "\n"));
    const exit = () => {
      stdout.emit("end");
      child.emit("exit");
    };
    const stdin = Object.assign(new EventEmitter(), {
      write(line: string) {
        const request = JSON.parse(line);
        if (request.op === "post") posts.push(...request.events.map((e: { type: string }) => e.type));
        if (request.op === "releaseAll" || request.op === "recover") posts.push(request.op);
        reply(request, ":42", fault, notify, exit);
        if (request.op === "post" && fault === "timeoutPost") queueMicrotask(postDeadline);
      },
      end: exit,
    });
    return Object.assign(child, {
      stdin,
      stdout,
      kill(signal: string) {
        if (signal === "SIGTERM") signals++;
        queueMicrotask(exit);
      },
    });
  };
  return {
    begin(event: Step) {
      fault = event;
      posts = [];
      signals = 0;
    },
    async interrupt(event: "person" | "escape") {
      notify({ event: event === "person" ? "user-input" : "kill" });
      // Let an unsolicited releaseAll finish before the next tool starts.
      await new Promise<void>((resolve) => setImmediate(resolve));
    },
    get posts() {
      return posts.join(" ");
    },
    get signals() {
      return signals;
    },
  };
}

const metrics = {
  screenX: 0,
  screenY: 0,
  outerWidth: 800,
  outerHeight: 600,
  innerWidth: 800,
  innerHeight: 600,
  offsetLeft: 0,
  offsetTop: 0,
  width: 800,
  height: 600,
  scale: 1,
  devicePixelRatio: 1,
};
const probe = { x: 10, y: 10 };
const session = {
  async send(op: string, args: { expression: string }) {
    if (op === "Browser.getWindowForTarget") return { bounds: {} };
    if (op === "Page.getFrameTree") return { frameTree: { frame: { id: "main", loaderId: "first" } } };
    if (op === "Page.createIsolatedWorld") return { executionContextId: 1 };
    const value = args.expression.includes("elementFromPoint")
      ? [probe]
      : args.expression.includes("screenX")
        ? metrics
        : probe;
    return { result: { value } };
  },
  async detach() {},
};
const noop = async () => {};
function setup() {
  const child = helper();
  let pauses = 0;
  const page = {
    keyboard: { press: noop },
    mouse: { move: noop, down: noop, up: noop, wheel: noop },
    once: () => {},
    bringToFront: noop,
    url: () => "about:blank",
    viewportSize: () => ({ width: 800, height: 600 }),
    context: () => ({ newCDPSession: async () => session }),
  } as unknown as Page;
  const player = new OsPlayer(page, {
    display: { display: ":42", xauthority: "/fixture/auth" },
    helper: () => ({ state: "ok", target: "linux-x64", path: "helper", version: "1", sha256: "test" }),
    log: () => {},
    takenOver: async () => {
      pauses++;
    },
  });
  const input = new HumanInput({ level: "light", seed: 1 }, { player: () => player, sleep: noop });
  const view = input.wrapTab({ page }).page;
  // A move to the current point produces exactly one post, with no curve.
  const { pointers, released } = input as unknown as {
    pointers: WeakMap<Page, { x: number; y: number }>;
    released: WeakMap<Page, string>;
  };
  pointers.set(page, { x: 100, y: 100 });
  const move = () => view.mouse.move(100, 100);
  async function run(event: Step) {
    if (event === "person" || event === "escape") return child.interrupt(event);
    if (event === "key") return view.keyboard.press("a");
    if (event === "wheel") return view.mouse.wheel(0, 120);
    if (event === "up") return view.mouse.up();
    if (event === "down") return view.mouse.down();
    return move();
  }
  return {
    player,
    async step(event: Step) {
      child.begin(event);
      pauses = 0;
      let result = "OK";
      try {
        await run(event);
      } catch (error) {
        if (!(error instanceof InputError)) throw error;
        result = error.code === "INPUT_REFUSED" ? error.message : error.code;
      }
      return {
        result,
        pauses,
        posts: child.posts,
        held: player.dragging,
        notice: released.get(page),
        signals: child.signals,
        cdp: player.usingCdp,
      };
    },
  };
}

function* orders(depth: number, prefix: Step[] = []): Generator<Step[]> {
  if (!depth) return;
  for (const event of events) {
    const order = [...prefix, event];
    yield order;
    yield* orders(depth - 1, order);
  }
}

async function replay(order: Step[], mapping: OsPlayer["mapping"]) {
  const test = setup();
  let phase: Phase = "idle";
  let exits = 0;
  try {
    Object.assign(test.player, { mapping });
    await test.player.move(100, 100);
    for (const event of order) {
      const cdp = exits >= 2;
      // After the second exit only CDP is available. There is no native post to interrupt.
      const action = cdp && ["takeOver", "killPost", "exitPost", "timeoutPost"].includes(event) ? "move" : event;
      const cell: Cell = table[phase][action];
      if (cell.result === "INPUT_HELPER") exits++;
      const expected = {
        result:
          cell.result === "INPUT_REFUSED"
            ? `[INPUT_REFUSED] The mouse button was released ${notices[phase]}. Start a new drag.`
            : cell.result,
        pauses: Number(cell.result === "INPUT_TAKEN_OVER"),
        posts: cdp ? "" : exits === 2 ? cell.posts + " releaseAll" : cell.posts,
        held: !cdp && held(cell.next),
        notice: notices[cell.next],
        signals: Number(event === "timeoutPost" && cell.result === "INPUT_HELPER"),
        cdp: exits >= 2,
      };
      const actual = await test.step(event);
      if (
        actual.result !== expected.result ||
        actual.pauses !== expected.pauses ||
        actual.posts !== expected.posts ||
        actual.held !== expected.held ||
        actual.notice !== expected.notice ||
        actual.signals !== expected.signals ||
        actual.cdp !== expected.cdp
      ) {
        return { cell: `${phase} / ${event}`, changed: cell.changed, order, expected, actual };
      }
      phase = cdp && held(cell.next) ? "idle" : cell.next;
    }
    return undefined;
  } finally {
    await test.player.close();
  }
}

it("matches the drag table for every event order", async () => {
  const depth = 5;
  // All pages have identical geometry. Reuse only the measured transform.
  const { player } = setup();
  await player.prepare();
  const mapping = Reflect.get(player, "mapping");
  await player.close();
  expect(mapping).toBeDefined();
  const samples = new Map<string, unknown>();
  let total = 0;
  let failed = 0;
  const schedule = setTimeout;
  // Fire the real request deadline on a stalled post without waiting ten seconds per order.
  vi.stubGlobal("setTimeout", (fn: () => void, ms: number) => {
    if (ms === 10500) postDeadline = fn;
    return schedule(fn, ms);
  });
  try {
    for (const order of orders(depth)) {
      total++;
      if (total % 256 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
      const mismatch = await replay(order, mapping);
      if (mismatch) {
        failed++;
        if (!samples.has(mismatch.cell)) samples.set(mismatch.cell, mismatch);
      }
    }
  } finally {
    vi.unstubAllGlobals();
  }
  console.log({ depth, total, failed });
  expect(total).toBe(177155);
  expect([...samples.values()]).toEqual([]);
}, 120_000);
