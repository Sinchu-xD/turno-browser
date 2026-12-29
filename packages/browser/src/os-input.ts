import { spawn } from "node:child_process";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import type { CDPSession, Page } from "patchright-core";
import { settingEnv } from "./driver-patches/hook.js";
import type { Box, Point } from "./humanize.js";
import {
  InputError,
  type InputPlayer,
  playwrightPlayer,
  boundBrowserCall,
  BrowserTimeout,
  displayAction,
  scopedCdp,
  checkInputPage,
} from "./input-player.js";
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
const dragging = new WeakSet<Display>();

interface Options {
  display: Display;
  helper?: () => NativeHelper;
  dialog?: () => boolean;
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

class RecoveryRefused extends InputError {}

class Exited extends InputError {
  /** True when the request had been written: the helper may have played part of it. */
  constructor(readonly sent = false) {
    super("INPUT_HELPER", "turno-input exited");
  }
}

const PERSON_TOOK_OVER = "when a person took over";
const DOUBLE_ESCAPE = "after double Escape";

/** One request at a time. Unsolicited notifications have no request id. */
function connect(path: string, display: Display, dragEnded: (reason?: string) => void, log: Options["log"]) {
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
  let lostDrag = false;
  let killed = false;
  let person = false;
  let releasing: Promise<void> | undefined;
  const held = new Set<Button>();
  let posting = false;
  let pending: { resolve: (result: Record<string, unknown>) => void; reject: (e: Error) => void } | undefined;
  function clearHeld(reason?: string) {
    if (!held.size) return;
    dragging.delete(display);
    held.clear();
    dragEnded(reason);
  }
  const exit = () => {
    if (held.size) lostDrag = true;
    if (!stopped && (posting || held.size)) needsRecovery.add(display);
    clearHeld("when turno-input exited");
    stopped = true;
    pending?.reject(new Exited(posting));
  };
  child.on("error", exit);
  child.stdin.on("error", exit);
  lines.on("close", exit);
  lines.on("line", (line) => {
    try {
      const reply = JSON.parse(line);
      // Release even if no further call arrives. A drag in progress checks
      // the reason when it resumes after a pause between posts.
      if (reply.event === "user-input") {
        if (posting) person = true;
        else if (held.size && !pending)
          void cancelDrag(PERSON_TOOK_OVER).catch(() => log("turno-input could not release a drag on takeover"));
      }
      // Double Escape already releases the buttons in the helper.
      if (reply.event === "kill") {
        killed = true;
        clearHeld(DOUBLE_ESCAPE);
      }
      if (reply.event || !pending) return;
      if (reply.id !== id || typeof reply.ok !== "boolean") throw Error();
      if (reply.ok) pending.resolve(reply.result);
      else pending.reject(InputError.fromReply(reply.code));
    } catch {
      pending?.reject(new InputError("INPUT_HELPER", "Invalid turno-input response"));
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
    try {
      await request("recover");
    } catch (error) {
      if (!(error instanceof InputError && error.code === "INPUT_REFUSED")) throw error;
      needsRecovery.delete(display);
      throw new RecoveryRefused("INPUT_REFUSED", "Display recovery refused");
    }
    needsRecovery.delete(display);
    clearHeld();
  }
  async function release(reason?: string) {
    await request("releaseAll");
    clearHeld(reason);
  }
  function cancelDrag(reason?: string): Promise<void> {
    if (releasing) return releasing;
    if (!held.size || stopped) return Promise.resolve();
    releasing = release(reason)
      .catch((error) => {
        needsRecovery.add(display);
        clearHeld(reason);
        child.kill("SIGTERM");
        throw error;
      })
      .finally(() => {
        releasing = undefined;
      });
    return releasing;
  }
  return {
    async hello(recoveryOnly: boolean) {
      const result = await request("hello");
      // The X11 backend returns its platform and display. The record backend reports "record".
      if (
        result?.platform !== "linux" ||
        result.display !== display.display ||
        (result.backend && result.backend !== "x11")
      )
        throw new InputError("INPUT_REFUSED", "turno-input did not open the requested X11 display");
      await recover();
      if (!recoveryOnly) await request("watch", { on: true });
    },
    async post(events: OsEvent[], check: () => void) {
      const duration = events.reduce(
        (ms, e) => ms + (e.type === "sleep" ? e.ms : e.type === "char" ? (e.holdMs ?? 0) : 0),
        0,
      );
      if (releasing) await releasing;
      await recover();
      check();
      posting = true;
      killed = false;
      person = false;
      try {
        const result = await request("post", { events, waitMs: 500 }, duration + 500);
        if (killed) throw InputError.fromReply("INPUT_TAKEN_OVER");
        if (result?.posted !== events.length) throw new InputError("INPUT_HELPER", "Incomplete turno-input post");
        for (const event of events) {
          if (event.type === "down") {
            held.add(event.button);
            dragging.add(display);
          }
          if (event.type === "up" && held.has(event.button)) {
            if (held.size === 1) clearHeld();
            else held.delete(event.button);
          }
        }
        // A press may already have completed before the stop reached the helper.
        if (person && held.size) throw InputError.fromReply("INPUT_TAKEN_OVER");
      } finally {
        posting = false;
      }
    },
    get dragging() {
      return held.size > 0;
    },
    get lostDrag() {
      return lostDrag;
    },
    cancelDrag,
    async close() {
      if (stopped) return;
      try {
        await (releasing ?? release());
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
  private pointer?: Point;
  private restarted = false;
  private disabled = false;
  private session?: CDPSession;
  private world?: { document: string; contextId: number };
  private mapping?: { key: string; metrics: Metrics; offset: Point };

  constructor(
    private readonly page: Page,
    private readonly options: Options,
  ) {
    this.cdp = scopedCdp(page, playwrightPlayer(page));
    page.once(
      "close",
      () => void this.close().catch(() => options.log("turno-input could not release input on close")),
    );
  }

  get usingCdp() {
    return this.disabled || displayAction.getStore()?.cdp === true;
  }

  get dragging() {
    return this.client?.dragging ?? false;
  }

  private dragEnded?: (reason?: string) => void;
  private takeover?: "pending" | "reported";
  private continuingDrag = false;

  onDragEnd(listener: (reason?: string) => void) {
    this.dragEnded = listener;
  }

  async reportDragTakeover() {
    if (this.takeover !== "pending") return false;
    await this.notifyTakeover();
    return true;
  }

  private async notifyTakeover() {
    this.takeover = "reported";
    await this.options.takenOver?.(this.page);
  }

  async releaseDrag() {
    if (this.client?.lostDrag) return this.recoverExit();
    await this.client?.cancelDrag();
  }

  private async recoverExit() {
    this.client = undefined;
    const last = this.restarted;
    this.restarted = true;
    try {
      // The final helper only releases keys and buttons. It never receives a post.
      await this.open(last);
    } catch {
      this.disable(last ? "exited twice and recovery failed" : "could not restart");
    }
    if (last) this.disable("exited twice");
  }

  private checkInput() {
    checkInputPage(this.page);
    const action = displayAction.getStore();
    if (action?.modal || this.options.dialog?.()) {
      if (action) action.modal = true;
      throw new InputError("INPUT_REFUSED", "A dialog interrupted input on this page");
    }
  }

  private checkDrag() {
    if (dragging.has(this.options.display) && !this.client?.dragging)
      throw new InputError("INPUT_BUSY", "Another tab has a mouse button held on this display");
  }

  private async focus() {
    this.checkInput();
    if (this.usingCdp) return;
    this.checkDrag();
    try {
      await boundBrowserCall(this.page.bringToFront(), displayAction.getStore()?.timeout ?? 3000);
    } catch (error) {
      if (!(error instanceof BrowserTimeout) || this.dragging) throw error;
      this.timeoutFallback();
    }
  }

  private timeoutFallback() {
    const action = displayAction.getStore();
    if (action) action.cdp = true;
    else this.disabled = true;
    this.options.log("Chrome input preparation timed out. Using CDP.");
  }

  async close() {
    this.disabled = true;
    if (this.session) await boundBrowserCall(this.session.detach(), 1000).catch(() => {});
    await this.client?.close();
    this.client = undefined;
  }

  private disable(reason: string) {
    if (this.disabled) return;
    this.disabled = true;
    this.options.log(`turno-input ${reason}. Using CDP for this page.`);
  }

  private async open(recoveryOnly = false) {
    const helper = (this.options.helper ?? nativeHelper)();
    if (helper.state !== "ok") {
      this.disable(`unavailable: ${helper.reason}`);
      return;
    }
    const client = connect(
      helper.path,
      this.options.display,
      (reason) => {
        // A continuing post reports a takeover itself. A helper error still
        // needs a separate notice that the drag ended.
        const takeover = reason === PERSON_TOOK_OVER || reason === DOUBLE_ESCAPE;
        const pending = this.continuingDrag && takeover ? undefined : reason;
        if (pending === PERSON_TOOK_OVER) this.takeover = "pending";
        this.dragEnded?.(pending);
      },
      this.options.log,
    );
    try {
      await client.hello(recoveryOnly);
      if (recoveryOnly) await client.close();
      else this.client = client;
    } catch (error) {
      await client.close().catch(() => {});
      if (error instanceof RecoveryRefused) return this.disable("recovery refused");
      throw error;
    }
  }

  private async post(events: OsEvent[], fallback: () => Promise<void>): Promise<void> {
    try {
      this.checkInput();
      if (this.dragging && this.usingCdp)
        throw new InputError("INPUT_REFUSED", "Cannot continue a native drag over CDP");
      if (this.usingCdp) return fallback();
      this.checkDrag();
      // A popup can take focus between two steps. Keep the original mapping
      // while a button is held so a probe cannot move the drag.
      this.continuingDrag = this.dragging;
      if (this.continuingDrag) await this.focus();
      if (!this.client) await this.open();
      if (!this.client) return fallback();
      await this.client.post(events, () => {
        this.checkInput();
        if (this.continuingDrag && !this.dragging) throw InputError.fromReply("INPUT_TAKEN_OVER");
      });
    } catch (e) {
      if (e instanceof RecoveryRefused) {
        this.disable("recovery refused");
        return fallback();
      }
      if (e instanceof Exited) {
        if (e.sent || this.client?.lostDrag) {
          await this.recoverExit();
          // A written post may already have played events. Never repeat it.
          if (e.sent)
            throw new InputError(
              "INPUT_HELPER",
              "turno-input exited during the input; part of it may have been played",
            );
          // The helper can exit between the last drag check and the post.
          if (events.some((event) => event.type === "move" || event.type === "up"))
            throw new InputError("INPUT_REFUSED", "turno-input exited with a button held. Start a new drag.");
          if (!this.disabled) return this.post(events, fallback);
        } else {
          this.client = undefined;
          if (!this.restarted) {
            this.restarted = true;
            return this.post(events, fallback);
          }
          this.disable("exited twice");
        }
        return fallback();
      }
      if (e instanceof InputError && e.code === "INPUT_UNTYPABLE") return fallback();
      const takenOver = e instanceof InputError && e.code === "INPUT_TAKEN_OVER";
      // A post may stop before or during playback. Confirm release in both cases.
      try {
        if (this.dragging) await this.client?.cancelDrag();
      } finally {
        if (takenOver) await this.notifyTakeover();
      }
      throw e;
    } finally {
      this.continuingDrag = false;
    }
  }

  async prepare(target?: Point) {
    this.checkInput();
    if (this.usingCdp || this.client?.dragging) return;
    this.checkDrag();
    try {
      await this.calibrate(target);
    } catch (error) {
      // A failed post may already have played events. Only measurement failures use CDP.
      if (error instanceof InputError) throw error;
      if (error instanceof BrowserTimeout) return this.timeoutFallback();
      await this.close();
      this.options.log("Could not calibrate the pointer. Using CDP for this page.");
    }
  }

  private async calibrate(target?: Point) {
    // Bound individual reads so a late result cannot resume a timed-out probe.
    const end = Date.now() + (displayAction.getStore()?.timeout ?? 3000);
    const read = <T>(task: Promise<T>) => boundBrowserCall(task, end - Date.now());
    await read(this.page.bringToFront());
    this.session ??= await read(this.page.context().newCDPSession(this.page));
    const session = this.session;
    const { bounds, windowId } = await read(session.send("Browser.getWindowForTarget"));
    const { frameTree } = await read(session.send("Page.getFrameTree"));
    const { id: frameId, loaderId } = frameTree.frame;
    const document = JSON.stringify([frameId, loaderId]);
    if (this.world?.document !== document) {
      const { executionContextId } = await read(
        session.send("Page.createIsolatedWorld", {
          frameId,
          worldName: "turno-input",
        }),
      );
      this.world = { document, contextId: executionContextId };
    }
    const { contextId } = this.world;
    const evaluate = async (expression: string) => {
      const { result, exceptionDetails } = await read(
        session.send("Runtime.evaluate", {
          contextId,
          expression,
          returnByValue: true,
          awaitPromise: true,
          timeout: 2000,
        }),
      );
      if (exceptionDetails) throw new Error("Could not read the viewport");
      return result.value;
    };
    const metrics: Metrics = await evaluate(METRICS);
    const key = JSON.stringify([windowId, bounds, metrics]);
    if (this.mapping?.key === key) return;
    const candidates: Point[] = await evaluate(PROBES);
    // Prefer a point away from the upcoming target so the probe does not hover it.
    if (target) {
      const distance = (p: Point) => Math.hypot(p.x - target.x, p.y - target.y);
      candidates.sort((a, b) => distance(b) - distance(a));
    }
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

  private viewport() {
    if (!this.mapping) throw new InputError("INPUT_HELPER", "Missing turno-input calibration");
    const { metrics: m, offset } = this.mapping;
    const origin = screenPoint(m, { x: m.offsetLeft, y: m.offsetTop });
    const left = origin.x + offset.x;
    const top = origin.y + offset.y;
    const scale = m.devicePixelRatio * m.scale;
    // The physical bounds are half-open. Use the same intersection for curves and element targets.
    const screen = {
      left: Math.max(0, left),
      top: Math.max(0, top),
      right: Math.min(XVFB_SIZE.width, left + Math.round(m.width * scale)),
      bottom: Math.min(XVFB_SIZE.height, top + Math.round(m.height * scale)),
    };
    return {
      screen,
      x: m.offsetLeft + (screen.left - left) / scale,
      y: m.offsetTop + (screen.top - top) / scale,
      width: (screen.right - screen.left) / scale,
      height: (screen.bottom - screen.top) / scale,
    };
  }

  async visibleBox(box: Box): Promise<Box | undefined> {
    await this.prepare({ x: box.x + box.width / 2, y: box.y + box.height / 2 });
    if (this.usingCdp) return box;
    const view = this.viewport();
    const x = Math.max(box.x, view.x);
    const y = Math.max(box.y, view.y);
    const width = Math.min(box.x + box.width, view.x + view.width) - x;
    const height = Math.min(box.y + box.height, view.y + view.height) - y;
    return width >= 1 && height >= 1 ? { x, y, width, height } : undefined;
  }

  private position(x: number, y: number, intermediate: boolean): OsEvent {
    if (!this.mapping) throw new InputError("INPUT_HELPER", "Missing turno-input calibration");
    const { metrics, offset } = this.mapping;
    const point = screenPoint(metrics, { x, y });
    const target = { x: point.x + offset.x, y: point.y + offset.y };
    if (intermediate) {
      const { left, top, right, bottom } = this.viewport().screen;
      if (right <= left || bottom <= top)
        throw new InputError("INPUT_REFUSED", "The viewport is outside the virtual screen");
      return {
        type: "move",
        x: Math.max(left, Math.min(target.x, right - 1)),
        y: Math.max(top, Math.min(target.y, bottom - 1)),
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

  async move(x: number, y: number) {
    await this.moveTo(x, y, false);
    this.pointer = { x, y };
  }

  private async moveTo(x: number, y: number, intermediate: boolean) {
    if (this.usingCdp && !this.dragging) return this.cdp.move(x, y);
    try {
      await this.post([this.position(x, y, intermediate)], () => this.cdp.move(x, y));
    } catch (error) {
      // A coordinate drag stops here on an invalid point, before the caller reaches up().
      await this.client?.cancelDrag();
      throw error;
    }
  }

  async click(x: number, y: number, options: Parameters<InputPlayer["click"]>[2] = {}) {
    if (!this.dragging) await this.prepare({ x, y });
    if (this.usingCdp && !this.dragging) {
      await this.cdp.click(x, y, options);
      this.pointer = { x, y };
      return;
    }
    const { button = "left", clickCount = 1, delay } = options;
    const events = [this.position(x, y, false)];
    for (let i = 0; i < clickCount; i++) events.push({ type: "down", button }, sleep(delay), { type: "up", button });
    await this.post(events, () => this.cdp.click(x, y, options));
    this.pointer = { x, y };
  }

  private async pointerPost(event: OsEvent, fallback: () => Promise<void>) {
    // A tab switch or a movement outside this player can change both focus and
    // the display pointer. Restore the page's point under the same X11 lock.
    if (this.client?.dragging) return this.post([event], fallback);
    if (!this.pointer && event.type !== "wheel") return fallback();
    if (!this.usingCdp) await this.prepare(this.pointer);
    const cdp = async () => {
      if (this.pointer) await this.cdp.move(this.pointer.x, this.pointer.y);
      await fallback();
    };
    if (this.usingCdp) return cdp();
    const view = this.viewport();
    const point = this.pointer ?? { x: view.x + view.width / 2, y: view.y + view.height / 2 };
    await this.post([this.position(point.x, point.y, false), event], cdp);
  }

  async down(options: Parameters<InputPlayer["down"]>[0] = {}) {
    await this.pointerPost({ type: "down", button: options.button ?? "left" }, () => this.cdp.down(options));
    this.takeover = undefined;
  }
  async up(options: Parameters<InputPlayer["up"]>[0] = {}) {
    // A late up must leave the person's pointer and buttons alone until a new down.
    if (this.takeover === "reported" && !this.dragging) return;
    try {
      await this.pointerPost({ type: "up", button: options.button ?? "left" }, () => this.cdp.up(options));
    } catch (error) {
      // A cancelled call or an open dialog can prevent a normal post. Cleanup
      // must still reach the helper that holds the button.
      await this.releaseDrag();
      throw error;
    }
  }
  // Headed Chrome on Xvfb scrolls 120 CSS pixels per notch (os-input-chrome.test.ts).
  readonly wheelPixels = 120;

  async wheel(dx: number, dy: number) {
    // Even a short scroll needs one whole notch on the dominant axis.
    const size = Math.max(Math.abs(dx), Math.abs(dy));
    const notches = (delta: number) =>
      Math.sign(delta) * Math.round(Math.abs(delta) / (size && size < this.wheelPixels / 2 ? size : this.wheelPixels));
    await this.pointerPost({ type: "wheel", dx: notches(dx), dy: notches(dy) }, () => this.cdp.wheel(dx, dy));
  }

  async press(key: string, options?: { delay?: number }) {
    if (key === "\t") key = "Tab";
    else if (key === "\n" || key === "\r") key = "Enter";
    else if (/^\p{Cc}$/u.test(key)) return this.cdp.press(key, options);
    if (!KEYS.has(key) && [...key].length !== 1) return this.cdp.press(key, options);
    if (!this.dragging) await this.focus();
    const events: OsEvent[] = KEYS.has(key)
      ? [{ type: "key", key, down: true }, sleep(options?.delay), { type: "key", key, down: false }]
      : [{ type: "char", ch: key, holdMs: Math.max(0, Math.round(options?.delay ?? 0)) }];
    await this.post(events, () => this.cdp.press(key, options));
  }

  async insertText(text: string) {
    // Text insertion is literal. X11 maps tabs and line breaks to focus and submit keys.
    if (this.usingCdp || /\p{Cc}/u.test(text)) return this.cdp.insertText(text);
    for (const ch of text) {
      if (!this.dragging) await this.focus();
      await this.post([{ type: "char", ch }], () => this.cdp.insertText(ch));
    }
  }
}
