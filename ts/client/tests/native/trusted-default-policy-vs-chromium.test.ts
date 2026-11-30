// @vitest-environment node
//
// A page's Trusted Types default policy at script-URL sinks, in real
// Chromium, direct and proxied. Under require-trusted-types-for the browser
// hands a string at such a sink to the page's default policy with (value,
// type name, sink name). Through the proxy the runtime rewrites the URL
// first: the policy was handed a URL the page never wrote, and a policy
// that allows its own scripts only refused it — Outlook's worker, "This
// document requires 'TrustedScriptURL' assignment" (2026-11-30). The
// runtime now asks the page's policy with the page's value itself (config
// ttr; spec Csp.requiresTrustedTypes; native/trusted.ts byDefaultPolicy),
// and a value it refuses is still refused.
//
// Needs the built bundle and Playwright's Chromium; `make browser-check`.

import { createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { rewriteCspContent } from "../../src/patches/html-rewriter";

const bundlePath = resolve(__dirname, "../../../../go/assets/client/rewriter.js");
const wanted = process.env.CYRANO_BROWSER === "1" && existsSync(bundlePath);

type Page = { on(e: string, f: (x: { message?: string }) => void): void; goto(u: string): Promise<unknown>; waitForFunction(f: () => unknown, a?: unknown, o?: { timeout: number }): Promise<unknown>; evaluate<T>(f: () => T): Promise<T>; close(): Promise<void> };
type Browser = { newPage(): Promise<Page>; close(): Promise<void> };

const CSP = "require-trusted-types-for 'script'; trusted-types default page";
const PROBE = `<script>
var log = [], out = {};
trustedTypes.createPolicy("default", {
  createScriptURL: function (v, t, sink) { log.push([v, t, sink]); return /^(w|s)\\d?\\.js$/.test(v) ? v : null; },
  createHTML: function (v, t, sink) { log.push([v, t, sink]); return /evil/.test(v) ? null : v; },
  createScript: function (v, t, sink) { log.push([v, t, sink]); return /evil/.test(v) ? null : v; },
});
var t = function (n, f) { try { f(); out[n] = "ok"; } catch (e) { out[n] = e.name + ": " + e.message; } };
t("worker", function () { new Worker("w.js"); });
t("worker refused", function () { new Worker("evil.js"); });
var s = document.createElement("script");
t("script.src", function () { s.src = "s.js"; });
t("setAttribute src", function () { document.createElement("script").setAttribute("src", "s2.js"); });
var d = document.createElement("div");
t("innerHTML", function () { d.innerHTML = "<b>hi</b>"; });
t("innerHTML refused", function () { d.innerHTML = "<b>evil</b>"; });
t("insertAdjacentHTML", function () { d.insertAdjacentHTML("beforeend", "<i>x</i>"); });
t("DOMParser", function () { new DOMParser().parseFromString("<p>y</p>", "text/html"); });
t("script.text", function () { document.createElement("script").text = "var a = 1"; });
t("eval", function () { out.evalValue = eval("1 + 1"); });
t("eval refused", function () { eval("'evil'"); });
t("setTimeout", function () { setTimeout("window.timed = 1", 0); });
t("Function", function () { out.fnValue = new Function("return 7")(); });
// A worker made in rewritten code (R10: wrap_worker_url) with the page's own
// TrustedScriptURL, from a named policy: it stayed a string and was refused
// (Outlook, 2026-11-30).
var pp = trustedTypes.createPolicy("page", { createScriptURL: function (u) { return u; }, createScript: function (c) { return c; } });
window.pp = pp;
setTimeout(pp.createScript('try { new Worker(pp.createScriptURL("w3.js")); out["worker in rewritten code"] = "ok"; } catch (e) { out["worker in rewritten code"] = e.name + ": " + e.message; }'), 0);
setTimeout(function () { window.got = { log: log, out: out, src: s.src.slice(-4), html: d.innerHTML, timed: window.timed }; }, 300);
</script>`;

describe.skipIf(!wanted)("a page's Trusted Types default policy at script URL sinks, direct and proxied", () => {
    let browser: Browser;
    let server: Server;
    let port = 0;

    beforeAll(async () => {
        const bundle = readFileSync(bundlePath, "utf8");
        server = createServer((req, res) => {
            const proxy = `http://127.0.0.1:${port}`;
            const u = req.url ?? "";
            if (u === "/rewriter.js") {
                res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
                return res.end(bundle);
            }
            if (/\.js(\?|$)/.test(u)) {
                res.writeHead(200, { "content-type": "text/javascript" });
                return res.end("");
            }
            const proxied = u.startsWith("/cyrano/");
            res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": proxied ? rewriteCspContent(CSP, proxy, "crn_tt_test") : CSP });
            if (!proxied) return res.end(`<!doctype html>${PROBE}`);
            const page = `http://localhost:${port}/p/page`;
            return res.end(`<!doctype html><script src="/rewriter.js"></script><script>window.$rewriter=window.$rewriter_init(window,{apiBaseURL:${JSON.stringify(proxy)},source:"/rewriter.js",tt:"crn_tt_test",ttr:true}).inject();$rewriter.set_location(${JSON.stringify(page)});</script>${PROBE}`);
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
        const errors: string[] = [];
        page.on("pageerror", (e) => errors.push(String(e.message)));
        await page.goto(url);
        await page.waitForFunction(() => (window as unknown as { got?: unknown }).got !== undefined, undefined, { timeout: 8000 })
            .catch(() => { throw new Error(`${url}: no result; page errors: ${errors.join(" | ")}`); });
        const got = await page.evaluate(() => (window as unknown as { got: unknown }).got);
        await page.close();
        return got;
    };

    it("judges the page's own values, allows and refuses as directly", async () => {
        const direct = await run(`http://localhost:${port}/p/page`);
        const proxied = await run(`http://127.0.0.1:${port}/cyrano/http/localhost:${port}/p/page`);
        expect(direct).toMatchObject({ out: { worker: "ok", "script.src": "ok", "setAttribute src": "ok" } });
        expect((direct as { out: Record<string, string> }).out["worker refused"]).toMatch(/^TypeError: .*TrustedScriptURL/);
        // Known (CLAUDE.md): a value the policy refuses goes to the native
        // as the runtime's text, which asks the policy again; so does the
        // Function constructor's rewritten body after the page's own source
        // was judged. Those second asks — the runtime's text — are the only
        // difference; every first judgement is of the page's own value.
        const ours = (e: string[]): boolean => /\/cyrano\/|sourceURL=crn-fn/.test(e[0]!);
        const p = proxied as { log: string[][] };
        if (process.env.TT_DEBUG) console.log(JSON.stringify({ direct, proxied }));
        const firsts = p.log.filter((e, i) => !ours(e) && !(i > 0 && JSON.stringify(p.log[i - 1]) === JSON.stringify(e) && /evil/.test(e[0]!)));
        expect({ ...p, log: firsts }).toEqual(direct);
    }, 30_000);
});
