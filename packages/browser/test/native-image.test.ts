import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { type Gray, bestX, imageKind, scoreAt, slideDistance } from "../src/captcha-core/image.js";
import { slideAnswer } from "../src/native-core.js";

/**
 * The image work's first step: what a puzzle's body is, where a piece sits in a background, and
 * the drag that distance asks for. The score and the find are the twin's; the answer goes through
 * the addon when it loaded, and the two must agree to the bit.
 */

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");
const file = join(root, "node_modules", ".cache", "turno-native", "turno-native.node");
const addon = existsSync(file)
  ? (createRequire(import.meta.url)(file) as { slideAnswer(a: number, b: number, c: number): number | null })
  : undefined;

function plane(width: number, height: number, f: (x: number, y: number) => number): Gray {
  const pixels = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) pixels[y * width + x] = f(x, y) & 0xff;
  return { width, height, pixels };
}

describe("what a puzzle's body is", () => {
  it("names the three formats the widgets send", () => {
    expect(imageKind(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]))).toBe("png");
    expect(imageKind(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("jpeg");
    expect(imageKind(Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]))).toBe("webp");
    expect(imageKind(Uint8Array.from([0x47, 0x49, 0x46]))).toBeUndefined();
  });

  it("finds the piece where the background holds it", () => {
    const bg = plane(120, 60, (x, y) => (x < 60 ? x * 3 + y : (x * 7 + y * 13) % 251));
    const piece = plane(20, 20, (x, y) => ((x + 70) * 7 + (y + 20) * 13) % 251);
    const found = bestX(bg, piece, 20, 0, 100);
    expect(found?.x).toBe(70);
    expect(found?.score).toBeGreaterThan(0.99);
  });

  it("skips a candidate that runs off the plane", () => {
    const bg = plane(28, 30, (x, y) => (((x * 13) ^ (y * 7)) % 5) * 51);
    const piece = plane(20, 20, (x, y) => (((x * 13) ^ (y * 7)) % 5) * 51);
    expect(scoreAt(bg, piece, 0, 9)).toBeNaN();
    expect(bestX(bg, piece, 0, 9, 20)).toBeUndefined();
  });

  it("counts a flat piece as no evidence", () => {
    const bg = plane(30, 30, (x, y) => (x + y) % 256);
    const flat = plane(10, 10, () => 7);
    expect(scoreAt(bg, flat, 0, 0)).toBe(0);
  });
});

describe("the drag a slider asks for", () => {
  it("is the distance between the two x, in CSS px", () => {
    expect(slideDistance(172, 40, 1)).toBe(132);
    expect(slideDistance(172, 40, 0.5)).toBe(66);
    expect(slideDistance(40, 40, 1)).toBeUndefined();
    expect(slideDistance(30, 40, 1)).toBeUndefined();
    expect(slideDistance(50, 1, 0)).toBeUndefined();
  });

  it.runIf(addon)("agrees with the addon to the bit", () => {
    for (const [best, start, scale] of [
      [172, 40, 1],
      [172, 40, 0.5],
      [1234, 1, 0.3333333333333333],
      [90, 90, 1],
      [10, 90, 1],
      [90, 10, 1.75],
    ] as const) {
      const twin = slideDistance(best, start, scale);
      const native = addon!.slideAnswer(best, start, scale);
      expect(native).toEqual(twin ?? null);
      expect(slideAnswer(best, start, scale)).toEqual(twin);
    }
  });
});
