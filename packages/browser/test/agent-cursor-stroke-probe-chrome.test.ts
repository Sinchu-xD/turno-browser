import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, it } from "vitest";
import { chromeUnavailable, stopSandboxProcesses } from "./helpers/chrome.js";
import { type Sandbox, sandbox } from "./helpers/sandbox.js";

const bin = fileURLToPath(new URL("../dist/bin/mcp.js", import.meta.url));
const unavailable = chromeUnavailable();
const originalPage = `<title>cursor</title>
<style>body { margin: 0; font: 16px sans-serif } #go { position: absolute; left: 300px; top: 200px; width: 160px; height: 44px }
#name { position: absolute; left: 300px; top: 120px }
#edge { position: absolute; right: 4px; top: 320px; width: 70px; height: 32px }</style>
<input id="name" aria-label="Your name"><button id="go">Sign in</button><button id="edge">Help</button>
<script>
  const log = { clicks: 0, events: [], hosts: 0, visibility: [], animations: 0 };
  // Kept in a data attribute: the observer below watches only children and style.
  const save = () => {
    const host = document.querySelector("turno-agent-cursor");
    if (host) log.exposed = !!(log.exposed || host.shadowRoot || host.childNodes.length || host.textContent || window.__turnoAgentCursor || document.querySelector(".pill,.trace,.seg"));
    document.body.dataset.log = JSON.stringify(log); };
  for (const id of ["go", "edge"]) {
    document.getElementById(id).addEventListener("click", (event) => {
      if (id === "go") log.clicks++;
      log.events.push({ id: event.currentTarget.id, target: event.target.id, trusted: event.isTrusted,
        x: event.clientX, y: event.clientY });
      save();
    });
  }
  new MutationObserver((records) => {
    for (const r of records) {
      for (const n of r.addedNodes) if (n.nodeName === "TURNO-AGENT-CURSOR") log.hosts++;
      if (r.type === "attributes" && r.target.nodeName === "TURNO-AGENT-CURSOR") log.visibility.push(r.target.style.visibility);
    }
    save();
  }).observe(document.documentElement, { childList: true, attributes: true, attributeFilter: ["style"], subtree: true });
  // The most animations the page's own script ever sees: the light's are not its to see.
  setInterval(() => { const n = document.getAnimations().length; if (n > log.animations) { log.animations = n; save(); } }, 50);
  save();
</script>`;

// Only print known event names from the driver. The unfiltered driver log includes launch
// arguments and page content. API phases have timestamps from the driver itself.
const driverEvents = [
  ["<launching>", "chrome.launch"],
  ["<launched>", "chrome.spawned"],
  ["=> browserType.launchPersistentContext started", "context.start"],
  ["<= browserType.launchPersistentContext succeeded", "context.end"],
  ["waiting for locator", "selector.wait"],
  ["waiting for element to be visible, enabled and stable", "actionability.wait"],
  ["element is visible, enabled and stable", "actionability.ready"],
  ["performing click action", "input.dispatch"],
  ["click action done", "input.done"],
  ["waiting for scheduled navigations to finish", "navigation.wait"],
  ["navigations have finished", "navigation.done"],
] as const;

async function start(sb: Sandbox, running: StdioClientTransport[], rep: number, id: string, presence: string) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin, "--identity", id, "--headless", "--presence", presence],
    env: { ...sb.env, DEBUG: "pw:api,pw:browser", DEBUG_COLORS: "0", TURNO_STROKE_PROBE: "1" } as Record<string, string>,
    cwd: sb.home,
    stderr: "pipe",
  });
  running.push(transport);
  const stderr = transport.stderr;
  if (!stderr) throw new Error("The MCP driver's stderr is unavailable");
  createInterface({ input: stderr }).on("line", (line: string) => {
    if (/^STROKE_INTERNAL (?:launch|call|settle) /u.test(line)) {
      console.log(`PROBE_INTERNAL rep=${rep} presence=${presence} ${line.slice("STROKE_INTERNAL ".length)}`);
      return;
    }
    const match = /^(\S+) pw:(?:api|browser)\s+(.*)$/.exec(line);
    if (!match) return;
    const event = driverEvents.find(([message]) => match[2]?.startsWith(message));
    const timestamp = Date.parse(match[1]!);
    if (event && Number.isFinite(timestamp)) {
      console.log(`PROBE_DRIVER rep=${rep} presence=${presence} event=${event[1]} epochMs=${timestamp}`);
    }
  });
  const client = new Client({ name: "Cursor Test Agent", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<string> {
  const res = await client.callTool({ name, arguments: args });
  const text = ((res as { content: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("\n");
  expect(res.isError ?? false, text).toBe(false);
  return text;
}

async function evaluate<T>(client: Client, fn: string): Promise<T> {
  const text = await call(client, "browser_evaluate", { function: fn });
  const match = /### Result\n([\s\S]*?)(?:\n###|$)/.exec(text);
  if (!match) throw new Error(`no result in ${text}`);
  return JSON.parse(match[1]!.trim()) as T;
}

type Click = { id: string; target: string; trusted: boolean; x: number; y: number };
type Evidence = {
  strokes: number | null;
  clicks: Click[];
  scanEnd: { x: number; y: number } | null;
  target: { left: number; top: number; right: number; bottom: number } | null;
  segment: { left: number; top: number; right: number; bottom: number } | null;
  end: { x: number; y: number; inside: boolean } | null;
  overlay: boolean;
};

// A trace can be gone by the time the tool returns. Capture the real final segment's DOM
// rectangle at insertion, keyed by stroke count, without waiting for an animation.
const WATCH_STROKES = `() => {
  const p = window.__turnoAgentCursor;
  if (!p) return false;
  const segments = new Map();
  window.__strokeProbeSegments = segments;
  new MutationObserver((records) => {
    for (const record of records) {
      for (const trace of record.addedNodes) {
        if (!trace.classList?.contains("trace")) continue;
        const segment = trace.lastElementChild;
        if (segment?.classList.contains("seg")) {
          segments.set(p.strokes, segment.getBoundingClientRect().toJSON());
        }
      }
    }
  }).observe(p.shell, { childList: true });
  return true;
}`;

function evidence(client: Client, selector: string | null) {
  return evaluate<Evidence>(client, `() => {
    const p = window.__turnoAgentCursor;
    const selector = ${JSON.stringify(selector)};
    const target = selector && document.querySelector(selector).getBoundingClientRect();
    const segment = window.__strokeProbeSegments?.get(p?.strokes);
    const x = segment && (segment.left + segment.right) / 2;
    const y = segment && (segment.top + segment.bottom) / 2;
    const rect = (r) => r ? { left: r.left, top: r.top, right: r.right, bottom: r.bottom } : null;
    return {
      strokes: p?.strokes ?? null,
      clicks: JSON.parse(document.body.dataset.log).events,
      scanEnd: p?.stroke?.boxes.at(-1) ?? null,
      target: rect(target),
      segment: rect(segment),
      end: segment && target ? { x, y, inside: x >= target.left && x <= target.right &&
        y >= target.top && y <= target.bottom } : null,
      overlay: "__turnoAgentCursor" in window,
    };
  }`);
}

it.each([1, 2, 3, 4, 5])("measures visual and fast cursor strokes (repetition %i)", async (rep) => {
  if (unavailable) throw new Error(unavailable);
  const sb = sandbox();
  const running: StdioClientTransport[] = [];
  const server = createServer((_req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(originalPage);
  });
  const measure = async <T>(step: string, run: () => Promise<T>): Promise<T> => {
    const start = performance.now();
    try {
      return await run();
    } finally {
      console.log(`PROBE_STEP rep=${rep} step=${step} ms=${(performance.now() - start).toFixed(2)}`);
    }
  };

  try {
    await measure("test.body", async () => {
      console.log(`PROBE_PLATFORM rep=${rep} platform=${process.platform} arch=${process.arch} node=${process.version}`);
      await measure("site.start", () => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)));
      const { port } = server.address() as { port: number };
      const url = `http://127.0.0.1:${port}/`;
      const visual = await measure("visual.start", () => start(sb, running, rep, "stroke", "visual"));
      const tool = (client: Client, step: string, name: string, args: Record<string, unknown>) =>
        measure(step, () => call(client, name, args));
      await tool(visual, "visual.emulate", "browser_emulate_media", { reducedMotion: "no-preference" });
      await tool(visual, "visual.navigate", "browser_navigate", { url });
      expect(await measure("visual.watch", () => evaluate<boolean>(visual, WATCH_STROKES))).toBe(true);
      await tool(visual, "visual.click.go", "browser_click", { element: "Sign in", target: "#go" });
      const go = await measure("visual.read.go", () => evidence(visual, "#go"));
      console.log(`PROBE_PAGE rep=${rep} at=visual.go ${JSON.stringify(go)}`);

      await tool(visual, "visual.batch", "browser_batch", {
        actions: [
          { tool: "browser_click", arguments: { target: "#edge" } },
          { tool: "browser_click", arguments: { target: "#go" } },
        ],
      });
      const batch = await measure("visual.read.batch", () => evidence(visual, null));
      console.log(`PROBE_PAGE rep=${rep} at=visual.batch ${JSON.stringify(batch)}`);

      await tool(visual, "visual.click.edge", "browser_click", { element: "Help", target: "#edge" });
      const edge = await measure("visual.read.edge", () => evidence(visual, "#edge"));
      console.log(`PROBE_PAGE rep=${rep} at=visual.edge ${JSON.stringify(edge)}`);

      const fast = await measure("fast.start", () => start(sb, running, rep, "still", "fast"));
      await tool(fast, "fast.navigate", "browser_navigate", { url });
      await tool(fast, "fast.click.go", "browser_click", { element: "Sign in", target: "#go" });
      const still = await measure("fast.read", () => evidence(fast, null));
      console.log(`PROBE_PAGE rep=${rep} at=fast.go ${JSON.stringify(still)}`);

      expect([go.strokes, batch.strokes, edge.strokes, still.overlay]).toEqual([1, 1, 2, false]);
      expect(edge.clicks.map(({ id, target, trusted }) => [id, target, trusted])).toEqual([
        ["go", "go", true],
        ["edge", "edge", true],
        ["go", "go", true],
        ["edge", "edge", true],
      ]);
      expect(still.clicks.map(({ id, target, trusted }) => [id, target, trusted])).toEqual([["go", "go", true]]);
    });
  } finally {
    await measure("test.cleanup", async () => {
      for (const transport of running) await transport.close();
      await stopSandboxProcesses(sb.home);
      sb.cleanup();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
  }
}, 120_000);
