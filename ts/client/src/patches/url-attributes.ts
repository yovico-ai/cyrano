// The URL-bearing IDL attributes of HTML elements (img.src, a.href,
// form.action, …) and the URL parts anchors and areas reflect (a.host,
// a.pathname, …), as page code sees them natively.
//
// Setting proxifies the value before it lands on the element (srcset: each
// candidate's URL, the rest byte for byte — spec/Srcset.agda). Getting
// returns the original URL: the element holds the proxified one, which is
// unwrapped (srcset: each candidate's). Every accessor keeps its native
// descriptor (native/surface.ts).
//
// Known gap: natively these getters return the URL resolved against the
// page; unwrapping gives exactly that for URLs the element resolved itself.
// getAttribute and srcset return the text as the page *wrote* it (relative
// URLs relative) — that needs the original text kept, a separate step.

import { cssText } from "./dynamic-html";
import { rewriteFor, type RewriteOne } from "./referrer-policy";
import { rewriteCssText } from "../css/rewriter";
import { nO, nOP, nR, ncall, aIncludes, sStarts } from "../native/intrinsics";
import { byDefaultPolicy, isTrustedValue, trusted } from "../native/trusted";
import { rewriteSrcsetAttribute } from "./srcset";
import { URL_BEARING_ELEMENTS, isSrcsetAttr, kindOf, rewriteByKind, rewriteUrlList } from "./url-attribute-map";
import { elementBlobValue } from "./blob-document";
import { bootstrapOf } from "./dynamic-html";
import { wrapConstructor, wrapAccessor, wrapMethod } from "../native/surface";
import { heldAttr, originalAttr, recordAttr, noteAttr } from "../native/originals";

type ProtoLike = { prototype: object };

export function patchUrlAttributes(
    targetWindow: Window,
    rewriteOne: RewriteOne,
    unwrapOne: (url: string) => string = (u) => u,
): void {
    const globals = targetWindow as unknown as Record<string, ProtoLike | undefined>;
    // Saved at load: the page may replace them.
    const NURL = (targetWindow as unknown as { URL: typeof URL }).URL;
    const nodeProto = globals["Node"]?.prototype;
    const baseGet = nodeProto ? nO.getOwnPropertyDescriptor(nodeProto, "baseURI")?.get : undefined;
    for (const { ctorName, attrs, idlNames, getters } of URL_BEARING_ELEMENTS) {
        const proto = globals[ctorName]?.prototype;
        if (!proto) continue;
        for (const attribute of attrs) {
            const srcset = isSrcsetAttr(attribute);
            const getter = srcset ? "text" : getters?.[attribute] ?? "url";
            const idl = idlNames?.[attribute] ?? attribute;
            if (getter === "reflected") {
                // Kept as written; the native getter resolves it against the
                // proxy's URL. The page's resolution: its text against the
                // page's base (an invalid one: the text, natively too).
                wrapAccessor<unknown>(proto, idl, { get: (get, self) => {
                    const v = ncall(get, self);
                    const text = heldAttr(self as Element, attribute);
                    if (typeof v !== "string" || text === null || !baseGet) return v;
                    try {
                        return new NURL(text, unwrapOne(ncall(baseGet, self) as string)).href;
                    } catch {
                        return v;
                    }
                } });
                continue;
            }
            wrapAccessor<unknown>(proto, idl, {
                get: (get, self) => {
                    const v = ncall(get, self);
                    if (typeof v !== "string") return v;
                    // srcset, ping, background reflect the attribute's text:
                    // the page's own. The others are resolved URLs: the original's.
                    if (getter === "text") {
                        const o = originalAttr(self, attribute);
                        if (o) return o.value;
                        return srcset ? rewriteSrcsetAttribute(v, unwrapOne)
                            : kindOf(self as Element, attribute) === "urllist" ? rewriteUrlList(v, unwrapOne) : unwrapOne(v);
                    }
                    // In a document with no browsing context (a <template>'s
                    // content, a DOMParser document) the page's URL resolves
                    // against that document's base, as the browser resolves it
                    // there — or reads as written when it does not resolve.
                    {
                        const doc = (self as Node).ownerDocument;
                        if (doc && doc.defaultView === null) {
                            const o = originalAttr(self, attribute);
                            if (o && o.value !== null) {
                                try { return new NURL(o.value, doc.baseURI).href; } catch { return o.value; }
                            }
                            // Not rewritten (an XHR's response document): its
                            // text against its base, the base unwrapped — the
                            // browser resolved it against the proxied URL, a
                            // root-relative one onto the proxy's own origin.
                            const raw = heldAttr(self as Element, attribute);
                            if (raw !== null && !o) {
                                try { return new NURL(raw, unwrapOne(doc.baseURI)).href; } catch { return raw; }
                            }
                        }
                    }
                    // An element given rewritten blob: content reads back the page's URL.
                    if (sStarts(v, "blob:")) { const o = originalAttr(self, attribute); if (o?.value != null && sStarts(o.value.trim().toLowerCase(), "blob:")) return o.value.trim(); }
                    // So does a script given a data: URL of its rewritten text
                    // (spec/DataUrl.agda), as the browser serializes the page's.
                    if (sStarts(v, "data:") || sStarts(v, "javascript:")) {
                        // (and a javascript: URL its code rewritten: spec/JsUrl.agda)
                        const o = originalAttr(self, attribute);
                        if (o?.value != null) { try { return new NURL(o.value).href; } catch { /* below */ } }
                    }
                    return unwrapOne(v);
                },
                set: (set, self, value) => {
                    // null/undefined keep their native meaning; Trusted Types
                    // objects stringify to their URL.
                    if (value == null) return ncall(set, self, value);
                    // (a Symbol: the native's own TypeError — String() would take it)
                    if (typeof value === "symbol") return ncall(set, self, value);
                    // A script's src under the page's Trusted Types: the page's
                    // default policy judges the page's string (native/trusted.ts).
                    const judged = ctorName === "HTMLScriptElement" && attribute === "src" && !isTrustedValue(value)
                        ? byDefaultPolicy(targetWindow, "ScriptURL", String(value), "HTMLScriptElement src") : null;
                    const s = judged ?? String(value);
                    const rw = rewriteFor(self as Element, rewriteOne, attribute);
                    const now = elementBlobValue(self as Element, attribute, s, rw, "", bootstrapOf(self))
                        ?? rewriteByKind(kindOf(self as Element, attribute), s, rw, rewriteSrcsetAttribute);
                    noteAttr(self as Element, attribute, now, s); // (an attributeChangedCallback runs in the set)
                    // A TrustedScriptURL (script.src under Trusted Types) stays trusted.
                    ncall(set, self, isTrustedValue(value) || judged !== null ? trusted(targetWindow, "ScriptURL", now) : now);
                    recordAttr(self as Element, attribute, now, s);
                },
            });
        }
    }
    // currentSrc (an image's chosen candidate, a media element's chosen
    // source) is no attribute: the browser resolves it from the proxified
    // ones, so it reads as the page's URL unwrapped (halespropertymanagement.com;
    // every page read the proxy's).
    for (const ctorName of ["HTMLImageElement", "HTMLMediaElement"]) {
        const proto = globals[ctorName]?.prototype;
        if (!proto) continue;
        wrapAccessor<unknown>(proto, "currentSrc", { get: (get, self) => {
            const v = ncall(get, self);
            return typeof v === "string" && v !== "" ? unwrapOne(v) : v;
        } });
    }
}

/**
 * new Audio(url): the element is made with its src set by the browser
 * itself, past the src setter. The URL is proxified, and the page reads
 * back the one it gave (originals).
 */
export function patchAudioConstructor(targetWindow: Window, rewriteOne: (url: string) => string): void {
    wrapConstructor<typeof Audio>(targetWindow, "Audio", (Native, args, newTarget) => {
        if (!args.length || args[0] === undefined) return nR.construct(Native, args, newTarget as typeof Audio);
        const given = String(args[0]);
        const now = rewriteOne(given);
        const el = nR.construct(Native, [now, ...args.slice(1)], newTarget as typeof Audio) as HTMLAudioElement;
        if (now !== given) recordAttr(el, "src", now, given);
        return el;
    });
}

/**
 * new FontFace(family, source): a string source is a CSS src value —
 * url(…) format(…), local(…) — whose URLs the browser fetches itself
 * (IMDb's fonts escaped the proxy). Its url()s are proxified; a buffer
 * source is left alone. A FontFace does not show its source to script.
 */
const isBuffer = (v: unknown): boolean => {
    if (typeof v !== "object" || v === null) return false;
    const tag = ncall(nOP.toString, v) as string;
    return tag === "[object ArrayBuffer]" || tag === "[object SharedArrayBuffer]" || tag === "[object DataView]" || /Array\]$/.test(tag);
};

export function patchFontFaceConstructor(targetWindow: Window, rewriteOne: (url: string) => string): void {
    wrapConstructor<typeof FontFace>(targetWindow, "FontFace", (Native, args, newTarget) => {
        const next = args.slice();
        // A CSS src value — a string, or anything but a buffer as its text.
        const src = next.length > 1 && !isBuffer(next[1]) ? cssText(next[1]) : next[1];
        if (typeof src === "string") next[1] = rewriteCssText(src, rewriteOne);
        return nR.construct(Native, next, newTarget as typeof FontFace);
    });
}

// The URL parts anchors and areas reflect from their href.
const PARTS_RW = ["protocol", "host", "hostname", "port", "pathname", "search", "hash", "username", "password"] as const;
const PARTS_RO = ["origin"] as const;

/**
 * a.host, a.pathname, … read and write the parts of the original URL.
 * Must run before patchUrlAttributes, so that it reaches the native href.
 */
export function patchAnchorUrlReflection(
    targetWindow: Window,
    unwrapOne: (url: string) => string,
    rewriteOne: (url: string) => string,
): void {
    const globals = targetWindow as unknown as Record<string, ProtoLike | undefined>;
    for (const ctorName of ["HTMLAnchorElement", "HTMLAreaElement"]) {
        const proto = globals[ctorName]?.prototype;
        if (!proto) continue;
        const hrefDesc = findDescriptor(proto, "href");
        if (!hrefDesc?.get || !hrefDesc.set) continue;
        const hrefGet = hrefDesc.get;
        const hrefSet = hrefDesc.set;
        // The original URL behind this element's href, or null when its href
        // is not a proxified URL (then the native part is the right answer).
        const original = (self: unknown): URL | null => {
            const raw = ncall(hrefGet, self) as string;
            if (!raw) return null;
            const o = unwrapOne(raw);
            if (o === raw) return null;
            try { return new URL(o); } catch { return null; }
        };
        for (const part of [...PARTS_RW, ...PARTS_RO]) {
            const readOnly = aIncludes((PARTS_RO as readonly string[]), part);
            wrapAccessor<string>(proto, part, {
                get: (get, self) => {
                    const u = original(self);
                    return u ? (u[part] as string) : ncall(get, self);
                },
                ...(readOnly ? {} : {
                    set: (set: (this: unknown, v: string) => void, self: unknown, value: string) => {
                        const u = original(self);
                        if (!u) return ncall(set, self, value);
                        (u as unknown as Record<string, unknown>)[part] = value;
                        const now = rewriteOne(u.href);
                        ncall(hrefSet, self, now);
                        // The attribute reads as the browser re-serializes it: the page's URL.
                        recordAttr(self as Element, "href", now, u.href);
                    },
                }),
            });
        }
        // The stringifier is href's getter natively, a method of its own:
        // what the runtime's href reads (round H: String(a) read the
        // proxified URL). Looked up when called — href is wrapped after this.
        if (typeof nO.getOwnPropertyDescriptor(proto, "toString")?.value === "function") {
            wrapMethod<(...a: unknown[]) => unknown>(proto, "toString", (native, self, args) => {
                const get = findDescriptor(proto, "href")?.get;
                return get ? ncall(get, self) : nR.apply(native, self, args);
            });
        }
    }
}

function findDescriptor(o: object, key: string): PropertyDescriptor | undefined {
    for (let p: object | null = o; p; p = nO.getPrototypeOf(p) as object | null) {
        const d = nO.getOwnPropertyDescriptor(p, key);
        if (d) return d;
    }
    return undefined;
}
