import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { chromium } from "patchright-core";
import { expect, it, vi } from "vitest";
import { HumanInput } from "../src/human-input.js";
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

it.skipIf(!target || !xvfb || !binary)(
  "plays a humanized click and text in headed Chrome on turno's Xvfb",
  async ({ onTestFinished }) => {
    const sb = sandbox();
    onTestFinished(() => sb.cleanup());
    const display = await startVirtualDisplay({ xvfb: xvfb!, env: sb.env });
    onTestFinished(() => display.stop());
    const server = createServer((_req, res) => {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(`<input id="field" style="position:absolute;left:150px;top:180px;width:240px;height:60px">
      <script>
        document.addEventListener("click", e => document.body.dataset.click = [e.target.id,e.clientX,e.clientY]);
        document.addEventListener("keydown", e => document.body.dataset.key = e.key);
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
    const { writeFileSync, mkdirSync } = await import("node:fs");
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
    const player = new OsPlayer(page, { display, helper, log });
    onTestFinished(() => player.close());
    const human = new HumanInput({ level: "light", seed: 14 }, { player: () => player });
    const view = human.wrapTab({ page }).page;
    const click = vi.spyOn(page.mouse, "click");
    const press = vi.spyOn(page.keyboard, "press");
    const insert = vi.spyOn(page.keyboard, "insertText");
    await view.mouse.click(223, 205);
    await expect.poll(() => page.locator("body").getAttribute("data-click")).toBe("field,223,205");
    await view.keyboard.type("Hello 42");
    await expect.poll(() => page.locator("#field").inputValue()).toBe("Hello 42");
    expect(await page.locator("body").getAttribute("data-key")).toBe("2");
    expect(log.mock.calls).toEqual([]);
    expect(click).not.toHaveBeenCalled();
    expect(press).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
  },
);
