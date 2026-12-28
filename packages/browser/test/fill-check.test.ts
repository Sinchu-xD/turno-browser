import { describe, expect, it } from "vitest";
import { step } from "../src/fill-check.js";

/**
 * The isolated step of `fill-check.ts` on a stub page: a site's password field in a frame whose
 * top-level page is of another origin, which the frame can neither read (`top.origin` throws)
 * nor see in its ancestors' list (the browser lists it as "null").
 */

const SITE = "https://app.example.com";
const UNREAD = "the top-level page's origin could not be read";

/** A password field in a frame of `SITE` that cannot tell its top's origin. */
function field(): Element {
  const win = {
    origin: SITE,
    get top(): Window {
      throw new Error("Blocked a frame from accessing a cross-origin frame.");
    },
    location: { ancestorOrigins: { length: 1, 0: "null" } },
  };
  const doc = { defaultView: win, activeElement: null };
  return {
    ownerDocument: doc,
    isConnected: true,
    tagName: "INPUT",
    type: "password",
    closest: () => null,
    getAttribute: () => null,
  } as unknown as Element;
}

const read = (top?: string) =>
  step(field(), {
    mode: "read",
    kind: "password",
    origins: [SITE],
    name: "password",
    ...(top !== undefined ? { top } : {}),
  });

describe("the fill step when a frame cannot read its top-level page's origin", () => {
  it("goes on when the origin read before the step is one of the site's", () => {
    expect(read(SITE)).toEqual({});
  });

  it("refuses when the origin read before the step is another one, and names it", () => {
    expect(read("https://other.example.net").reason).toBe(
      `the page moved to https://other.example.net, not one of the site's origins (${SITE})`,
    );
  });

  it("refuses with no origin read before the step, or an opaque one, naming no origin", () => {
    expect(read()).toEqual({ reason: UNREAD });
    expect(read("null")).toEqual({ reason: UNREAD });
  });
});

/** A profile select of `SITE` in a top-level page of `SITE`, holding its first option. */
function select(): HTMLSelectElement {
  const win = {
    origin: SITE,
    top: { origin: SITE },
    location: { ancestorOrigins: { length: 0 } },
    getComputedStyle: () => ({ visibility: "visible" }),
  };
  const doc = { defaultView: win, activeElement: null };
  const el = {
    ownerDocument: doc,
    isConnected: true,
    tagName: "SELECT",
    multiple: false,
    selectedIndex: 0,
    closest: () => null,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ width: 100, height: 20 }),
    dispatchEvent: () => true,
    options: [] as { value: string; label: string; selected: boolean }[],
  };
  el.options = ["client", "staff"].map((value, i) => ({
    value,
    label: value,
    get selected() {
      return el.selectedIndex === i;
    },
    set selected(on: boolean) {
      if (on) el.selectedIndex = i;
    },
  }));
  return el as unknown as HTMLSelectElement;
}

describe("the fill step putting a choice back", () => {
  const base = { kind: "select" as const, origins: [SITE], name: "profile" };

  it("goes back to the option it recorded before the choice when the choice's step gave no answer", () => {
    const el = select();
    expect(step(el, { ...base, mode: "select", value: "staff" })).toEqual({ before: 0, wrote: true });
    expect(el.selectedIndex).toBe(1);
    // No index from the step's answer: the record kept in the page has it.
    expect(step(el, { ...base, mode: "clear", maybe: true })).toEqual({ empty: true });
    expect(el.selectedIndex).toBe(0);
  });

  it("does not call a choice put back when the option before is not known", () => {
    const el = select();
    el.selectedIndex = 1;
    expect(step(el, { ...base, mode: "clear" }).reason).toBe("the option the profile field had before is not known");
    expect(el.selectedIndex).toBe(1);
  });
});
