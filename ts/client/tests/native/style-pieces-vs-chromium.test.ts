// @vitest-environment node
//
// A <style> whose text a script writes in pieces, in real Chromium, direct
// and proxied. Google's app launcher (Wiz templates) builds
// `.x{background-image:url('`, the URL, `')}` as three text nodes; each
// rewritten alone, the URL's node held no url( — the sprite loaded from
// ssl.gstatic.com (google.com, 2026-11-30). The runtime now rewrites the
// style's text as the page wrote it, whole, after every change to its
// pieces, each URL's value in the node that holds it (dynamic-html.ts
// resyncStyle, css/rewriter.ts cssUrlEdits): appendChild / insertBefore of
// text nodes, append of strings, insertAdjacentText, a node's data set
// later. The page reads its own text back.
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

const PROBE = (origin: string): string => `<div class="a">a</div><div class="b">b</div><div class="c">c</div><div class="d">d</div>
<script>
var o = ${JSON.stringify(origin)}, head = document.head, T = function (t) { return document.createTextNode(t); };
var s1 = document.createElement("style"); head.appendChild(s1);
s1.appendChild(T(".a{width:9px;height:9px;background-image:url('"));
var v1 = T(o + "/s1.png"); s1.appendChild(v1);
s1.appendChild(T("')}"));
var s2 = document.createElement("style"); head.appendChild(s2);
s2.append(".b{width:9px;height:9px;background-image:url(", o + "/s2.png", ")}");
var s3 = document.createElement("style"); head.appendChild(s3);
s3.insertAdjacentText("beforeend", '.c{width:9px;height:9px;background-image:url("');
s3.insertAdjacentText("beforeend", o + "/s3.png");
s3.insertAdjacentText("beforeend", '")}');
var s4 = document.createElement("style"); head.appendChild(s4);
var end4 = T("')}"); s4.appendChild(T(".d{width:9px;height:9px;background-image:url('")); s4.appendChild(end4);
s4.insertBefore(T(o + "/s4.png"), end4);
setTimeout(function () {
  v1.data = o + "/s1b.png";
  setTimeout(function () {
    window.got = { t1: s1.textContent, t2: s2.textContent, t3: s3.textContent, t4: s4.textContent, v1: v1.data, n1: s1.childNodes.length };
  }, 800);
}, 800);
</script>`;

describe.skipIf(!wanted)("a <style> written in pieces, direct and proxied", () => {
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
            if (/\/s\d+b?\.png/.test(u)) {
                seen.push(`${req.headers.host}${u}`);
                res.writeHead(404);
                return res.end();
            }
            const origin = `http://localhost:${port}`;
            res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
            if (!u.startsWith("/cyrano/")) return res.end(`<!doctype html><head></head>${PROBE(origin)}`);
            const proxy = `http://127.0.0.1:${port}`;
            return res.end(`<!doctype html><head><script src="/rewriter.js"></script><script>window.$rewriter=window.$rewriter_init(window,{apiBaseURL:${JSON.stringify(proxy)},source:"/rewriter.js"}).inject();$rewriter.set_location(${JSON.stringify(origin + "/p/page")});</script></head>${PROBE(origin)}`);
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

    const run = async (url: string): Promise<{ got: unknown; seen: string[] }> => {
        seen.length = 0;
        const page = await browser.newPage();
        await page.goto(url);
        await page.waitForFunction(() => (window as unknown as { got?: unknown }).got !== undefined, undefined, { timeout: 8000 });
        const got = await page.evaluate(() => (window as unknown as { got: unknown }).got);
        await page.close();
        return { got, seen: [...new Set(seen)].sort() };
    };

    it("loads its images through the proxy and reads back as written", async () => {
        const direct = await run(`http://localhost:${port}/p/page`);
        const proxied = await run(`http://127.0.0.1:${port}/cyrano/http/localhost:${port}/p/page`);
        expect(direct.seen).toEqual(["s1.png", "s1b.png", "s2.png", "s3.png", "s4.png"].map((f) => `localhost:${port}/${f}`));
        const through = new RegExp(`^127\\.0\\.0\\.1:${port}/cyrano/http(?:![a-z]+)*/`);
        expect(proxied.seen.filter((s) => !through.test(s))).toEqual([]);
        expect(proxied.seen.map((s) => s.replace(through, "")).sort()).toEqual(direct.seen);
        expect(proxied.got).toEqual(direct.got);
    }, 30_000);
});
