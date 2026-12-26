import { type Browser, type Page, chromium } from "patchright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type OverlayCommand, cursorOverlay } from "../src/agent-cursor-overlay.js";
import { chromeEnv } from "../src/settings.js";
import { chromeUnavailable } from "./helpers/chrome.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * The stroke that searches down to the target, on a real Google Chrome (headless): which blocks
 * it runs over, and in what order.
 */

const reason = chromeUnavailable();

// Ten rows (row 8 two blocks, the right one 6 px higher), then on the target's row a block to its
// left and one to its right, then two rows below. `between` goes after the rows in the document.
const rowsOf = (
  between = "",
) => `<style>body { margin: 0; font: 14px sans-serif } .b { position: absolute; margin: 0; left: 20px; width: 300px; height: 24px }</style>
${Array.from({ length: 10 }, (_, i) => (i === 8 ? "" : `<blockquote class="b" style="top: ${10 + i * 40}px">row ${i}</blockquote>`)).join("")}
<blockquote class="b" style="top: 336px; width: 100px">row 8</blockquote><blockquote class="b" style="top: 330px; left: 200px; width: 100px">row 8</blockquote>
${between}<blockquote class="b" style="top: 420px; width: 100px">left</blockquote>
<button id="target" style="position: absolute; left: 200px; top: 420px; width: 120px; height: 30px">Go</button>
<blockquote class="b" style="top: 420px; left: 400px; width: 100px">right</blockquote>
<blockquote class="b" style="top: 480px">below</blockquote><blockquote class="b" style="top: 520px">below</blockquote>`;
const ROWS = rowsOf();
/** Rows 4 to 9 (row 8 left block first) and the block to the target's left, in reading order. */
const BEFORE = [
  ...[4, 5, 6, 7].map((i) => ({ x: 20, y: 10 + i * 40 })),
  { x: 20, y: 336 },
  { x: 200, y: 330 },
  { x: 20, y: 370 },
  { x: 20, y: 420 },
];

/** The overlay's stroke and ring, from the utility world where its state lives. */
function overlay(page: Page) {
  return page.evaluate(() => {
    const p = (window as unknown as Record<string, any>).__turnoAgentCursor;
    return { strokes: p.strokes, stroke: p.stroke, ring: p.rings.get("s1")?.classList.contains("show") ?? false };
  });
}

describe.skipIf(reason)(`the stroke with a real Chrome${reason ? ` (skipped: ${reason})` : ""}`, () => {
  let home: Sandbox;
  let browser: Browser;
  beforeAll(async () => {
    home = sandbox();
    browser = await chromium.launch({ channel: "chrome", headless: true, env: chromeEnv(home.env) });
  });
  afterAll(async () => {
    await browser?.close();
    home?.cleanup();
  });
  const send = (page: Page, commands: OverlayCommand[]) => page.evaluate(cursorOverlay, commands);
  const rows = async (html = ROWS) => {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    await page.setContent(html);
    return { page, box: (await page.locator("#target").boundingBox())! };
  };
  /** Each look at a block in view costs `ms` more, in the overlay's world. */
  const slow = (page: Page, ms: number) =>
    page.evaluate((ms) => {
      const own = Element.prototype.checkVisibility;
      Element.prototype.checkVisibility = function (o) {
        for (const t = performance.now(); o && performance.now() - t < ms; );
        return own.call(this, o);
      };
    }, ms);

  it("runs in reading order over the eight blocks nearest before the target, never one after it, and lands on it", async () => {
    const { page, box } = await rows();
    await send(page, [{ op: "stroke", key: "s1", box, ms: 2000 }]);
    await expect.poll(async () => (await overlay(page)).stroke?.drawn).toBe(8);
    const { strokes, stroke } = await overlay(page);
    expect(strokes).toBe(1);
    // In view: the eleven blocks of the ten rows, the three of the target's row and two below.
    expect(stroke).toMatchObject({ inView: 16, drawn: 8, ms: 2000 });
    expect(stroke.boxes).toEqual([...BEFORE, { x: box.x, y: box.y }]);
    await page.close();
  });

  it("looks only at the elements near the target, however long the page, and skips hidden ones and SVGs", async () => {
    const { page, box } = await rows(`<b></b>`.repeat(30000) + ROWS);
    await send(page, [{ op: "stroke", key: "s1", box, ms: 2000 }]);
    await expect.poll(async () => (await overlay(page)).stroke?.drawn).toBe(8);
    expect((await overlay(page)).stroke.looked).toBeLessThanOrEqual(4000);
    const hidden = `<div hidden>${"<i></i>".repeat(30000)}</div><svg>${"<path d='M0 0h1'/>".repeat(5000)}</svg>`;
    const between = await rows(rowsOf(hidden));
    await send(between.page, [{ op: "stroke", key: "s1", box: between.box, ms: 2000 }]);
    await expect.poll(async () => (await overlay(between.page)).stroke?.drawn).toBe(8);
    await Promise.all([page.close(), between.page.close()]);
  });

  it("stops looking once it found 600 blocks", async () => {
    const grid = `<ul style="display: grid; grid-template-columns: repeat(36, 20px); margin: 0">${"<li style='height: 12px'></li>".repeat(1000)}</ul>`;
    const { page, box } = await rows(`${grid}<button id="target" style="position: absolute; top: 500px">Go</button>`);
    await send(page, [{ op: "stroke", key: "s1", box, ms: 2000 }]);
    await expect.poll(async () => (await overlay(page)).stroke?.looked).toBeLessThan(700);
    await page.close();
  });

  it("looks in slices of at most 4 ms, and gives way to input", async () => {
    const { page, box } = await rows();
    await slow(page, 5);
    await send(page, [{ op: "stroke", key: "s1", box, ms: 2000 }]);
    await expect.poll(async () => (await overlay(page)).stroke?.drawn).toBe(8);
    // One look past the deadline at most: 4 ms, 5 ms more, and a margin.
    expect((await overlay(page)).stroke.longest).toBeLessThan(15);
    // While input waits it looks at nothing, and a search that outlasts the stroke draws nothing.
    const input = await rows();
    await input.page.evaluate(() => {
      const nav = navigator as unknown as { scheduling?: object };
      const scheduling = nav.scheduling ?? {};
      Object.defineProperty(scheduling, "isInputPending", { value: () => true });
      Object.defineProperty(navigator, "scheduling", { value: scheduling });
    });
    await send(input.page, [{ op: "stroke", key: "s1", box: input.box, ms: 300 }]);
    await expect
      .poll(async () => (await overlay(input.page)).stroke, { timeout: 3000 })
      .toMatchObject({ drawn: 0, looked: 0 });
    await Promise.all([page.close(), input.page.close()]);
  });

  it("stops when the layer is removed meanwhile", async () => {
    const { page, box } = await rows();
    await send(page, []);
    await page.evaluate(() => {
      const w = window as unknown as Record<string, unknown>;
      w.__held = w.__turnoAgentCursor;
    });
    await send(page, [{ op: "stroke", key: "s1", box, ms: 300 }, { op: "remove" }]);
    await new Promise((r) => setTimeout(r, 600));
    expect(await page.evaluate(() => (window as unknown as Record<string, any>).__held.stroke)).toBeUndefined();
    await page.close();
  });

  it("with reduced motion runs no stroke", async () => {
    const { page, box } = await rows();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await send(page, [{ op: "stroke", key: "s1", box, ms: 300 }]);
    expect(await overlay(page)).toEqual({ strokes: 0, ring: false });
    await page.close();
  });
});
