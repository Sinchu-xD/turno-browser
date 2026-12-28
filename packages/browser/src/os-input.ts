import { spawn } from "node:child_process";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import type { CDPSession, Page } from "patchright-core";
import { settingEnv } from "./driver-patches/hook.js";
import type { Point } from "./humanize.js";
import { InputError, type InputPlayer, playwrightPlayer } from "./input-player.js";
import { type NativeHelper, nativeHelper } from "./native.js";
import type { IdentitySettings } from "./settings.js";
import { type VirtualDisplay, XVFB_SIZE } from "./virtual-display.js";

export function osInputOverride(env: NodeJS.ProcessEnv): boolean | "invalid" | undefined {
  const value = env[settingEnv("--os-input")]?.trim().toLowerCase();
  if (value === undefined) return undefined;
  if (["on", "yes", "true", "1"].includes(value)) return true;
  if (["off", "no", "false", "0"].includes(value)) return false;
  return "invalid";
}

export function osInputEnabled(settings: IdentitySettings | undefined, env: NodeJS.ProcessEnv): boolean {
  const override = osInputOverride(env);
  return typeof override === "boolean" ? override : settings?.osInput === true;
}

type Display = Pick<VirtualDisplay, "display" | "xauthority">;
// All tabs of the browser share this display, even when their helpers differ.
const needsRecovery = new WeakSet<Display>();

interface Options {
  display: Display;
  helper?: () => NativeHelper;
  log: (line: string) => void;
  takenOver?: (page: Page) => Promise<void>;
}

const KEYS = new Set([
  "Enter",
  "Tab",
  "Escape",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Backspace",
  "Delete",
  "Space",
  "Home",
  "End",
  "PageUp",
  "PageDown",
]);
type Button = "left" | "middle" | "right";
type OsEvent =
  | ({ type: "move" } & Point)
  | { type: "down" | "up"; button: Button }
  | { type: "wheel"; dx: number; dy: number }
  | { type: "key"; key: string; down: boolean }
  | { type: "char"; ch: string; holdMs?: number }
  | { type: "sleep"; ms: number };

class Exited extends InputError {
  /** True when the request had been written: the helper may have played part of it. */
  constructor(readonly sent = false) {
    super("INPUT_HELPER", "turno-input exited");
  }
}

/** One request at a time. Unsolicited notifications have no request id. */
function connect(path: string, display: Display) {
  const child = spawn(path, [], {
    env: {
      PATH: process.env.PATH,
      DISPLAY: display.display,
      XAUTHORITY: display.xauthority,
      TURNO_INPUT_BACKEND: "x11",
      TURNO_INPUT_LOCK_DIR: dirname(display.xauthority),
    },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const lines = createInterface({ input: child.stdout });
  let id = 0;
  let stopped = false;
  const held = new Set<Button>();
  let posting = false;
  let pending: { resolve: (result: Record<string, unknown>) => void; reject: (e: Error) => void } | undefined;
  const exit = () => {
    if (!stopped && (posting || held.size)) needsRecovery.add(display);
    stopped = true;
    pending?.reject(new Exited(true));
  };
  child.on("error", exit);
  child.stdin.on("error", exit);
  lines.on("close", exit);
  lines.on("line", (line) => {
    if (!pending) return;
    try {
      const reply = JSON.parse(line);
      if (reply.event) return;
      if (reply.id !== id || typeof reply.ok !== "boolean") throw Error();
      if (reply.ok) pending.resolve(reply.result);
      else pending.reject(InputError.fromReply(reply.code));
    } catch {
      pending.reject(new InputError("INPUT_HELPER", "Invalid turno-input response"));
    }
  });
  async function request(op: string, args: object = {}, duration = 0) {
    if (stopped) throw new Exited();
    if (pending) throw new InputError("INPUT_BUSY", "turno-input is already playing input");
    // SIGTERM interrupts the current sleep and lets the helper release held input.
    const timeout = setTimeout(
      () => {
        child.kill("SIGTERM");
        const force = setTimeout(() => child.kill("SIGKILL"), 2000);
        force.unref();
        child.once("exit", () => clearTimeout(force));
      },
      Math.min(2147483647, 10000 + duration),
    );
    try {
      return await new Promise<Record<string, unknown>>((resolve, reject) => {
        pending = { resolve, reject };
        child.stdin.write(`${JSON.stringify({ id: ++id, op, ...args })}\n`);
      });
    } finally {
      clearTimeout(timeout);
      pending = undefined;
    }
  }
  async function recover() {
    if (!needsRecovery.has(display)) return;
    await request("recover");
    needsRecovery.delete(display);
    held.clear();
  }
  async function release() {
    await request("releaseAll");
    held.clear();
  }
  return {
    async hello() {
      const result = await request("hello");
      // The X11 backend returns its platform and display. The record backend reports "record".
      if (
        result?.platform !== "linux" ||
        result.display !== display.display ||
        (result.backend && result.backend !== "x11")
      )
        throw new InputError("INPUT_REFUSED", "turno-input did not open the requested X11 display");
      await recover();
      await request("watch", { on: true });
    },
    async post(events: OsEvent[]) {
      const duration = events.reduce(
        (ms, e) => ms + (e.type === "sleep" ? e.ms : e.type === "char" ? (e.holdMs ?? 0) : 0),
        0,
      );
      await recover();
      posting = true;
      try {
        const result = await request("post", { events, waitMs: 500 }, duration + 500);
        if (result?.posted !== events.length) throw new InputError("INPUT_HELPER", "Incomplete turno-input post");
        for (const event of events) {
          if (event.type === "down") held.add(event.button);
          if (event.type === "up") held.delete(event.button);
        }
      } finally {
        posting = false;
      }
    },
    get dragging() {
      return held.size > 0;
    },
    async cancelDrag() {
      if (held.size && !stopped) await release();
    },
    async close() {
      if (stopped) return;
      try {
        await release();
      } finally {
        child.stdin.end();
      }
    },
  };
}

interface Metrics {
  screenX: number;
  screenY: number;
  outerWidth: number;
  outerHeight: number;
  innerWidth: number;
  innerHeight: number;
  devicePixelRatio: number;
  offsetLeft: number;
  offsetTop: number;
  scale: number;
  width: number;
  height: number;
}

export function screenPoint(m: Metrics, p: Point): Point {
  // A right side panel reduces innerWidth without moving the content's left edge.
  const d = m.devicePixelRatio;
  return {
    x: Math.round((m.screenX + (p.x - m.offsetLeft) * m.scale) * d),
    y: Math.round((m.screenY + m.outerHeight - m.innerHeight + (p.y - m.offsetTop) * m.scale) * d),
  };
}

const METRICS = `({screenX,screenY,outerWidth,outerHeight,innerWidth,innerHeight,devicePixelRatio,
  width:visualViewport?.width ?? innerWidth,height:visualViewport?.height ?? innerHeight,
  offsetLeft:visualViewport?.offsetLeft ?? 0,offsetTop:visualViewport?.offsetTop ?? 0,scale:visualViewport?.scale ?? 1})`;
// Only an element in the main document can deliver the probe to this listener.
const PROBES = `(() => {
  const {offsetLeft:x,offsetTop:y,width,height}=visualViewport;
  const points=[];
  for (const fy of [.5,.25,.75,.1,.9]) for (const fx of [.5,.25,.75,.1,.9]) {
    const point={x:x+width*fx,y:y+height*fy};
    const el=document.elementFromPoint(point.x,point.y);
    if(el && !["IFRAME","FRAME","EMBED","OBJECT"].includes(el.tagName)) points.push(point);
  }
  return points;
})()`;
// Let Chrome dispatch any pending motion from the preliminary move first.
const LISTEN = `new Promise(ready => requestAnimationFrame(()=>requestAnimationFrame(()=>{
  globalThis.probe = new Promise(resolve=>{
    const move = e => { clearTimeout(timer); resolve({x:e.clientX,y:e.clientY}); };
    const timer = setTimeout(()=>{ removeEventListener("mousemove",move,true); resolve(null); },1000);
    addEventListener("mousemove",move,{once:true,capture:true});
  });
  ready();
})))`;

function onScreen({ x, y }: Point): boolean {
  return x >= 0 && y >= 0 && x < XVFB_SIZE.width && y < XVFB_SIZE.height;
}

const sleep = (ms = 0): OsEvent => ({ type: "sleep", ms: Math.max(0, Math.round(ms)) });

/** Per-page transport, recovery budget and calibrated CSS-to-X11 transform. */
export class OsPlayer implements InputPlayer {
  private readonly cdp: InputPlayer;
  private client?: ReturnType<typeof connect>;
  private restarted = false;
  private disabled = false;
  private session?: CDPSession;
  private world?: { document: string; contextId: number };
  private mapping?: { key: string; metrics: Metrics; offset: Point };

  constructor(
    private readonly page: Page,
    private readonly options: Options,
  ) {
    this.cdp = playwrightPlayer(page);
    page.once(
      "close",
      () => void this.close().catch(() => options.log("turno-input could not release input on close")),
    );
  }

  async close() {
    this.disabled = true;
    await this.session?.detach().catch(() => {});
    await this.client?.close();
    this.client = undefined;
  }

  private async post(events: OsEvent[], fallback: () => Promise<void>): Promise<void> {
    if (this.disabled) return fallback();
    try {
      if (!this.client) {
        const helper = (this.options.helper ?? nativeHelper)();
        if (helper.state !== "ok") {
          this.disabled = true;
          this.options.log(`turno-input unavailable: ${helper.reason}. Using CDP for this page.`);
          return fallback();
        }
        this.client = connect(helper.path, this.options.display);
        try {
          await this.client.hello();
        } catch (e) {
          await this.client.close().catch(() => {});
          this.client = undefined;
          throw e;
        }
      }
      await this.client.post(events).catch((e) => {
        // The helper took the post and then exited: some of its events may already be on the
        // display. Playing them again, here or through CDP, could click or type twice, so this
        // action fails. The next one starts a new helper, or uses CDP if this was the second exit.
        if (e instanceof Exited && e.sent) {
          this.client = undefined;
          if (this.restarted) {
            this.disabled = true;
            this.options.log("turno-input exited twice. Using CDP for this page.");
          } else this.restarted = true;
          throw new InputError("INPUT_HELPER", "turno-input exited during the input; part of it may have been played");
        }
        throw e;
      });
    } catch (e) {
      if (e instanceof Exited) {
        this.client = undefined;
        if (!this.restarted) {
          this.restarted = true;
          return this.post(events, fallback);
        }
        this.disabled = true;
        this.options.log("turno-input exited twice. Using CDP for this page.");
        return fallback();
      }
      if (e instanceof InputError && e.code === "INPUT_TAKEN_OVER") await this.options.takenOver?.(this.page);
      if (e instanceof InputError && e.code === "INPUT_UNTYPABLE") return fallback();
      throw e;
    }
  }

  async prepare() {
    if (this.disabled || this.client?.dragging) return;
    try {
      await this.calibrate();
    } catch (error) {
      // A failed post may already have played events. Only measurement failures use CDP.
      if (error instanceof InputError) throw error;
      await this.close();
      this.options.log("Could not calibrate the pointer. Using CDP for this page.");
    }
  }

  private async calibrate() {
    await this.page.bringToFront();
    this.session ??= await this.page.context().newCDPSession(this.page);
    const session = this.session;
    const { bounds, windowId } = await session.send("Browser.getWindowForTarget");
    const { frameTree } = await session.send("Page.getFrameTree");
    const { id: frameId, loaderId } = frameTree.frame;
    const document = JSON.stringify([frameId, loaderId]);
    if (this.world?.document !== document) {
      const { executionContextId } = await session.send("Page.createIsolatedWorld", {
        frameId,
        worldName: "turno-input",
      });
      this.world = { document, contextId: executionContextId };
    }
    const { contextId } = this.world;
    const evaluate = async (expression: string) => {
      const { result, exceptionDetails } = await session.send("Runtime.evaluate", {
        contextId,
        expression,
        returnByValue: true,
        awaitPromise: true,
        timeout: 2000,
      });
      if (exceptionDetails) throw new Error("Could not read the viewport");
      return result.value;
    };
    const metrics: Metrics = await evaluate(METRICS);
    const key = JSON.stringify([windowId, bounds, metrics]);
    if (this.mapping?.key === key) return;
    const candidates: Point[] = await evaluate(PROBES);
    const probe = candidates.map((p) => screenPoint(metrics, p)).find(onScreen);
    if (!probe) throw new Error("No visible probe in the main document");
    // X11 may send nothing when asked to move to the current point.
    const away = { ...probe, x: probe.x + (probe.x + 1 < XVFB_SIZE.width ? 1 : -1) };
    await this.post([{ type: "move", ...away }], async () => {});
    if (this.disabled) return;
    await evaluate(LISTEN);
    await this.post([{ type: "move", ...probe }], async () => {});
    if (this.disabled) return;
    const seen: Point | null = await evaluate("globalThis.probe");
    if (!seen) throw new Error("No pointer event during calibration");
    const measured = screenPoint(metrics, seen);
    this.mapping = { key, metrics, offset: { x: probe.x - measured.x, y: probe.y - measured.y } };
  }

  private position(x: number, y: number, intermediate: boolean): OsEvent {
    if (!this.mapping) throw new InputError("INPUT_HELPER", "Missing turno-input calibration");
    const { metrics, offset } = this.mapping;
    const point = screenPoint(metrics, { x, y });
    const target = { x: point.x + offset.x, y: point.y + offset.y };
    if (intermediate) {
      // Intersect the calibrated viewport and Xvfb in physical pixels. The far edge is exclusive.
      const origin = screenPoint(metrics, { x: metrics.offsetLeft, y: metrics.offsetTop });
      const left = origin.x + offset.x;
      const top = origin.y + offset.y;
      const scale = metrics.devicePixelRatio * metrics.scale;
      const right = Math.min(XVFB_SIZE.width, left + Math.round(metrics.width * scale));
      const bottom = Math.min(XVFB_SIZE.height, top + Math.round(metrics.height * scale));
      if (right <= Math.max(0, left) || bottom <= Math.max(0, top))
        throw new InputError("INPUT_REFUSED", "The viewport is outside the virtual screen");
      return {
        type: "move",
        x: Math.max(0, left, Math.min(target.x, right - 1)),
        y: Math.max(0, top, Math.min(target.y, bottom - 1)),
      };
    }
    if (
      x < metrics.offsetLeft ||
      y < metrics.offsetTop ||
      x >= metrics.offsetLeft + metrics.width ||
      y >= metrics.offsetTop + metrics.height ||
      !onScreen(target)
    )
      throw new InputError("INPUT_REFUSED", "Pointer target outside the visible viewport or virtual screen");
    return { type: "move", ...target };
  }

  moveIntermediate(x: number, y: number) {
    return this.moveTo(x, y, true);
  }

  move(x: number, y: number) {
    return this.moveTo(x, y, false);
  }

  private async moveTo(x: number, y: number, intermediate: boolean) {
    if (this.disabled) return this.cdp.move(x, y);
    try {
      await this.post([this.position(x, y, intermediate)], () => this.cdp.move(x, y));
    } catch (error) {
      // A coordinate drag stops here on an invalid point, before the caller reaches up().
      await this.client?.cancelDrag();
      throw error;
    }
  }

  async click(x: number, y: number, options: Parameters<InputPlayer["click"]>[2] = {}) {
    await this.prepare();
    if (this.disabled) return this.cdp.click(x, y, options);
    const { button = "left", clickCount = 1, delay } = options;
    const events = [this.position(x, y, false)];
    for (let i = 0; i < clickCount; i++) events.push({ type: "down", button }, sleep(delay), { type: "up", button });
    await this.post(events, () => this.cdp.click(x, y, options));
  }

  async down(options: Parameters<InputPlayer["down"]>[0] = {}) {
    await this.post([{ type: "down", button: options.button ?? "left" }], () => this.cdp.down(options));
  }
  async up(options: Parameters<InputPlayer["up"]>[0] = {}) {
    await this.post([{ type: "up", button: options.button ?? "left" }], () => this.cdp.up(options));
  }
  async wheel(dx: number, dy: number) {
    if (!this.disabled) await this.page.bringToFront();
    // planWheel splits a scroll into steps of about 100 CSS pixels. Even a short scroll
    // needs one whole notch on the dominant axis.
    const size = Math.max(Math.abs(dx), Math.abs(dy));
    const notches = (delta: number) =>
      Math.sign(delta) * Math.round(Math.abs(delta) / (size && size < 50 ? size : 100));
    await this.post([{ type: "wheel", dx: notches(dx), dy: notches(dy) }], () => this.cdp.wheel(dx, dy));
  }

  async press(key: string, options?: { delay?: number }) {
    if (!KEYS.has(key) && [...key].length !== 1) return this.cdp.press(key, options);
    if (!this.disabled) await this.page.bringToFront();
    const events: OsEvent[] = KEYS.has(key)
      ? [{ type: "key", key, down: true }, sleep(options?.delay), { type: "key", key, down: false }]
      : [{ type: "char", ch: key, holdMs: Math.max(0, Math.round(options?.delay ?? 0)) }];
    await this.post(events, () => this.cdp.press(key, options));
  }

  async insertText(text: string) {
    // Text insertion is literal. X11 maps tabs and line breaks to focus and submit keys.
    if (this.disabled || /\p{Cc}/u.test(text)) return this.cdp.insertText(text);
    await this.page.bringToFront();
    for (const ch of text) await this.post([{ type: "char", ch }], () => this.cdp.insertText(ch));
  }
}
