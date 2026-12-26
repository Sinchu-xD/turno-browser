import { describe, expect, it } from "vitest";
import { doingOf } from "../src/agent-cursor.js";

/**
 * What the notch is told without a browser: what each call does. `agent-cursor-notch-chrome.test.ts` shows it on real Chrome.
 */

describe("what the notch says a call does", () => {
  it("opens the host, reads, and clicks and types into what the agent named", () => {
    expect(doingOf("browser_navigate", "navigate", "https://www.example.org/a/b")).toEqual({
      kind: "open",
      object: "example.org",
    });
    // Back and forward name no host (the page they reach is not known before it loads); a reload, the page's own.
    expect(doingOf("browser_navigate_back", "navigate", "", "https://news.example.com/x")).toEqual({
      kind: "back",
      object: "",
    });
    expect(doingOf("browser_navigate_forward", "navigate", "")).toEqual({ kind: "forward", object: "" });
    expect(doingOf("browser_reload", "navigate", "", "https://user:pw@news.example.com:8443/x")).toEqual({
      kind: "open",
      object: "news.example.com",
    });
    expect(doingOf("browser_reload", "navigate", "", "http://[::1]:4100/")).toEqual({ kind: "open", object: "[::1]" });
    expect(doingOf("browser_snapshot", "read", "")).toEqual({ kind: "read", object: "" });
    expect(doingOf("browser_click", "click", "Search button")).toEqual({ kind: "click", object: "Search button" });
    expect(doingOf("browser_type", "type", "Search field")).toEqual({ kind: "type", object: "Search field" });
    // A key names no field.
    expect(doingOf("browser_press_key", "type", "Enter")).toEqual({ kind: "type", object: "" });
    expect(doingOf("browser_login", "type", "example.org")).toBeUndefined();
    expect(doingOf("browser_tabs", "tabs", "list")).toBeUndefined();
  });
});
