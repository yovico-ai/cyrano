// A frame's realm put back as its document of another origin would find it
// (spec/Frames.agda realmKept). Directly, a document that replaces a
// frame's initial about:blank gets a new Window unless it is of the
// about:blank's own origin (its creator's); whatever page code did to the
// about:blank's realm — its natives replaced, prototypes extended, globals
// set — is gone. Through the proxy every document is the proxy's origin,
// so the browser keeps the Window: an anti-adblock bundle's `removeChild`,
// put on every frame it reached, ran inside Google's sodar frame on
// tigerdroppings.com and threw there (`frame-realm-reset-vs-chromium`).
//
// When the runtime is given to a frame's about:blank, the realm's own
// properties are noted — the global's, its prototype chain's, every global
// constructor's and its prototype's, the namespaces' — and the first time
// a document of another original origin takes the window over, they are
// put back, before that document's first script (its copy of the runtime
// calls `fresh` on its first line, before it takes its globals: bundle
// prologue, vite.config.ts). The runtime's own stand-ins and names stay.
// Gaps: listeners the page added to the window; a prototype swapped with
// setPrototypeOf; a property the page made non-configurable.

import { SafeMap, aIncludes, nO, nR, ncall, nOP, sStarts } from "./intrinsics";
import { isStandIn } from "./surface";

const NAMESPACES = ["JSON", "Math", "Reflect", "Intl", "Atomics", "console", "CSS", "WebAssembly", "Iterator"];

type Snap = Array<[object, SafeMap<PropertyKey, PropertyDescriptor>]>;

const ownKey = (k: PropertyKey): boolean =>
    typeof k === "string" && (sStarts(k, "$rewriter") || sStarts(k, "$__crn") || sStarts(k, "__crn") || sStarts(k, "_crn"));

const ours = (d: PropertyDescriptor): boolean =>
    isStandIn(d.value) || isStandIn(d.get) || isStandIn(d.set);

function note(o: object, seen: SafeMap<object, true>, snap: Snap): void {
    if (seen.has(o)) return;
    seen.set(o, true);
    const m = new SafeMap<PropertyKey, PropertyDescriptor>();
    for (const k of nR.ownKeys(o)) {
        const d = nO.getOwnPropertyDescriptor(o, k);
        if (d) m.set(k, d);
    }
    snap.push([o, m]);
}

/** The realm of `win` as it is now. */
export function takeBaseline(win: Window): Snap {
    const snap: Snap = [];
    const seen = new SafeMap<object, true>();
    for (let o: object | null = win; o; o = nO.getPrototypeOf(o) as object | null) note(o, seen, snap);
    for (const k of nR.ownKeys(win)) {
        const d = nO.getOwnPropertyDescriptor(win, k);
        if (!d || !("value" in d)) continue;
        const v = d.value as unknown;
        if (typeof v === "function") {
            note(v as object, seen, snap);
            const p = nO.getOwnPropertyDescriptor(v, "prototype");
            if (p && typeof p.value === "object" && p.value !== null) note(p.value as object, seen, snap);
        } else if (typeof v === "object" && v !== null && typeof k === "string" && aIncludes(NAMESPACES, k)) {
            note(v as object, seen, snap);
        }
    }
    return snap;
}

const same = (a: PropertyDescriptor, b: PropertyDescriptor): boolean =>
    a.value === b.value && a.get === b.get && a.set === b.set && a.writable === b.writable
    && a.enumerable === b.enumerable && a.configurable === b.configurable;

/** Puts the realm back as `snap` noted it. */
export function restoreBaseline(snap: Snap): void {
    for (const [o, was] of snap) {
        try {
            for (const k of nR.ownKeys(o)) {
                if (ownKey(k)) continue;
                const cur = nO.getOwnPropertyDescriptor(o, k);
                if (!cur) continue;
                const before = was.get(k);
                if (!before) {
                    if (cur.configurable && !ours(cur)) nR.deleteProperty(o, k);
                    continue;
                }
                if (same(cur, before) || ours(cur)) continue;
                if (cur.configurable) nR.defineProperty(o, k, before);
                else if (cur.writable && "value" in before) nR.set(o, k, before.value);
            }
            // what the page deleted
            for (const [k, d] of was) {
                if (!ownKey(k) && !ncall(nOP.hasOwnProperty, o, k)) nR.defineProperty(o, k, d);
            }
        } catch { /* as it is */ }
    }
}
