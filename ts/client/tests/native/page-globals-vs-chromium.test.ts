// @vitest-environment node
//
// A page that replaces globals the runtime uses, in real Chromium, direct
// and proxied. A classic script's top-level `var URL = "…"` replaces the
// global object's URL (ipat.jra.go.jp's login page, 2026-11-30): the
// runtime's `new URL(…)` threw at every call, so its unwrapping fell back to
// the proxied URL — `baseURI`, a "#" link's href read the proxy's — and the
// links the page then wrote with document.write went out unproxied: a click
// left the proxy. The bundle now captures every global it reads as it loads
// (vite.config.ts capturedGlobals).
//
// Needs the built bundle and Playwright's Chromium; `make browser-check`.

import { createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const bundlePath = resolve(__dirname, "../../../../go/assets/client/rewriter.js");
const wanted = process.env.CYRANO_BROWSER === "1" && existsSync(bundlePath);

type Page = { goto(u: string): Promise<unknown>; click(s: string): Promise<void>; waitForURL(f: (u: URL) => boolean, o?: { timeout: number }): Promise<void>; evaluate<T>(f: () => T): Promise<T>; close(): Promise<void> };
type Browser = { newPage(): Promise<Page>; close(): Promise<void> };

// The globals the page replaces, as old pages do (each a `var` at the top
// level of a classic script), then what it reads and writes.
const PAGE = (landing: string): string => `<!doctype html><a id="hash" href="#">h</a><img id="img" src="logo.png">
<script>
var URL = "https://" + location.hostname + "/pw_080_i.cgi";
var Request = "r", URLSearchParams = 0, TextEncoder = 0, DOMParser = 0;
</script>
<script>
with (document) { write('<a id="out" href="${landing}">out</a>'); }
var a = document.getElementById("hash"), o = document.getElementById("out");
window.got = { base: document.baseURI, hash: a.href, img: document.getElementById("img").src, out: o.href, outAttr: o.getAttribute("href"), url: typeof URL };
</script>`;

describe.skipIf(!wanted)("a page that replaces the globals the runtime uses, direct and proxied", () => {
    let browser: Browser;
    let server: Server;
    let port = 0;
    const landed: string[] = [];

    beforeAll(async () => {
        const bundle = readFileSync(bundlePath, "utf8");
        server = createServer((req, res) => {
            const u = req.url ?? "";
            if (u === "/rewriter.js") {
                res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
                return res.end(bundle);
            }
            if (/landed/.test(u)) {
                landed.push(`${req.headers.host}${u}`);
                res.writeHead(200, { "content-type": "text/html" });
                return res.end("<!doctype html>landed");
            }
            if (/\.png/.test(u)) { res.writeHead(404); return res.end(); }
            const landing = `http://localhost:${port}/landed`;
            res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
            if (!u.startsWith("/cyrano/")) return res.end(PAGE(landing));
            const proxy = `http://127.0.0.1:${port}`;
            const page = `http://localhost:${port}/p/page`;
            return res.end(`<script src="/rewriter.js"></script><script>window.$rewriter=window.$rewriter_init(window,{apiBaseURL:${JSON.stringify(proxy)},source:"/rewriter.js"}).inject();$rewriter.set_location(${JSON.stringify(page)});</script>${PAGE(landing)}`);
        });
        await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
        port = (server.address() as { port: number }).port;
        const require = createRequire(new URL("../../../e2e/package.json", import.meta.url));
        const { chromium } = require("playwright") as { chromium: { launch(o?: object): Promise<Browser> } };
        browser = await chromium.launch({ args: ["--host-resolver-rules=MAP localhost 127.0.0.1"] });
    });
    afterAll(async () => {
        await browser?.close();
        server?.close();
    });

    const run = async (url: string): Promise<unknown> => {
        const page = await browser.newPage();
        await page.goto(url);
        const got = await page.evaluate(() => (window as unknown as { got: unknown }).got);
        await page.click("#out");
        await page.waitForURL((u) => /landed/.test(u.href), { timeout: 8000 });
        await page.close();
        return got;
    };

    it("reads the page's URLs and keeps its links on the proxy", async () => {
        const direct = await run(`http://localhost:${port}/p/page`);
        expect(direct).toMatchObject({ base: `http://localhost:${port}/p/page`, hash: `http://localhost:${port}/p/page#`, url: "string" });
        landed.length = 0;
        const proxied = await run(`http://127.0.0.1:${port}/cyrano/http/localhost:${port}/p/page`);
        expect(proxied).toEqual(direct);
        // The click went through the proxy, never to the origin itself.
        expect(landed).toEqual([`127.0.0.1:${port}/cyrano/http/localhost:${port}/landed`]);
    }, 30_000);
});
