// Worker scripts built from Blobs get their own $rewriter — without
// touching the page's Blob.
//
// Anti-bot challenge scripts (Cloudflare's included) commonly run their
// fingerprinting logic in a Worker built like:
//
//   new Worker(URL.createObjectURL(new Blob([src], {type: "text/javascript"})))
//
// A Worker is a separate realm: window-level patches never apply there, and
// a blob: worker's relative fetch/XHR resolve against the proxy origin. Its
// source must be rewritten and preceded by the worker runtime.
//
// The page cannot tell (REQUIREMENTS.md), so the page's own Blob stays
// exactly as the page made it — its size, text() and any hash of it are
// native. Instead:
//   * the Blob constructor only records the source of a JS-typed Blob made
//     of strings (the Blob returned is the native one);
//   * URL.createObjectURL maps the object URL to that source;
//     URL.revokeObjectURL forgets it;
//   * new Worker(thatURL) is given a private object URL whose Blob holds the
//     worker runtime preamble and the rewritten source (workerScriptFor).
//
// Any other worker script the page hands over as a blob: or data: URL — a
// Blob without a type (Permutive: `new Blob([code])`), one from a Response
// or binary parts, a data:application/javascript URL — is read back when
// the Worker is made (a synchronous read of the page's own URL, which is
// still valid then) and treated the same way.
//
// The private copy is made only for a worker the native would run
// (spec/WorkerSource.agda): a module worker whose script's type is not a
// JavaScript MIME type is left to the native, which fails it.
//
// Known gap: the object URL's origin is the proxy's (blob:http://proxy/…)
// where natively it is the site's; translating blob: URLs is a follow-up.
import { readDataUrl } from "../url/data-url";
import { specifierProxifier } from "./blob-document";
import { rewriteUrl, type Dest } from "../url/containment";
import type { RewriteOne } from "./referrer-policy";
import { SafeMap, SafeSet, SafeWeakMap, nO, nR, ncall, sIncludes, sStarts } from "../native/intrinsics";
import type { ClientConfig } from "../config";
import { rewriteJsSource, defaultJsRewriteOptions } from "../js/rewriter";
import { wrapConstructor, wrapMethod } from "../native/surface";
import { workerRuns } from "./script-kind";

export type WorkerScriptFor = (url: string, module: boolean) => string | undefined;

/**
 * A worker's private blob: URL (its rewritten script) → the page's URL it
 * was made for: the URL the page's Worker error events name (error-events.ts).
 */
export const pageBlobOf = new SafeMap<string, string>();

export function patchBlobWorkerSource(
    targetWindow: Window,
    config: ClientConfig,
    getCurrentBaseUrl: () => URL,
): WorkerScriptFor {
    saveXhr(targetWindow);
    const w = targetWindow as unknown as { URL?: typeof URL; Blob?: typeof Blob };
    const sources = new SafeWeakMap<object, { source: string; type: string }>();
    const byUrl = new SafeMap<string, { source: string; type: string }>();
    const privateUrl = new SafeMap<string, string>();
    const NativeBlob = wrapConstructor<typeof Blob>(targetWindow, "Blob", (Native, args, newTarget) => {
        const blob = nR.construct(Native, args, newTarget as typeof Blob);
        const [parts, options] = args as [unknown, BlobPropertyBag | undefined];
        const type = options?.type;
        if (isJsLikeType(type) && Array.isArray(parts) && parts.every((p) => typeof p === "string")) {
            sources.set(blob, { source: (parts as string[]).join(""), type: blob.type }); // the type as the Blob holds it
        }
        return blob;
    });
    const URLs = w.URL;
    if (!NativeBlob || !URLs) return () => undefined;
    const nativeCreate = wrapMethod<(o: object) => string>(URLs, "createObjectURL", (native, self, args) => {
        const url = nR.apply(native, self, args) as string;
        const src = sources.get(args[0]);
        if (src) byUrl.set(url, src);
        return url;
    });
    // A URL revoked before the worker is made fails natively, even in the
    // same turn, and silently (Akamai's sensor tries it). One revoked here is
    // not read at all: the read failed too, but logged "Failed to load
    // resource: net::ERR_FILE_NOT_FOUND" where the native logs nothing.
    const revoked = new SafeSet<string>();
    wrapMethod<(u: string) => void>(URLs, "revokeObjectURL", (native, self, args) => {
        const u = String(args[0]);
        byUrl.delete(u);
        if (sStarts(u, "blob:")) {
            if (revoked.size >= 4096) revoked.clear();
            revoked.add(u);
        }
        return nR.apply(native, self, args) as void;
    });
    return (url, module) => {
        const src = byUrl.get(url) ?? (revoked.has(url) ? undefined : readScript(targetWindow, url));
        if (!src || !nativeCreate || !workerRuns(module, src.type)) return undefined;
        const key = `${module ? "m" : "c"} ${url}`;
        let priv = privateUrl.get(key);
        if (!priv) {
            // The worker's location is the page's blob: or data: URL, as given
            // (its fragment too: thangs.com's Turbopack config), its base that
            // URL — against which nothing relative resolves, as natively.
            // A blob: URL the page made carries the proxy's origin: the worker
            // is told the page's, as directly (blob:<page origin>/<uuid>).
            let own: string;
            let held = url;
            try {
                own = new URL(url, getCurrentBaseUrl()).href;
                held = own;
                const proxyOrigin = new URL(config.apiBaseURL).origin;
                if (sStarts(own, "blob:" + proxyOrigin + "/")) own = "blob:" + getCurrentBaseUrl().origin + own.slice(5 + proxyOrigin.length);
            } catch { own = getCurrentBaseUrl().href; }
            // A module's static imports are proxified against its own URL (an
            // absolute one, as a blob's base resolves nothing relative): they
            // went to their origins.
            const opts = defaultJsRewriteOptions();
            opts.globalScript = true; // its preamble gives the worker the runtime
            if (module) {
                opts.baseUrl = own;
                opts.proxify = specifierProxifier(Object.assign((u: string): string => rewriteUrl(u, getCurrentBaseUrl(), config), {
                    withMark: (u: string, p: string | null, d: Dest | null): string => rewriteUrl(u, getCurrentBaseUrl(), config, p ?? undefined, d ?? undefined),
                }) as unknown as RewriteOne);
            }
            const body = buildWorkerPreamble(config, own, module) + rewriteJsSource(src.source, opts);
            priv = nR.apply(nativeCreate, URLs, [new NativeBlob([body], { type: module ? src.type : "text/javascript" })]) as string;
            privateUrl.set(key, priv);
            pageBlobOf.set(priv, held);
        }
        return priv;
    };
}

/**
 * The text behind a blob: or data: worker URL, read synchronously (the
 * Worker constructor is synchronous, and the page may revoke the URL right
 * after it). Undefined for any other URL or when it cannot be read.
 */
// The XMLHttpRequest the runtime reads a worker script with: the one
// saved at load, its methods called as saved — never the page's, which a
// script may have wrapped by then (Dynatrace's made the synchronous read
// asynchronous and the read came back empty; Dynatrace's wrapper was in
// the read's path on Walgreens).
type SavedXhr = {
    Ctor: typeof XMLHttpRequest;
    open: (...a: unknown[]) => void; send: (...a: unknown[]) => void; mime: (m: string) => void;
    status: () => number; text: () => string; header: (n: string) => string | null;
};
const savedXhr = new SafeWeakMap<object, SavedXhr>();

function saveXhr(targetWindow: Window): void {
    const XHR = (targetWindow as unknown as { XMLHttpRequest?: typeof XMLHttpRequest }).XMLHttpRequest;
    const P = XHR?.prototype;
    if (!XHR || !P) return;
    // The accessors as saved; where there are none (a test's stand-in), plain reads.
    const get = (k: string): (() => unknown) => (nO.getOwnPropertyDescriptor(P, k)?.get as (() => unknown) | undefined)
        ?? function (this: Record<string, unknown>) { return this[k]; };
    savedXhr.set(targetWindow, {
        Ctor: XHR, open: P.open as SavedXhr["open"], send: P.send as SavedXhr["send"], mime: P.overrideMimeType as SavedXhr["mime"],
        status: get("status") as SavedXhr["status"], text: get("responseText") as SavedXhr["text"], header: P.getResponseHeader as SavedXhr["header"],
    });
}

function readScript(targetWindow: Window, url: string): { source: string; type: string } | undefined {
    return readBlob(targetWindow, url, "text/javascript; charset=utf-8");
}

/** A blob: or data: URL's text and type, read synchronously with the XHR saved at load (undefined when it cannot be). */
export function readBlob(targetWindow: Window, url: string, mime: string): { source: string; type: string } | undefined {
    if (!/^(blob|data):/i.test(url)) return undefined;
    // A data: URL is decoded here, not read (spec/Csp.agda readable: the
    // page's connect policy is not given data:, so a read would be refused).
    if (/^[\x00-\x20]*data:/i.test(url)) {
        const d = readDataUrl(url);
        if (d) {
            try {
                const text = new (targetWindow as unknown as { TextDecoder: typeof TextDecoder }).TextDecoder("utf-8").decode(new Uint8Array(d.body));
                return { source: text, type: d.head === "" ? "text/plain;charset=US-ASCII" : d.head };
            } catch { /* read it */ }
        }
    }
    const s = savedXhr.get(targetWindow);
    if (!s) return undefined;
    try {
        const x = nR.construct(s.Ctor, []) as XMLHttpRequest;
        ncall(s.open, x, "GET", url, false);
        ncall(s.mime, x, mime);
        ncall(s.send, x);
        const status = ncall(s.status, x) as number;
        if (status !== 200 && status !== 0) return undefined;
        return { source: ncall(s.text, x) as string, type: (ncall(s.header, x, "Content-Type") as string | null) ?? "" };
    } catch {
        return undefined;
    }
}

function isJsLikeType(type: string | undefined): boolean {
    if (!type) return false;
    const t = type.toLowerCase();
    return sIncludes(t, "javascript") || sIncludes(t, "ecmascript");
}

/**
 * A synchronous `importScripts()` call loads the full rewriter.js bundle
 * (including this worker's own `$rewriter_init_worker`, see rewriter.ts and
 * runtime/worker-bootstrap.ts) into the worker's scope before any of its own
 * (rewritten) code runs. importScripts is classic-worker-only and
 * synchronous/blocking — module workers (`{type: "module"}`) don't support
 * it, which is a known limitation: a module-worker's own fetch/XHR calls
 * won't get proxified by this path.
 */
function buildWorkerPreamble(config: ClientConfig, hrefAtCreation: string, module: boolean): string {
    const rewriterJsUrl = config.apiBaseURL + config.source;
    // A module worker has no importScripts and evaluates its imports first:
    // the server's init module (Go server.WorkerInitPath) runs the same
    // preamble as its first import.
    if (module) {
        return `import ${JSON.stringify(`${config.apiBaseURL}/cyrano-worker-init.js?u=${encodeURIComponent(hrefAtCreation)}`)};\n`;
    }
    // Under Trusted Types (a blob worker has its creator's policy)
    // importScripts takes a TrustedScriptURL: made by the runtime's policy,
    // which the runtime is then handed (Go: server.workerPreamble).
    const url = JSON.stringify(rewriterJsUrl);
    return (
        `(function(p,i){try{p=self.trustedTypes.createPolicy(${JSON.stringify(config.tt ?? "")},` +
        `{createHTML:i,createScript:i,createScriptURL:i})}catch(e){p=null}` +
        `importScripts(p?p.createScriptURL(${url}):${url});` +
        `self.$rewriter=self.$rewriter_init_worker(${JSON.stringify(config)},${JSON.stringify(hrefAtCreation)},p);` +
        `self.$__crn_key__=null})(null,function(s){return s});\n`
    );
}
