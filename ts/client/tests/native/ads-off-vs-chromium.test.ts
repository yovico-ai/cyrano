// @vitest-environment node
//
// The toolbar's ads control, through the real proxy in Chromium (spec
// AdsOff.agda, Toolbar.agda region "ads"): a document is told the
// session's setting and its token (config "ads"); a click on the control
// writes it (Go server/adsoff.go) and the page loads again, told the new
// setting. Off by default.
//
// Needs the server binary and Playwright's Chromium; `make browser-check`.

import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TOOLBAR, initialLeft } from "../../src/ui/toolbar";

const root = resolve(__dirname, "../../../..");
const binary = process.env.CYRANO_BINARY ?? resolve(root, "go/assets/cyrano");
const wanted = process.env.CYRANO_BROWSER === "1" && existsSync(binary);

type Resp = { url(): string; text(): Promise<string>; request(): { resourceType(): string } };
type Page = { goto(u: string): Promise<unknown>; on(e: "response", f: (r: Resp) => void): void; mouse: { click(x: number, y: number): Promise<void> };
    waitForTimeout(ms: number): Promise<void>; close(): Promise<void> };
type Browser = { newPage(o?: object): Promise<Page>; close(): Promise<void> };

const free = (): Promise<number> => new Promise((r) => { const s = createServer().listen(0, "127.0.0.1", () => { const p = (s.address() as { port: number }).port; s.close(() => r(p)); }); });

describe.skipIf(!wanted)("the ads control, in Chromium, through the proxy", () => {
    let browser: Browser;
    let upstream: Server;
    let proxy: ChildProcess;
    let proxyOrigin = "";
    let port0 = 0;

    beforeAll(async () => {
        upstream = createServer((_req, res) => {
            res.writeHead(200, { "content-type": "text/html" });
            res.end("<!doctype html><title>t</title><body><p>a page</p>");
        });
        await new Promise<void>((r) => upstream.listen(0, "0.0.0.0", () => r()));
        port0 = (upstream.address() as { port: number }).port;
        const port = await free();
        proxyOrigin = `http://localhost:${port}`;
        proxy = spawn(binary, ["--assets", process.env.CYRANO_ASSETS ?? resolve(root, "go/assets"), "--log-level", "warn"], {
            env: { ...process.env, CYRANO_PUBLIC_URL: proxyOrigin, CYRANO_PORT: String(port), CYRANO_HOSTNAME: "localhost", CYRANO_HTTPS_ENABLED: "false", CYRANO_COOKIE_DIR: "", CYRANO_TURN_PORT: "0" },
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

    it("tells the document the setting; the control flips it and loads the page again", async () => {
        const page = await browser.newPage({ viewport: { width: 800, height: 400 } });
        const told: string[] = [];
        page.on("response", (r) => {
            if (r.request().resourceType() !== "document") return;
            void r.text().then((t) => { const m = t.match(/"ads":\{"off":(true|false)/); told.push(m ? m[1]! : "none"); }, () => {});
        });
        await page.goto(`${proxyOrigin}/cyrano/http/127.0.0.1:${port0}/`);
        await page.waitForTimeout(500);
        expect(told).toEqual(["false"]); // off by default: ads as directly

        // The control: one jump-width before ">>" (spec Toolbar.region "ads").
        const left = initialLeft(800, TOOLBAR.width);
        await page.mouse.click(left + TOOLBAR.width - 2 * TOOLBAR.jump + TOOLBAR.jump / 2, TOOLBAR.height / 2);
        for (let i = 0; i < 40 && told.length < 2; i++) await page.waitForTimeout(100);
        expect(told).toEqual(["false", "true"]);

        await page.mouse.click(left + TOOLBAR.width - 2 * TOOLBAR.jump + TOOLBAR.jump / 2, TOOLBAR.height / 2);
        for (let i = 0; i < 40 && told.length < 3; i++) await page.waitForTimeout(100);
        expect(told).toEqual(["false", "true", "false"]);
        await page.close();
    }, 60_000);
});
