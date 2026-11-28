// The runtime's global names, kept out of sight.
//
// Rewritten code reaches the runtime through global identifiers
// (`$rewriter`, `$__crn_key__`; the bundle's entry points
// `$rewriter_init`, `$rewriter_init_worker`), so they must be properties of
// the global object. A script that lists a window's properties — a common
// way to look for automation and tampering — must not find them: they are
// defined non-enumerable (for-in, Object.keys), and the reflection natives
// that list or describe own properties leave them out for global objects.
//
// What cannot be hidden: a script that already knows a name can still read
// it (`window.$rewriter`, `"$rewriter" in window`). This is the heuristic
// limit REQUIREMENTS.md describes.

import { SafeSet, SafeWeakMap, nIsArray, nO, nR } from "./intrinsics";
import { wrapMethod } from "./surface";

export const HIDDEN = ["$rewriter", "$rewriter_init", "$rewriter_init_worker", "$__crn_key__"];
const hidden = new SafeSet<PropertyKey>(HIDDEN);

// Keys the runtime defines on other objects of the page's (Window.prototype's
// accessors for frames reached by name: patches/cross-origin-windows.ts).
const hiddenOn = new SafeWeakMap<object, Set<PropertyKey>>();

/** Hides `key` of `obj` from the reflection natives, as the runtime's globals. */
export function hideOwn(obj: object, key: PropertyKey): void {
    const s = hiddenOn.get(obj);
    if (s) s.add(key); else hiddenOn.set(obj, new SafeSet<PropertyKey>([key]));
}

/** Shows `key` of `obj` again (the runtime took it away). */
export function showOwn(obj: object, key: PropertyKey): void {
    hiddenOn.get(obj)?.delete(key);
}

function isHidden(o: unknown, key: unknown): boolean {
    if (typeof o !== "object" || o === null) return false;
    const s = hiddenOn.get(o);
    if (s && s.has(key as PropertyKey)) return true;
    return hidden.has(key as PropertyKey) && isGlobal(o);
}

function hiddenKeys(o: unknown): Set<PropertyKey> | null {
    if (typeof o !== "object" || o === null) return null;
    const s = hiddenOn.get(o);
    if (isGlobal(o)) return s ? new SafeSet<PropertyKey>([...HIDDEN, ...s]) : hidden;
    return s && s.size ? s : null;
}

/** Defines a runtime global: writable, configurable, not enumerable. */
export function defineHidden(scope: object, name: string, value: unknown): void {
    try {
        nO.defineProperty(scope, name, { value, writable: true, configurable: true, enumerable: false });
    } catch {
        (scope as Record<string, unknown>)[name] = value;
    }
}

// The global objects the runtime is installed on, by identity: a sandbox's
// hardening deletes `self` from a worker's global prototypes, and then the
// test below no longer knows the global — its hidden names showed, and the
// hardening removed `$rewriter` itself.
const knownGlobals = new SafeWeakMap<object, true>();

/** Whether `o` is a global object (of any realm): one the runtime is installed on, or its `self` or `window` is itself. */
function isGlobal(o: unknown): boolean {
    if (typeof o !== "object" || o === null) return false;
    if (knownGlobals.has(o)) return true;
    try {
        const g = o as { window?: unknown; self?: unknown };
        return g.self === o || g.window === o;
    } catch {
        return false; // a really cross-origin window: the native answers
    }
}

export function patchReflection(realm: object): void {
    knownGlobals.set(realm, true);
    const g = realm as unknown as { Object: ObjectConstructor; Reflect: typeof Reflect };
    const O = g.Object;
    const R = g.Reflect;
    if (!O || !R) return;
    const withoutHidden = (native: (...a: unknown[]) => unknown, self: unknown, args: unknown[]): unknown => {
        const out = nR.apply(native, self, args) as unknown;
        const h = nIsArray(out) ? hiddenKeys(args[0]) : null;
        return h ? (out as PropertyKey[]).filter((k) => !h.has(k)) : out;
    };
    wrapMethod<(...a: unknown[]) => unknown>(O, "getOwnPropertyNames", withoutHidden);
    wrapMethod<(...a: unknown[]) => unknown>(R, "ownKeys", withoutHidden);
    const noDescriptor = (native: (...a: unknown[]) => unknown, self: unknown, args: unknown[]): unknown =>
        isHidden(args[0], args[1]) ? undefined : nR.apply(native, self, args);
    wrapMethod<(...a: unknown[]) => unknown>(O, "getOwnPropertyDescriptor", noDescriptor);
    wrapMethod<(...a: unknown[]) => unknown>(R, "getOwnPropertyDescriptor", noDescriptor);
    wrapMethod<(...a: unknown[]) => unknown>(O, "getOwnPropertyDescriptors", (native, self, args) => {
        const out = nR.apply(native, self, args) as Record<PropertyKey, unknown>;
        const h = out ? hiddenKeys(args[0]) : null;
        if (h) for (const k of h) delete out[k as string];
        return out;
    });
    // A page that freezes or seals its global object (SES-style hardening:
    // ChatGPT's "Writing" card runner deep-freezes its worker's global) made
    // `$__crn_key__` read-only, and every rewritten `obj[key]` after it read
    // a stale key — `o[k]` gave undefined, the card never rendered. Before
    // the native runs, the key becomes an accessor over a private variable:
    // freezing leaves an accessor working, and the name is hidden from every
    // reflection native, so the page cannot tell. (Only such a page pays for
    // a setter on each computed access; the rest keep the data property.)
    const keepKeyWritable = (native: (...a: unknown[]) => unknown, self: unknown, args: unknown[]): unknown => {
        const o = args[0];
        if (isGlobal(o)) {
            try {
                const d = nO.getOwnPropertyDescriptor(o as object, "$__crn_key__");
                if (d && "value" in d && d.configurable) {
                    let v = d.value as unknown;
                    nO.defineProperty(o as object, "$__crn_key__", {
                        get() { return v; },
                        set(x: unknown) { v = x; },
                        configurable: true,
                        enumerable: false,
                    });
                }
            } catch { /* the native decides */ }
        }
        return nR.apply(native, self, args);
    };
    wrapMethod<(...a: unknown[]) => unknown>(O, "freeze", keepKeyWritable);
    wrapMethod<(...a: unknown[]) => unknown>(O, "seal", keepKeyWritable);
    const notOwn = (native: (...a: unknown[]) => unknown, self: unknown, args: unknown[]): unknown =>
        isHidden(self, args[0]) ? false : nR.apply(native, self, args);
    wrapMethod<(...a: unknown[]) => unknown>(O.prototype, "hasOwnProperty", notOwn);
    if ("hasOwn" in O) {
        wrapMethod<(...a: unknown[]) => unknown>(O, "hasOwn", (native, self, args) =>
            isHidden(args[0], args[1]) ? false : nR.apply(native, self, args));
    }
}
