// initWorker(config, href) — builds the `$rewriter`-equivalent object for a
// Worker's own global scope, and patches that scope's fetch/XHR/importScripts.
//
// Workers are a SEPARATE JS execution context from the page: `window`-level
// prototype patches (patches/install.ts) never apply inside one. Without this,
// a Worker's own `fetch`/`XMLHttpRequest`/`importScripts` calls to relative or
// absolute-path URLs resolve and dispatch against the worker's own origin
// un-rewritten — landing bare, un-prefixed requests on the proxy's own
// listener instead of being routed to the upstream. See
// patches/blob-worker-source.ts for how this gets invoked (a synchronous
// `importScripts()` call prepended to the worker's own source, followed by a
// call to the function this module exposes as `self.$rewriter_init_worker`).
//
// Most JS_WRAP_* helpers are plain functions with no DOM dependency and are
// reused verbatim from the main-thread wrapper modules — only location
// (WorkerLocation has no assign/replace/reload) and the fetch/XHR/
// importScripts patching are worker-specific.

import { patchOldFileSystem } from "../patches/old-filesystem";
import { isLocationObject } from "../native/brand";
import { nO, nR } from "../native/intrinsics";
import { patchReflection } from "../native/hidden-globals";
import { patchStorageNames } from "../patches/storage";
import { patchCacheUrls } from "../patches/cache-urls";
import { honourOptionalChains } from "./optional";
import type { ClientConfig } from "../config";
import { unwrapErrorMessage, unwrapRejection } from "../url/error-text";
import { patchPerformanceEntryNames } from "../patches/install";
import { patchTimers } from "../patches/timers";
import { patchNotification } from "../patches/notification";
import { patchWebTransport } from "../patches/browser-windows";
import { isUrlLikeSpecifier, rewriteUrl, unwrapProxiedUrl } from "../url/containment";
import { metaResolver } from "../wrappers/meta-resolve";
import { WorkerWrappedLocation } from "../wrappers/worker-location";
import {
    wrapGetTopWindow,
    wrapTopWindow,
    wrapParentWindow,
} from "../wrappers/window-tree";
import { wrapDocumentWrite } from "../wrappers/document-write";
import { wrapPostMessage } from "../wrappers/post-message";
import { wrapEval, wrapEvalArg, wrapEvalMemexp } from "../wrappers/eval";
import { installToStringMask, wrapAccessor, wrapMethod } from "../native/surface";
import { patchErrorStacks } from "../native/error-stack";
import { patchFetch } from "../patches/fetch";
import { initTrusted, isTrustedValue, trusted } from "../native/trusted";
import { patchResponseHeaders } from "../patches/response-headers";
import { patchXmlHttpRequest } from "../patches/xhr";
import { patchWebSocket } from "../patches/websocket";
import { patchEventSource } from "../patches/event-source";
import { patchWorker } from "../patches/worker";
import { patchBlobWorkerSource } from "../patches/blob-worker-source";
import { patchFunctionConstructor } from "../patches/function-ctor";

// Subset of RewriterApi (api-types.ts) that's meaningful inside a Worker —
// no DOM, no cookies, no iframe/window-tree navigation.
export interface WorkerRewriterApi {
    wrap_get_location(loc: unknown): WorkerWrappedLocation;
    wrap_set_location(loc: unknown, setter: (v: string) => void): { value: string };
    wrap_location(arg: { obj: unknown }): { location: unknown };
    wrap_get_top_window(top: unknown): unknown;
    wrap_top_window(arg: { obj: unknown }): { top: unknown };
    wrap_parent_window(arg: { obj: unknown }): { parent: unknown };
    wrap_document_write(arg: { obj: unknown }): unknown;
    wrap_postMessage(arg: { obj: unknown }): unknown;
    wrap_member_expression(obj: unknown, prop: PropertyKey): unknown;
    wrap_pattern(source: unknown): unknown;
    wrap_eval(evalFn: typeof eval): typeof eval;
    wrap_eval_arg(evalFn: typeof eval, source: unknown): unknown;
    wrap_eval_memexp(obj: unknown): unknown;
    wrap_import_arg(specifier: unknown, scriptUrl?: unknown): unknown;
    wrap_import_result<T>(p: T): T;
    wrap_meta_resolve(meta: unknown): unknown;
    wrap_worker_url(url: unknown): unknown;
}

/** Minimal shape we need from the worker's global scope — avoids depending on `WorkerGlobalScope` lib types. */
interface PatchableWorkerScope {
    fetch?: typeof fetch;
    XMLHttpRequest?: typeof XMLHttpRequest;
    importScripts?: (...urls: string[]) => void;
    location?: object;
}

export function initWorker(
    config: ClientConfig,
    hrefAtCreation: string,
    policy?: unknown,
    scope: PatchableWorkerScope = globalThis as unknown as PatchableWorkerScope,
): WorkerRewriterApi {
    // The runtime's Trusted Types policy: the preamble made it to load the
    // runtime with (native/trusted.ts).
    initTrusted(scope, config.tt, policy);
    // The worker's own URL as the page has it. A worker the server serves
    // is told the URL the server saw, which has no fragment (the browser
    // never sends it); the worker's own location still holds the proxied
    // URL with it — Turbopack passes its chunk list there (thangs.com:
    // "Missing worker bootstrap config"). A worker the runtime made of a
    // page's blob: or data: script is told the page's URL.
    let href = hrefAtCreation;
    try {
        const own = String((scope as unknown as { location?: { href?: unknown } }).location?.href ?? "");
        const original = own ? unwrapProxiedUrl(own, config) : own;
        if (original && original !== own) href = original;
    } catch { /* as told */ }
    const baseUrl = new URL(href);
    // Computed once, with the URL constructor as it is now: rewritten code
    // calls into the helpers below on every `x.postMessage` and `import()`,
    // and a sandbox may have removed the worker's globals by then — ChatGPT's
    // "Writing" card runner deletes all but the language's own (`URL` among
    // them), and every post after that threw "URL is not defined".
    const NURL = URL;
    const apiOrigin = new NURL(config.apiBaseURL).origin;
    const wrappedLocation = new WorkerWrappedLocation(href);
    const rewriteOne = (rawUrl: string): string => rewriteUrl(rawUrl, baseUrl, config);
    const unwrapOne = (proxiedUrl: string): string => unwrapProxiedUrl(proxiedUrl, config);

    patchWorkerScope(scope, config, baseUrl, rewriteOne, unwrapOne);
    // What a bare `location` holds when no binding of the page shadows it.
    const scopeLocation = scope.location;
    const isOwn = (loc: unknown): boolean =>
        loc === wrappedLocation || (loc !== undefined && loc === scopeLocation) || isLocationObject(loc);

    const scopeDOMException = (scope as unknown as { DOMException?: new (m: string, n: string) => unknown }).DOMException;
    const api: WorkerRewriterApi = {
        // The scope's location is the view; a local binding named
        // `location` is the page's own value (api.ts).
        wrap_get_location: (loc) => (isOwn(loc) ? wrappedLocation : loc) as WorkerWrappedLocation,
        wrap_set_location: (loc, setter) => ({
            set value(v: string) { setter(isOwn(loc) ? rewriteOne(v) : v); },
            get value(): string { return baseUrl.href; },
        }),
        // The worker scope's own location is the view; any other object's
        // `location` is its own property, read and written in place.
        wrap_location: (arg) => ({
            get location(): unknown {
                return arg.obj === scope ? wrappedLocation : (arg.obj as { location: unknown }).location;
            },
            set location(v: unknown) {
                if (arg.obj !== scope) (arg.obj as { location: unknown }).location = v;
            },
        }),
        wrap_get_top_window: wrapGetTopWindow as WorkerRewriterApi["wrap_get_top_window"],
        wrap_top_window: wrapTopWindow,
        wrap_parent_window: wrapParentWindow,
        wrap_document_write: (arg) => wrapDocumentWrite(arg, rewriteOne),
        wrap_postMessage: (arg) => wrapPostMessage(arg, apiOrigin, () => null, (h: string) => h),
        // R14: a pattern destructured from the worker's global reads its
        // location view (no top / parent in a worker).
        wrap_pattern: (source) => (source === scope
            ? new Proxy(scope as object, { get: (t, k) => (k === "location" ? wrappedLocation : nR.get(t, k, t)) })
            : source),
        wrap_member_expression: (obj, prop) => {
            switch (prop) {
                case "location":
                    return obj === scope ? { location: wrappedLocation } : obj;
                case "top":
                    return wrapTopWindow({ obj });
                case "parent":
                    return wrapParentWindow({ obj });
                case "write":
                case "writeln":
                    return wrapDocumentWrite({ obj }, rewriteOne);
                case "postMessage":
                    return wrapPostMessage({ obj }, apiOrigin, () => null, (h: string) => h);
                case "eval":
                    return wrapEvalMemexp(obj);
            }
            return obj;
        },
        wrap_eval: wrapEval,
        wrap_eval_arg: wrapEvalArg,
        wrap_eval_memexp: wrapEvalMemexp,
        wrap_import_result: (p) => unwrapRejection(p, apiOrigin, unwrapOne, scopeDOMException),
        wrap_import_arg: (specifier, scriptUrl) => {
            if (typeof specifier !== "string" || !isUrlLikeSpecifier(specifier)) return specifier;
            let base = baseUrl;
            if (typeof scriptUrl === "string") {
                try { base = new NURL(scriptUrl); } catch { /* keep the worker's */ }
            }
            // A module's URL: marked as a script's (spec/Containment.agda Dest).
            return rewriteUrl(specifier, base, config, undefined, "js");
        },
        wrap_meta_resolve: metaResolver(config),
        wrap_worker_url: (url) => {
            if (typeof url === "symbol") return url; // the constructor's own TypeError
            const urlStr = typeof url === "string" ? url : (url != null ? String(url) : null);
            // The page's TrustedScriptURL stays trusted (see api.ts).
            return urlStr ? (isTrustedValue(url) ? trusted(scope, "ScriptURL", rewriteOne(urlStr)) : rewriteOne(urlStr)) : url;
        },
    };
    return honourOptionalChains(api);
}

/**
 * Patches this worker's own scope with the same native-surface patches the
 * page gets (fetch, XHR, WebSocket, EventSource, nested workers, error
 * stacks, Function), plus importScripts, and WorkerLocation reading back
 * the worker's original URL.
 */
function patchWorkerScope(
    scope: PatchableWorkerScope,
    config: ClientConfig,
    baseUrl: URL,
    rewriteOne: (url: string) => string,
    unwrapOne: (url: string) => string,
): void {
    const realm = scope as unknown as Window;
    installToStringMask(scope as unknown as typeof globalThis);
    try { patchReflection(scope as object); } catch { /* stays native */ }
    // A worker's own script has its preamble as its first line.
    // (A data: worker's preamble is its own URL's: it is left.)
    let own: { file: string; shown: string } | undefined;
    try {
        const h = String((scope as unknown as { location?: { href?: string } }).location?.href ?? "");
        if (/^(https?|blob):/i.test(h)) own = { file: h, shown: baseUrl.href };
    } catch { own = undefined; }
    patchErrorStacks(realm, config.apiBaseURL + config.source, unwrapOne, own);
    // A worker made of a blob: or data: URL sends no Referer: its requests
    // name its origin to the proxy (patches/cors.ts).
    let unreferred = false;
    try { unreferred = /^(blob|data):/i.test(String((scope as unknown as { location?: { href?: string } }).location?.href)); } catch { /* no location */ }
    let opaque = false;
    try { opaque = String((scope as unknown as { origin?: unknown }).origin) === "null"; } catch { /* not opaque */ }
    // self.origin is the worker's own origin, as natively: its original
    // URL's (a blob:'s inner one, "null" for a data: worker), not the
    // proxy's (round H). Read after `opaque` above, which asks the native.
    // Its resource timing names the page's URLs, the runtime's own entries
    // hidden, as in a window (round H).
    {
        let own: string | null = null;
        try { own = baseUrl.origin; } catch { own = null; }
        for (let h: object | null = scope as object; h && own !== null; h = nO.getPrototypeOf(h) as object | null) {
            const d = nO.getOwnPropertyDescriptor(h, "origin");
            if (!d) continue;
            if (d.get) { const shown = own; wrapAccessor<string>(h, "origin", { get: () => shown }); }
            break;
        }
    }
    try {
        patchPerformanceEntryNames(realm, unwrapOne, rewriteOne, new URL(config.apiBaseURL).origin,
            config.identity ? config.apiBaseURL + config.source : undefined);
    } catch { /* stays native */ }
    const cors = config.identity ? undefined
        : { origin: () => baseUrl.origin, href: () => baseUrl.href, always: unreferred, proxy: new URL(config.apiBaseURL).origin, opaque };
    patchFetch(realm, rewriteOne, unwrapOne, () => baseUrl, cors);
    patchXmlHttpRequest(realm, rewriteOne, unwrapOne, () => baseUrl, cors);
    try { patchResponseHeaders(realm, opaque); } catch { /* stays native */ }
    patchWebSocket(realm, rewriteOne, unwrapOne, () => baseUrl.origin);
    // IndexedDB, caches and broadcast channels are this origin's alone
    // (patches/storage.ts). A worker does not know its top document: its
    // names are its origin's, unpartitioned.
    try { patchStorageNames(scope as object, () => "crn\u001f" + baseUrl.origin + "\u001f"); } catch { /* stays native */ }
    try { patchOldFileSystem(scope as object, () => baseUrl.origin, () => baseUrl.origin); } catch { /* stays native */ }
    try { patchCacheUrls(scope as object, rewriteOne); } catch { /* stays native */ }
    patchEventSource(realm, rewriteOne, unwrapOne);
    // A worker made inside this one (nested dedicated workers): its URL is
    // proxified, and one of a blob: or data: script this worker built gets
    // the runtime and the rewritten source, as in a window (douyin.com's
    // decoder workers ran without it and fetched their origins).
    patchWorker(realm, rewriteOne, patchBlobWorkerSource(realm, config, () => baseUrl), config, () => baseUrl);
    patchFunctionConstructor(realm);
    patchTimers(scope as object);
    patchNotification(realm, rewriteOne, unwrapOne);
    patchWebTransport(scope as object, rewriteOne);
    // importScripts is classic-worker-only and synchronous.
    if (typeof scope.importScripts === "function") {
        const proxy = new URL(config.apiBaseURL).origin;
        const DE = (scope as unknown as { DOMException?: new (m: string, n: string) => unknown }).DOMException;
        wrapMethod<(...a: unknown[]) => void>(scope, "importScripts", (native, self, args) => {
            const urls = args.map((u) => {
                // A script's URL: marked so (spec/Containment.agda Dest).
                const r = rewriteUrl(String(u), baseUrl, config, undefined, "js");
                return isTrustedValue(u) ? trusted(scope, "ScriptURL", r) : r;
            });
            try {
                return nR.apply(native, self, urls) as void;
            } catch (e) {
                // Its NetworkError names the script's URL as the page gave it, as natively.
                throw unwrapErrorMessage(e, proxy, unwrapOne, DE);
            }
        });
    }
    // self.location is a WorkerLocation; its accessors report the worker's
    // original URL (natively the worker script's own URL).
    const WL = (scope as unknown as { WorkerLocation?: { prototype: object } }).WorkerLocation;
    if (WL?.prototype) {
        for (const part of ["href", "origin", "protocol", "host", "hostname", "port", "pathname", "search", "hash"] as const) {
            wrapAccessor<string>(WL.prototype, part, { get: () => baseUrl[part] });
        }
        wrapMethod(WL.prototype, "toString", () => baseUrl.href);
    }
}
