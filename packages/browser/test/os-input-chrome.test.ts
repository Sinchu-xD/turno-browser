import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { chromium } from "patchright-core";
import { expect, it, vi } from "vitest";
import { HumanInput, withHumanizeLevel } from "../src/human-input.js";
import { nativeHelper, nativePackageName, nativeTarget } from "../src/native.js";
import { OsPlayer } from "../src/os-input.js";
import { findXvfb, startVirtualDisplay } from "../src/virtual-display.js";
import { chromeExecutable } from "./helpers/chrome.js";
import { sandbox } from "./helpers/sandbox.js";

const target = nativeTarget(process.platform, process.arch);
const xvfb = findXvfb();
const binary = ["release", "debug"]
  .map((profile) =>
    fileURLToPath(new URL(`../../../native/turno-input/target/${profile}/turno-input`, import.meta.url)),
  )
  .find(existsSync);

const reason = !target
  ? "requires Linux"
  : !xvfb
    ? "requires Xvfb"
    : !binary
      ? "requires native/turno-input/target/{release,debug}/turno-input (not built by browser CI)"
      : undefined;
it.skipIf(reason)(
  "plays a humanized click and text in headed Chrome on turno's Xvfb" + (reason ? " (skipped: " + reason + ")" : ""),
  async ({ onTestFinished }) => {
    const sb = sandbox();
    onTestFinished(() => sb.cleanup());
    const display = await startVirtualDisplay({ xvfb: xvfb!, env: sb.env });
    onTestFinished(() => display.stop());
    const server = createServer((_req, res) => {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(`<body style="height:4000px"><input id="field" style="position:absolute;left:150px;top:180px;width:240px;height:60px">
      <iframe style="position:fixed;left:45%;top:45%;width:10%;height:10%"></iframe>
      <script>
        document.addEventListener("keydown", e => document.body.dataset.down = e.timeStamp);
        document.addEventListener("keyup", e => document.body.dataset.hold = e.timeStamp - Number(document.body.dataset.down));
        document.addEventListener("click", e => document.body.dataset.click = [e.target.id,e.clientX,e.clientY]);
        document.addEventListener("keydown", e => document.body.dataset.key = e.key);
        document.addEventListener("mousemove", e => {
          if (e.buttons === 1) document.body.dataset.drag = [e.clientX, e.clientY];
        });
        document.addEventListener("wheel", e => document.body.dataset.wheel = [e.clientX, e.clientY]);
        document.addEventListener("mouseup", e => document.body.dataset.up = [e.clientX, e.clientY]);
      </script>`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => {
      server.close();
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw Error("missing port");
    const context = await chromium.launchPersistentContext(sb.home + "/chrome", {
      executablePath: chromeExecutable(),
      headless: false,
      viewport: null,
      env: { ...sb.env, DISPLAY: display.display, XAUTHORITY: display.xauthority } as Record<string, string>,
    });
    onTestFinished(() => context.close());
    const page = context.pages()[0]!;
    await page.goto(`http://127.0.0.1:${addr.port}`);
    const bytes = readFileSync(binary!);
    const name = nativePackageName(target!);
    sb.write("package.json", JSON.stringify({ name, version: "1" }));
    mkdirSync(sb.home + "/bin");
    writeFileSync(sb.home + "/bin/turno-input", bytes, { mode: 0o755 });
    const helper = () =>
      nativeHelper({
        version: "1",
        packageDir: () => sb.home,
        manifest: {
          "turno-input": { [target!]: { version: "1", sha256: createHash("sha256").update(bytes).digest("hex") } },
        },
      });
    expect(helper().state).toBe("ok");
    const log = vi.fn();
    let modal = false;
    const player = new OsPlayer(page, { display, helper, log, dialog: () => modal });
    onTestFinished(() => player.close());
    const human = new HumanInput({ level: "light", seed: 14 }, { player: () => player });
    const view = human.wrapTab({ page }).page;
    const click = vi.spyOn(page.mouse, "click");
    const press = vi.spyOn(page.keyboard, "press");
    const insert = vi.spyOn(page.keyboard, "insertText");
    await view.mouse.click(223, 205);
    await expect.poll(() => page.locator("body").getAttribute("data-click")).toBe("field,223,205");
    await view.keyboard.press("H", { delay: 120 });
    await expect
      .poll(async () => Number(await page.locator("body").getAttribute("data-hold")))
      .toBeGreaterThanOrEqual(100);
    await view.keyboard.type("éllo 42");
    await expect.poll(() => page.locator("#field").inputValue()).toBe("Héllo 42");
    expect(await page.locator("body").getAttribute("data-key")).toBe("2");
    await page.evaluate(() => {
      document.body.dataset.click = "";
    });
    const other = await context.newPage();
    await other.goto(`http://127.0.0.1:${addr.port}`);
    const second = new OsPlayer(other, { display, helper, log });
    onTestFinished(() => second.close());
    await second.click(50, 55);
    await view.mouse.down();
    await view.mouse.up();
    await expect.poll(() => page.locator("body").getAttribute("data-click")).toBe("field,223,205");
    await second.click(50, 55);
    await player.wheel(0, 120);
    await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(0);
    // Wait for Chrome's scroll animation to finish before measuring the notch.
    await new Promise((resolve) => setTimeout(resolve, 400));
    const pixels = await page.evaluate(() => scrollY);
    console.log("Xvfb wheel pixels per notch", pixels);
    expect(pixels).toBe(120);
    await view.mouse.move(250, 200);
    await view.mouse.down();
    try {
      await expect(human.wrapLocator(page.locator("#field"), page).hover()).rejects.toMatchObject({
        code: "INPUT_REFUSED",
      });
      expect(player.dragging).toBe(true);
      await other.bringToFront();
      await view.mouse.move(262, 205);
      await expect.poll(() => page.locator("body").getAttribute("data-drag")).toBe("262,205");
      await other.bringToFront();
    } finally {
      await view.mouse.up();
    }
    await expect.poll(() => page.locator("body").getAttribute("data-up")).toBe("262,205");
    await page.evaluate(() => {
      document.body.dataset.click = "";
      document.body.dataset.wheel = "";
    });
    await withHumanizeLevel("off", async () => {
      await view.mouse.wheel(0, -120);
      await expect.poll(() => page.locator("body").getAttribute("data-wheel")).toBe("262,205");
      await expect.poll(() => page.evaluate(() => scrollY)).toBe(0);
    });
    await view.mouse.move(55, 55);
    await withHumanizeLevel("off", async () => {
      await human.wrapLocator(page.locator("#field"), page).hover();
    });
    await view.mouse.down();
    await view.mouse.up();
    await expect.poll(() => page.locator("body").getAttribute("data-click")).toMatch(/^field,/);
    const opened = page.waitForEvent("dialog");
    const closed = page.evaluate(() => window.alert("test")).catch(() => {});
    const dialog = await opened;
    modal = true;
    try {
      await expect(player.press("Enter")).rejects.toThrow(/dialog/);
    } finally {
      await dialog.dismiss().catch(() => {});
      await closed;
      modal = false;
    }
    expect(log.mock.calls).toEqual([]);
    expect(click).not.toHaveBeenCalled();
    expect(press).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
  },
);
