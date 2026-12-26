import { type Browser, type Page, chromium } from "patchright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AgentCursor } from "../src/agent-cursor.js";
import { chromeEnv } from "../src/settings.js";
import { chromeUnavailable } from "./helpers/chrome.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

/**
 * The notch against a real Google Chrome (headless): what it says and where it hangs, and that
 * it adds nothing to the document but its one host.
 */

const reason = chromeUnavailable();

/** The signs in the notch now: its orbs and the thinking dots. */
const signs = (page: Page) =>
  page.evaluate(() => {
    const p = (window as unknown as Record<string, any>).__turnoAgentCursor;
    return { orbs: p.badge.querySelectorAll(".orb").length, dots: p.badge.querySelectorAll(".dots i").length };
  });

describe.skipIf(reason)(`the notch with a real Chrome${reason ? ` (skipped: ${reason})` : ""}`, () => {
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

  it("names the identity from the middle of the top edge, and adds nothing else to the document", async () => {
    const page = await browser.newPage({ viewport: { width: 800, height: 400 } });
    await page.setContent("<p>a page</p>");
    const cursor = new AgentCursor({ title: "claude-code", identity: "work", maxGlideMs: 0 });
    await cursor.begin(page, "s1");
    const { notch, badge } = (await cursor.send(page, []))!.state;
    expect(badge).toBe("work");
    expect(notch.solo).toBe(false);
    expect(Math.abs(notch.left * 2 + notch.width - 800)).toBeLessThanOrEqual(1);
    expect(await signs(page)).toEqual({ orbs: 1, dots: 0 });
    const seen = await page.evaluate(
      "({ children: [...document.documentElement.children].map((e) => e.tagName), sheets: document.adoptedStyleSheets.length, fonts: document.fonts.size })",
      undefined,
      { isolatedContext: false },
    );
    expect(seen).toEqual({ children: ["HEAD", "BODY", "TURNO-AGENT-CURSOR"], sheets: 0, fonts: 0 });
    await page.close();
  });

  it("shows two orbs and the agent with the count when another session is at work, and dots while thinking", async () => {
    const page = await browser.newPage({ viewport: { width: 800, height: 400 } });
    await page.setContent("<p>a page</p>");
    const cursor = new AgentCursor({ title: "claude-code", identity: "work", maxGlideMs: 0 });
    await cursor.begin(page, "s1");
    await cursor.begin(undefined, "s2");
    expect((await cursor.send(page, [], "s1"))!.state.badge).toBe("work · Claude Code +1");
    expect(await signs(page)).toEqual({ orbs: 2, dots: 0 });
    await cursor.end(undefined, "s2");
    await cursor.end(page, "s1");
    await expect.poll(async () => (await cursor.send(page, [], "s1"))!.state.badge).toBe("Thinking");
    expect(await signs(page)).toEqual({ orbs: 1, dots: 3 });
    await page.close();
  });
});
