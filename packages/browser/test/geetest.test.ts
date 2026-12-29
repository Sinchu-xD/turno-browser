import { describe, expect, it } from "vitest";
import { geetestImages, readGeetest } from "../src/geetest.js";

/**
 * The GeeTest v4 answers, read without a browser: the challenge a `/load` body names and its
 * images, and the verdict a `/verify` body carries. The drag itself runs on real Chrome in
 * act-chrome.test.ts.
 */

const LOAD = "gcaptcha4.geetest.com/load?callback=geetest_1700000000000";
const VERIFY = "gcaptcha4.geetest.com/verify?callback=geetest_1700000000000";

describe("reading a GeeTest challenge", () => {
  it("names the type and the lot of a load", () => {
    const body = `geetest_1({"status":"success","data":{"captcha_type":"slide","lot_number":"abc-123"}})`;
    expect(readGeetest(body, LOAD)).toEqual({ kind: "load", challenge: { type: "slide", lotNumber: "abc-123" } });
  });

  it("reads the beta types the same way", () => {
    for (const type of ["nine", "winlinze", "canvas", "ai"]) {
      const body = `cb({"status":"success","data":{"captcha_type":"${type}"}})`;
      expect(readGeetest(body, LOAD)).toEqual({ kind: "load", challenge: { type } });
    }
  });

  it("is not a challenge when the body is not JSONP", () => {
    expect(readGeetest("<html>error</html>", LOAD)).toBeUndefined();
    expect(readGeetest("{}", "https://example.com/load")).toBeUndefined();
  });

  it("decodes the two images the load carries", () => {
    const bytes = Uint8Array.from([1, 2, 3, 250]);
    const base64 = Buffer.from(bytes).toString("base64");
    const images = geetestImages({ data: { bg: base64, slice: base64 } });
    expect(Array.from(images.bg!)).toEqual([1, 2, 3, 250]);
    expect(Array.from(images.slice!)).toEqual([1, 2, 3, 250]);
    expect(geetestImages({ data: {} })).toEqual({});
  });
});

describe("reading a GeeTest verdict", () => {
  it("passes on success, fails on fail and asks again otherwise", () => {
    expect(readGeetest(`cb({"status":"success","data":{"result":"success","seccode":{}}})`, VERIFY)).toEqual({
      kind: "verify",
      verdict: { state: "passed" },
    });
    expect(readGeetest(`cb({"status":"success","data":{"result":"fail"}})`, VERIFY)).toEqual({
      kind: "verify",
      verdict: { state: "failed" },
    });
    expect(readGeetest(`cb({"status":"success","data":{"result":"forbidden"}})`, VERIFY)).toEqual({
      kind: "verify",
      verdict: { state: "failed" },
    });
    expect(readGeetest(`cb({"status":"success","data":{}})`, VERIFY)).toEqual({
      kind: "verify",
      verdict: { state: "asked-again" },
    });
  });
});
