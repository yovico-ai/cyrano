// @vitest-environment node
//
// A worker that hardens its own global, in real Chromium, direct and through
// the real proxy: it deletes every global but the language's own and
// freezes the global object (SES-style; ChatGPT's "Writing" card runner),
// then keeps working — computed member reads and posts on a MessagePort.
// Through the proxy, before: the R5 key on the frozen global went stale
// (`o[k]` read undefined), the runtime's helpers threw on globals the page
// had deleted ("URL is not defined" on every port post), and with `self`
// gone the runtime no longer knew the global (native/hidden-globals.ts).
//
// Needs the server binary and Playwright's Chromium; `make browser-check`.

import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const root = resolve(__dirname, "../../../..");
const binary = process.env.CYRANO_BINARY ?? resolve(root, "go/assets/cyrano");
const wanted = process.env.CYRANO_BROWSER === "1" && existsSync(binary);

type Req = { url(): string };
type Page = { goto(u: string): Promise<unknown>; reload(): Promise<unknown>; evaluate<T>(f: () => T): Promise<T>; on(e: "request", f: (r: Req) => void): void; close(): Promise<void> };
type Browser = { newPage(): Promise<Page>; close(): Promise<void> };



const free = (): Promise<number> => new Promise((r) => { const s = createServer().listen(0, "127.0.0.1", () => { const p = (s.address() as { port: number }).port; s.close(() => r(p)); }); });

const WORKER = `
const KEEP = new Set(["Array","Error","Function","JSON","Map","Number","Object","Promise","Proxy","Reflect","RegExp","Set","String","Symbol","TypeError","WeakMap","WeakSet","globalThis","undefined","Infinity","NaN"]);
self.addEventListener("message", (ev) => {
  const port = ev.ports[0];
  for (let t = globalThis; t !== null && t !== Object.prototype; t = Object.getPrototypeOf(t))
    for (const r of Reflect.ownKeys(t)) {
      if (typeof r === "string" && KEEP.has(r)) continue;
      try { Reflect.set(t, r, void 0); } catch (e) {}
      try { Reflect.deleteProperty(t, r); } catch (e) {}
    }
  const out = [];
  const step = (f) => { try { out.push(String(f())); } catch (e) { out.push(e.name); } };
  step(() => { const o = { a: 1 }; const k = ["a"][0]; return o[k]; });
  step(() => { port.postMessage("before-freeze"); return "posted"; });
  step(() => { Object.freeze(globalThis); return Object.isFrozen(globalThis); });
  step(() => { const o = { b: 2 }; const k = ["b"][0]; return o[k]; });
  step(() => { const o = { c: 3 }; let k = "c"; return o[k] + o[k]; });
  port.postMessage(out);
});`;

const PAGE = (): string => `<!doctype html>
<script>
window.out = new Promise((ok) => {
  const w = new Worker(URL.createObjectURL(new Blob([${JSON.stringify(WORKER)}], { type: "text/javascript" })));
  const ch = new MessageChannel(); const got = [];
  ch.port1.onmessage = (e) => { got.push(e.data); if (Array.isArray(e.data)) ok(got); };
  w.onerror = (e) => ok(["worker error: " + e.message]);
  w.postMessage("go", [ch.port2]);
  setTimeout(() => ok(got.length ? got : ["timeout"]), 4000);
});
</script>`;

describe.skipIf(!wanted)("a worker that hardens its global, in Chromium, through the proxy", () => {
    let browser: Browser;
    let upstream: Server;
    let proxy: ChildProcess;
    let proxyOrigin = "";
    let port0 = 0;

    beforeAll(async () => {
        upstream = createServer((_req, res) => {
            res.writeHead(200, { "content-type": "text/html" });
            return res.end(PAGE());
        });
        await new Promise<void>((r) => upstream.listen(0, "0.0.0.0", () => r()));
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

    const run = async (url: string): Promise<unknown> => {
        const page = await browser.newPage();
        await page.goto(url);
        const out = await page.evaluate(() => (window as unknown as { out: Promise<unknown> }).out);
        await page.close();
        return out;
    };

    it("keeps reading members and posting after the page deletes and freezes its globals, as directly", async () => {
        const direct = await run(`http://127.0.0.1:${port0}/page`);
        const proxied = await run(`${proxyOrigin}/cyrano/http/127.0.0.1:${port0}/page`);
        expect(direct).toEqual(["before-freeze", ["1", "posted", "true", "2", "6"]]);
        expect(proxied).toEqual(direct);
    }, 120_000);
});
