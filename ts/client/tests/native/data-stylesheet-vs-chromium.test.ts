// @vitest-environment node
//
// A stylesheet given a data: URL, in real Chromium, direct and proxied. Its
// CSS is text the rewriter never saw: its @import and @font-face sources
// loaded from their origins (business.facebook.com's fonts, betpawa.ug's
// Google Fonts, 2026-11-30). The runtime now gives such a stylesheet a
// data: URL of its CSS rewritten (spec Attrs.dataText; css/rewriter.ts
// dataStylesheetFor) wherever page code hands one over — a link's href,
// setAttribute, markup — and a relative reference stays as written:
// Chromium resolves it against the document's base (measured), which the
// browser holds proxied. (The server's half: Go
// TestE2E_DataStylesheetRewritten.)
//
// Needs the built bundle and Playwright's Chromium; `make browser-check`.

import { createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const bundlePath = resolve(__dirname, "../../../../go/assets/client/rewriter.js");
const wanted = process.env.CYRANO_BROWSER === "1" && existsSync(bundlePath);

type Page = { goto(u: string): Promise<unknown>; waitForFunction(f: () => unknown, a?: unknown, o?: { timeout: number }): Promise<unknown>; evaluate<T>(f: () => T): Promise<T>; close(): Promise<void> };
type Browser = { newPage(): Promise<Page>; close(): Promise<void> };

const sheet = (origin: string, n: string): string =>
    `@import url(${origin}/imp${n}.css); @font-face{font-family:F${n};src:url(${origin}/f${n}.woff2)} .x${n}{font-family:F${n}} .y${n}{background:url(rel${n}.png)}`;
const dataUrl = (css: string): string => "data:text/css," + encodeURIComponent(css);

const PROBE = (origin: string): string => `<div class="x1 y1">a</div><div class="x2">b</div><div class="x3">c</div><div id="host"></div>
<script>
var l = document.createElement("link"); l.rel = "stylesheet"; l.href = ${JSON.stringify(dataUrl(sheet(origin, "1")))}; document.head.appendChild(l);
var m = document.createElement("link"); m.setAttribute("rel", "stylesheet"); m.setAttribute("href", ${JSON.stringify(dataUrl(sheet(origin, "2")))}); document.head.appendChild(m);
document.getElementById("host").innerHTML = '<link rel="stylesheet" href="' + ${JSON.stringify(dataUrl(sheet(origin, "3")))} + '">';
window.read = { href: l.href.slice(0, 40), attr: m.getAttribute("href").slice(0, 40) };
setTimeout(function () { window.done = true; }, 1500);
</script>`;

describe.skipIf(!wanted)("a stylesheet given a data: URL, direct and proxied", () => {
    let browser: Browser;
    let server: Server;
    let port = 0;
    const seen: string[] = [];

    beforeAll(async () => {
        const bundle = readFileSync(bundlePath, "utf8");
        server = createServer((req, res) => {
            const u = req.url ?? "";
            if (u === "/rewriter.js") {
                res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
                return res.end(bundle);
            }
            if (/\/(imp|f|rel)\d/.test(u)) {
                seen.push(`${req.headers.host}${u}`);
                res.writeHead(200, { "content-type": /\.css/.test(u) ? "text/css" : "application/octet-stream", "access-control-allow-origin": "*" });
                return res.end("");
            }
            const origin = `http://localhost:${port}`;
            res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
            if (!u.startsWith("/cyrano/")) return res.end(`<!doctype html>${PROBE(origin)}`);
            const proxy = `http://127.0.0.1:${port}`;
            return res.end(`<!doctype html><script src="/rewriter.js"></script><script>window.$rewriter=window.$rewriter_init(window,{apiBaseURL:${JSON.stringify(proxy)},source:"/rewriter.js"}).inject();$rewriter.set_location(${JSON.stringify(origin + "/p/page")});</script>${PROBE(origin)}`);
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

    const run = async (url: string): Promise<{ read: unknown; seen: string[] }> => {
        seen.length = 0;
        const page = await browser.newPage();
        await page.goto(url);
        await page.waitForFunction(() => (window as unknown as { done?: boolean }).done === true, undefined, { timeout: 8000 });
        const read = await page.evaluate(() => (window as unknown as { read: unknown }).read);
        await page.close();
        return { read, seen: [...seen].sort() };
    };

    it("loads what it names through the proxy, and the page reads its own URL", async () => {
        const direct = await run(`http://localhost:${port}/p/page`);
        const proxied = await run(`http://127.0.0.1:${port}/cyrano/http/localhost:${port}/p/page`);
        // Directly: each sheet's @import and font, from the origin, and its
        // relative url() against the document's base (measured: not
        // against the data: URL).
        expect(direct.seen).toEqual([...["1", "2", "3"].flatMap((n) => [`localhost:${port}/f${n}.woff2`, `localhost:${port}/imp${n}.css`]), `localhost:${port}/p/rel1.png`].sort());
        // Proxied: the same requests, every one through the proxy (its
        // marks aside).
        const through = new RegExp(`^127\\.0\\.0\\.1:${port}/cyrano/http(?:![a-z]+)*/`);
        expect(proxied.seen.filter((s) => !through.test(s))).toEqual([]);
        expect(proxied.seen.map((s) => s.replace(through, "")).sort()).toEqual(direct.seen);
        expect(proxied.read).toEqual(direct.read);
    }, 30_000);
});
