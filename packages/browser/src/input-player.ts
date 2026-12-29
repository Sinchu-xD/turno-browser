import { AsyncLocalStorage } from "node:async_hooks";
import type { Page } from "patchright-core";
import type { Box, Point } from "./humanize.js";

/** A stalled browser read changes transport only for the current display action. */
export const displayAction = new AsyncLocalStorage<{
  timeout: number;
  cdp: boolean;
  modal?: boolean;
  modalAbort?: AbortController;
  signal?: AbortSignal;
  pending: Set<Page>;
}>();

export function checkInputPage(page: Page) {
  const action = displayAction.getStore();
  if (!action) return;
  if (action.modal) throw new InputError("INPUT_REFUSED", "A dialog interrupted input on this page");
  if (action.signal?.aborted) throw new InputError("INPUT_REFUSED", "The input action was cancelled");
  if (action.pending.has(page))
    throw new InputError("INPUT_BUSY", "A cancelled input on this page is still unconfirmed");
}

// Once Chrome has the command we cannot recall it. Ordinarily keep the display
// until it settles. On cancellation, isolate this target until settlement or close.
async function submit<T>(page: Page, run: () => Promise<T>): Promise<T> {
  checkInputPage(page);
  const action = displayAction.getStore();
  const signal = action?.signal;
  if (!action || !signal) return run();
  let cancel!: () => void;
  const sent = run();
  const aborted = new Promise<never>((_, reject) => {
    cancel = () => {
      action.pending.add(page);
      const clear = () => {
        action.pending.delete(page);
        page.off?.("close", clear);
      };
      page.once("close", clear);
      void sent.then(clear, clear);
      reject(new InputError("INPUT_REFUSED", "Cancelled while waiting for Chrome to confirm input"));
    };
    if (signal.aborted) cancel();
    else signal.addEventListener("abort", cancel, { once: true });
  });
  try {
    return await Promise.race([sent, aborted]);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

const commands = new Set([
  "move",
  "down",
  "up",
  "wheel",
  "click",
  "dblclick",
  "hover",
  "dragTo",
  "press",
  "insertText",
  "type",
  "fill",
  "pressSequentially",
  "setChecked",
  "selectOption",
  "focus",
]);

const pointerActions = new Set(["click", "dblclick", "hover", "dragTo", "setChecked"]);

/** Only action methods submit input. Leave reads and synchronous locator methods alone. */
export function scopedCdp<T extends object>(page: Page, target: T, positioned?: () => void): T {
  return new Proxy(target, {
    get(object, key) {
      const method = Reflect.get(object, key, object);
      if (typeof method !== "function") return method;
      if (typeof key !== "string" || !commands.has(key)) return method.bind(object);
      return (...args: unknown[]) =>
        submit(page, () => {
          const result = Promise.resolve(method.apply(object, args));
          if (!positioned || !pointerActions.has(key) || (args.at(-1) as { trial?: boolean } | undefined)?.trial)
            return result;
          return result.then((value) => {
            positioned();
            return value;
          });
        });
    },
  });
}

export class BrowserTimeout extends Error {}

export function boundBrowserCall<T>(task: Promise<T>, ms = displayAction.getStore()?.timeout): Promise<T> {
  if (ms === undefined) return task;
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new BrowserTimeout("Timed out waiting for Chrome input")), Math.max(1, ms));
  });
  return Promise.race([task, deadline]).finally(() => clearTimeout(timer));
}

export type InputPlayer = Pick<Page["mouse"], "move" | "down" | "up" | "click" | "wheel"> &
  Pick<Page["keyboard"], "press" | "insertText"> & {
    readonly wheelPixels?: number;
    readonly dragging?: boolean;
    readonly usingCdp?: boolean;
    releaseDrag?(): Promise<void>;
    /** Notify the host if a person interrupted the drag between steps of this action. */
    reportDragTakeover?(): Promise<boolean>;
    /** The last button was released. A reason marks an interrupted drag. */
    onDragEnd?(listener: (reason?: string) => void): void;
    /** Refresh the screen mapping before playing a pointer path. */
    prepare?(target?: Point): Promise<void>;
    /** Prepare the page and return the part of a target reachable on the display. */
    visibleBox?(box: Box): Promise<Box | undefined>;
    /** A curve may leave the viewport between two visible endpoints. */
    moveIntermediate?(x: number, y: number): Promise<void>;
  };

export function playwrightPlayer(page: Page): InputPlayer {
  return {
    move: (...args) => page.mouse.move(...args),
    down: (...args) => page.mouse.down(...args),
    up: (...args) => page.mouse.up(...args),
    click: (...args) => page.mouse.click(...args),
    wheel: (...args) => page.mouse.wheel(...args),
    press: (...args) => page.keyboard.press(...args),
    insertText: (...args) => page.keyboard.insertText(...args),
  };
}

const CODES = ["INPUT_REFUSED", "INPUT_BUSY", "INPUT_UNTYPABLE", "INPUT_TAKEN_OVER", "INPUT_HELPER"] as const;
type InputCode = (typeof CODES)[number];

export class InputError extends Error {
  constructor(
    readonly code: InputCode,
    message: string,
  ) {
    super(`[${code}] ${message}`);
  }

  static fromReply(code: InputCode): InputError {
    // The helper's message may quote text being typed.
    return new InputError(CODES.includes(code) ? code : "INPUT_HELPER", "turno-input could not play the input");
  }
}
