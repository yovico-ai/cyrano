// @vitest-environment node
//
// A popup sent elsewhere while still on its initial about:blank, in real
// Chromium, direct and proxied. The pop-under pattern: `t =
// window.open(pageUrl, name, features); setTimeout(() => { t.location.href
// = adUrl }, 1)` — the popup has no runtime of its own yet, and its
// location was handed out native: the ad loaded straight from its origin,
// outside the proxy, and everything after it (iafd.com, 2026-11-30). A
// window on about:blank is the proxy's origin, part of the page tree: its
// location is a view (wrappers/wrapped-location.ts foreignLocationView),
// resolving against the caller's base as natively.
//
// Needs the built bundle and Playwright's Chromium; `make browser-check`.

import { createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const bundlePath = resolve(__dirname, "../../../../go/assets/client/rewriter.js");
const wanted = process.env.CYRANO_BROWSER === "1" && existsSync(bundlePath);

type Page = { goto(u: string): Promise<unknown>; waitForTimeout(n: number): Promise<void>; evaluate<T>(f: () => T): Promise<T>; close(): Promise<void> };
type Context = { newPage(): Promise<Page>; close(): Promise<void>; pages(): Page[] };
type Browser = { newContext(): Promise<Context>; close(): Promise<void> };

// The opener's script: three popups, each sent elsewhere at once.
// (Inserted as a script's text: the runtime rewrites it as the server
// rewrites a page's scripts — R3's wrap_location.)
const PROBE = (origin: string, other: string): string => {
    const code = `var a = window.open(${JSON.stringify(origin + "/p/next")}, "pa");
setTimeout(function () { a.location.href = ${JSON.stringify(other + "/landed-href")}; }, 1);
var b = window.open(${JSON.stringify(origin + "/p/next")}, "pb");
setTimeout(function () { b.location = "/landed-rel"; }, 1);
var c = window.open(${JSON.stringify(origin + "/p/next")}, "pc");
setTimeout(function () { c.location.replace(${JSON.stringify(other + "/landed-replace")}); }, 1);`;
    return `<body><script>var s = document.createElement("script"); s.text = ${JSON.stringify(code).replace(/</g, "\\u003c")}; document.body.appendChild(s);</script></body>`;
};

describe.skipIf(!wanted)("a popup sent elsewhere while on about:blank, direct and proxied", () => {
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
            if (/landed|\/p\/next/.test(u)) seen.push(`${req.headers.host}${u}`);
            res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
            if (/landed|\/p\/next/.test(u)) return res.end("<!doctype html>x");
            const origin = `http://localhost:${port}`, other = `http://other.localhost:${port}`;
            if (!u.startsWith("/cyrano/")) return res.end(`<!doctype html>${PROBE(origin, other)}`);
            const proxy = `http://127.0.0.1:${port}`;
            return res.end(`<!doctype html><script src="/rewriter.js"></script><script>window.$rewriter=window.$rewriter_init(window,{apiBaseURL:${JSON.stringify(proxy)},source:"/rewriter.js"}).inject();$rewriter.set_location(${JSON.stringify(origin + "/p/page")});</script>${PROBE(origin, other)}`);
        });
        await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
        port = (server.address() as { port: number }).port;
        const require = createRequire(new URL("../../../e2e/package.json", import.meta.url));
        const { chromium } = require("playwright") as { chromium: { launch(o?: object): Promise<Browser> } };
        browser = await chromium.launch({ args: ["--host-resolver-rules=MAP localhost 127.0.0.1, MAP other.localhost 127.0.0.1"] });
    });
    afterAll(async () => {
        await browser?.close();
        server?.close();
    });

    const run = async (url: string): Promise<string[]> => {
        seen.length = 0;
        const ctx = await browser.newContext();
        const page = await ctx.newPage();
        await page.goto(url);
        await page.waitForTimeout(1500);
        await ctx.close();
        return [...new Set(seen)].filter((s) => /landed/.test(s)).sort();
    };

    it("goes where it is sent, through the proxy", async () => {
        const direct = await run(`http://localhost:${port}/p/page`);
        expect(direct).toEqual([`localhost:${port}/landed-rel`, `other.localhost:${port}/landed-href`, `other.localhost:${port}/landed-replace`]);
        const proxied = await run(`http://127.0.0.1:${port}/cyrano/http/localhost:${port}/p/page`);
        const through = new RegExp(`^127\\.0\\.0\\.1:${port}/cyrano/http(?:![a-z]+)*/`);
        expect(proxied.filter((s) => !through.test(s))).toEqual([]);
        expect(proxied.map((s) => s.replace(through, "")).sort()).toEqual(direct);
    }, 30_000);
});
