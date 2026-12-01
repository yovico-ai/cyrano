// @vitest-environment node
//
// A frame's realm as its document of another origin finds it, in real
// Chromium, direct and through the real proxy (spec/Frames.agda
// realmKept). Page code reaches a frame while it still holds its initial
// about:blank (same origin as the page) and patches it — an anti-adblock
// bundle on tigerdroppings.com / freep.com replaced `removeChild` on every
// frame it reached, Google's sodar frame among them. Directly, that frame's
// navigation to another origin makes a new Window: the patches are gone.
// Through the proxy every document is the proxy's origin, so the browser
// keeps the about:blank's Window, patches and all: the sodar runner called
// the page's removeChild, which threw "Blocked a frame…". A document of the
// creator's own origin keeps the Window, both ways.
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const root = resolve(__dirname, "../../../..");
const binary = process.env.CYRANO_BINARY ?? resolve(root, "go/assets/cyrano");
const wanted = process.env.CYRANO_BROWSER === "1" && existsSync(binary);

type Page = { goto(u: string): Promise<unknown>; evaluate<T>(f: () => T): Promise<T>; waitForFunction(f: () => unknown, a?: unknown, o?: object): Promise<unknown>; on(e: string, f: (x: Error) => void): void };
type Context = { newPage(): Promise<Page>; close(): Promise<void> };
type Browser = { newContext(): Promise<Context>; close(): Promise<void> };

const free = (): Promise<number> => new Promise((r) => { const s = createServer().listen(0, "127.0.0.1", () => { const p = (s.address() as { port: number }).port; s.close(() => r(p)); }); });

// What the frame's own document sees of its realm, posted to its parent.
const PROBE = `<!doctype html><script>
  const d = document.createElement("div"), c = document.createElement("i"); d.appendChild(c);
  let rc; try { rc = d.removeChild(c) === c ? "native" : "patched"; } catch (e) { rc = "threw"; }
  parent.postMessage({ k: location.pathname, rc,
    foo: typeof window.foo, bar: typeof [].bar, hidden: typeof window.hidden,
    keys: Object.keys(window).filter((k) => k === "foo" || k === "hidden").join(","),
    json: JSON.stringify({ a: 1 }), proto: String(Node.prototype.removeChild).includes("[native code]") }, "*");
</script>`;

describe.skipIf(!wanted)("a frame's realm, patched while on about:blank, as its document finds it, in Chromium", () => {
    let browser: Browser;
    let upstream: Server;
    let proxy: ChildProcess;
    let proxyOrigin = "";
    let port0 = 0;

    beforeAll(async () => {
        upstream = createServer((req, res) => {
            const u = new URL(req.url ?? "/", "http://x");
            if (u.pathname === "/other" || u.pathname === "/same") {
                setTimeout(() => { res.writeHead(200, { "content-type": "text/html" }); res.end(PROBE); }, 300);
                return;
            }
            const other = `http://localhost:${port0}`;
            res.writeHead(200, { "content-type": "text/html" });
            return res.end(`<!doctype html><body><script>
                window.__seen = {};
                addEventListener("message", (e) => { window.__seen[e.data.k] = e.data; });
                for (const src of [${JSON.stringify(other)} + "/other", "/same"]) {
                    const f = document.createElement("iframe");
                    f.src = src;
                    document.body.appendChild(f);
                    const w = f.contentWindow;
                    w.Node.prototype.removeChild = function () { return "patched"; };
                    w.foo = 1;
                    w.Array.prototype.bar = 2;
                    Object.defineProperty(w, "hidden", { value: 3, configurable: true });
                    w.JSON.stringify = () => "patched";
                }
            </script>`);
        });
        await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
        port0 = (upstream.address() as { port: number }).port;
        const port = await free();
        proxyOrigin = `http://localhost:${port}`;
        proxy = spawn(binary, ["--assets", process.env.CYRANO_ASSETS ?? resolve(root, "go/assets"), "--log-level", "warn"], {
            env: { ...process.env, CYRANO_PUBLIC_URL: proxyOrigin, CYRANO_PORT: String(port), CYRANO_HOSTNAME: "localhost", CYRANO_HTTPS_ENABLED: "false" },
            stdio: "ignore",
        });
        for (let i = 0; i < 100; i++) {
            try { if ((await fetch(proxyOrigin + "/")).ok) break; } catch { /* starting */ }
            await new Promise((r) => setTimeout(r, 100));
        }
        const require = createRequire(new URL("../../../e2e/package.json", import.meta.url));
        const { chromium } = require("playwright") as { chromium: { launch(o?: object): Promise<Browser> } };
        browser = await chromium.launch();
    });
    afterAll(async () => {
        await browser?.close();
        proxy?.kill();
        upstream?.close();
    });

    const run = async (proxied: boolean): Promise<{ seen: Record<string, unknown>; errors: string[] }> => {
        const url = proxied ? `${proxyOrigin}/cyrano/http/127.0.0.1:${port0}/page` : `http://127.0.0.1:${port0}/page`;
        const ctx = await browser.newContext();
        const p = await ctx.newPage();
        const errors: string[] = [];
        p.on("pageerror", (e) => errors.push(String(e.message)));
        await p.goto(url);
        await p.waitForFunction(() => { const s = (window as unknown as { __seen: Record<string, unknown> }).__seen; return s && s["/other"] && s["/same"]; }, undefined, { timeout: 10_000 }).catch(async (e) => { console.log("TIMEOUT", proxied, errors, JSON.stringify(await p.evaluate(() => (window as unknown as { __seen: unknown }).__seen))); throw e; });
        const seen = await p.evaluate(() => (window as unknown as { __seen: Record<string, unknown> }).__seen);
        await ctx.close();
        return { seen, errors };
    };

    it("another origin's document gets a fresh realm; the creator's own keeps it", async () => {
        const direct = await run(false);
        const proxied = await run(true);
        expect(direct.errors).toEqual([]);
        expect(direct.seen["/other"]).toMatchObject({ rc: "native", foo: "undefined", bar: "undefined", hidden: "undefined", json: '{"a":1}', proto: true });
        expect(direct.seen["/same"]).toMatchObject({ rc: "patched", foo: "number", bar: "number", hidden: "number", json: "patched" });
        expect(proxied.errors).toEqual([]);
        expect(proxied.seen).toEqual(direct.seen);
    }, 60_000);
});
