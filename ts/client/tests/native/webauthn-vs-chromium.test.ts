// @vitest-environment node
//
// WebAuthn through the proxy, in real Chromium, direct and proxied (spec/
// WebAuthn.agda). Proxied, the page's RP ID is not the proxy's host: Chrome
// fetched https://<rp>/.well-known/webauthn itself, outside the proxy, and
// refused with a SecurityError (m.facebook.com's conditional sign-in,
// 2026-11-30). The runtime answers as Chrome does for a user with no
// passkey for the site: a conditional request waits until its signal
// aborts, a modal one is refused (NotAllowedError, as when the user
// dismisses Chrome's dialog — not measured directly: the dialog closes a
// driven Chrome), the Signal API does nothing.
//
// Needs the built bundle and Playwright's Chromium; `make browser-check`.

import { createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { NOT_ALLOWED } from "../../src/patches/webauthn";

const bundlePath = resolve(__dirname, "../../../../go/assets/client/rewriter.js");
const wanted = process.env.CYRANO_BROWSER === "1" && existsSync(bundlePath);

type Page = { goto(u: string): Promise<unknown>; evaluate<T>(f: string | (() => T)): Promise<T>; close(): Promise<void> };
type Browser = { newPage(): Promise<Page>; close(): Promise<void> };

const PROBE = `<script>
window.run = async function (modal) {
  var out = {}, ch = new Uint8Array(32), wait = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  var ac = new AbortController(), state = "pending";
  navigator.credentials.get({ publicKey: { challenge: ch, rpId: "localhost" }, mediation: "conditional", signal: ac.signal })
    .then(function () { state = "resolved"; }, function (e) { state = "rejected " + e.name + ": " + e.message + " | own reason " + (e === ac.signal.reason); });
  await wait(1500); out.conditional = state;
  ac.abort(); await wait(200); out.aborted = state;
  var ac2 = new AbortController(); ac2.abort("why");
  try { await navigator.credentials.get({ publicKey: { challenge: ch }, mediation: "conditional", signal: ac2.signal }); out.preAborted = "resolved"; }
  catch (e) { out.preAborted = typeof e === "string" ? "reason " + e : e.name + ": " + e.message; }
  if (PublicKeyCredential.signalUnknownCredential) {
    try { out.signal = String(await PublicKeyCredential.signalUnknownCredential({ rpId: "localhost", credentialId: "AAAA" })); } catch (e) { out.signal = e.name + ": " + e.message; }
  }
  if (modal) {
    try { await navigator.credentials.get({ publicKey: { challenge: ch, rpId: "localhost", timeout: 1000 } }); out.modal = "resolved"; } catch (e) { out.modal = e.name + ": " + e.message; }
    try { await navigator.credentials.create({ publicKey: { challenge: ch, rp: { name: "x" }, user: { id: ch, name: "u", displayName: "u" }, pubKeyCredParams: [{ type: "public-key", alg: -7 }] } }); out.create = "resolved"; } catch (e) { out.create = e.name + ": " + e.message; }
  }
  return out;
};
</script>`;

describe.skipIf(!wanted)("WebAuthn, direct and proxied", () => {
    let browser: Browser;
    let server: Server;
    let port = 0;

    beforeAll(async () => {
        const bundle = readFileSync(bundlePath, "utf8");
        server = createServer((req, res) => {
            const u = req.url ?? "";
            if (u === "/rewriter.js") {
                res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
                return res.end(bundle);
            }
            res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
            if (!u.startsWith("/cyrano/")) return res.end(`<!doctype html>${PROBE}`);
            const proxy = `http://127.0.0.1:${port}`;
            return res.end(`<!doctype html><script src="/rewriter.js"></script><script>window.$rewriter=window.$rewriter_init(window,{apiBaseURL:${JSON.stringify(proxy)},source:"/rewriter.js"}).inject();$rewriter.set_location(${JSON.stringify(`http://localhost:${port}/p/page`)});</script>${PROBE}`);
        });
        await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
        port = (server.address() as { port: number }).port;
        const require = createRequire(new URL("../../../e2e/package.json", import.meta.url));
        const { chromium } = require("playwright") as { chromium: { launch(o?: object): Promise<Browser> } };
        // Headless Chromium has no passkey UI: it refuses a conditional
        // request at once (NotSupportedError "Resident credentials…"); a
        // headed Chrome waits for the user (measured; identical capability
        // answers). HEADED=1 (on a nested display) compares with direct.
        browser = await chromium.launch({ headless: process.env.HEADED !== "1", args: ["--host-resolver-rules=MAP localhost 127.0.0.1"] });
    });
    afterAll(async () => {
        await browser?.close();
        server?.close();
    });

    const run = async (url: string, modal: boolean): Promise<Record<string, string>> => {
        const page = await browser.newPage();
        await page.goto(url);
        const out = await page.evaluate<Record<string, string>>(`window.run(${modal})`);
        await page.close();
        return out;
    };

    it("a conditional request waits, as in a headed Chrome; a modal one is refused", async () => {
        const proxied = await run(`http://127.0.0.1:${port}/cyrano/http/localhost:${port}/p/page`, true);
        const { modal, create, ...rest } = proxied;
        // as a headed Chrome answers, signed out (measured)
        expect(rest).toMatchObject({ conditional: "pending", aborted: "rejected AbortError: signal is aborted without reason | own reason true", preAborted: "reason why" });
        if (process.env.HEADED === "1") expect(rest).toEqual(await run(`http://localhost:${port}/p/page`, false));
        expect(modal).toBe(`NotAllowedError: ${NOT_ALLOWED}`);
        expect(create).toBe(`NotAllowedError: ${NOT_ALLOWED}`);
    }, 30_000);
});
