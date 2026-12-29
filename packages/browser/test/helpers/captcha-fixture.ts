import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A captcha fixture site for the tests: one local server, one host name, pages that carry each
 * widget's markup. It is not a widget emulator (the fixtures of the native core's plan are):
 * these pages are what the tests need to see a scan, an anchor or a guard fail, without a real
 * vendor and without a network.
 *
 * Every request is recorded. `outside(context)` routes any request to a host other than the
 * fixture's to a failure, so a test can ask a page that makes a third-party request and see it
 * refused: a test that reached a real site by accident fails instead of leaking.
 */

export interface CaptchaFixture {
  /** `http://<host>:<port>`, the base the pages are served under. */
  url: string;
  host: string;
  /** Pages by path, the HTML as served. */
  pages: Record<string, string>;
  /** Every request path, in order, with the host header. */
  requests: { host: string; path: string }[];
  close: () => Promise<void>;
  server: Server;
}

const PADDING = " ".repeat(500);

/** The page bodies the tests serve; every one is long enough to be read as a loaded page. */
export function captchaPages(): Record<string, string> {
  const page = (title: string, body: string) =>
    `<!doctype html><html lang="en"><head><title>${title}</title></head><body>${body}${PADDING}</body></html>`;
  return {
    "/": page("Fixture", "<h1>Fixture</h1>"),
    "/turnstile": page(
      "Sign in",
      '<form><div class="cf-turnstile" data-sitekey="0x4AAAAAAAfixture" data-callback="onCaptchaSuccess"></div></form>',
    ),
    "/recaptcha": page("Sign in", '<form><div class="g-recaptcha" data-sitekey="6Lc-fixture"></div></form>'),
    "/hcaptcha": page(
      "Sign in",
      '<form><div class="h-captcha" data-sitekey="10000000-ffff-ffff-ffff-000000000001"></div></form>',
    ),
    "/friendly": page("Sign in", '<form><div class="frc-captcha" data-sitekey="FCM-fixture"></div></form>'),
    "/geetest": page(
      "Sign in",
      '<script src="https://static.geetest.com/v4/gt4.js"></script><div class="geetest_btn_click"></div>',
    ),
    "/datadome": page(
      "Access",
      '<iframe src="https://geo.captcha-delivery.com/captcha/?initialCid=x" title="DataDome CAPTCHA"></iframe>',
    ),
    "/perimeterx": page("Access denied", '<div id="px-captcha"></div>'),
    // A page that reaches a third-party host: the guard must stop it.
    "/outside": page("Outside", '<img src="https://example.invalid/pixel.png" alt="">'),
  };
}

/** Starts the fixture on a free port of 127.0.0.1. */
export async function startCaptchaFixture(): Promise<CaptchaFixture> {
  const pages = captchaPages();
  const requests: { host: string; path: string }[] = [];
  const server = createServer((req: IncomingMessage, res) => {
    const path = new URL(req.url ?? "/", "http://fixture").pathname;
    requests.push({ host: req.headers.host ?? "", path });
    const html = pages[path];
    if (path === "/favicon.ico") {
      res.statusCode = 204;
      res.end();
      return;
    }
    if (!html) {
      res.statusCode = 404;
      res.end("not found");
      return;
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(html);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const host = `127.0.0.1:${port}`;
  return {
    url: `http://${host}`,
    host,
    pages,
    requests,
    server,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

/**
 * The route a test registers on a context so any request to a host other than the fixture's
 * fails the test instead of reaching the network. `context` is the Patchright browser context;
 * it is typed loosely here so this helper needs no browser to import.
 */
export function outside(
  context: { route: (pattern: string, handler: RouteHandler) => Promise<unknown> },
  fixture: CaptchaFixture,
) {
  return context.route("**/*", async (route, request) => {
    const host = new URL(request.url()).host;
    if (host === fixture.host || request.url().startsWith("data:") || request.url().startsWith("about:")) {
      await route.continue();
      return;
    }
    await route.abort("blockedbyclient");
    throw new Error(`the fixture test reached ${host} (${request.url()}), which is not the fixture`);
  });
}

export type RouteHandler = (route: Route, request: { url: () => string }) => Promise<void>;

export interface Route {
  continue: () => Promise<void>;
  abort: (reason?: string) => Promise<void>;
}
