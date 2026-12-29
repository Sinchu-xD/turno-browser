import { AsyncLocalStorage } from "node:async_hooks";
import type { Page } from "patchright-core";
import type { Box, Point } from "./humanize.js";

/** A stalled browser read changes transport only for the current display action. */
export const displayAction = new AsyncLocalStorage<{ timeout: number; cdp: boolean; modal?: boolean }>();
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
