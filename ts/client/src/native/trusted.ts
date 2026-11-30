import { SafeWeakMap, nO, nOP, ncall } from "./intrinsics";
// Trusted Types, enforced as the page asked (the proxy keeps its
// `require-trusted-types-for` / `trusted-types` directives: a page checks
// that they hold — Cloudflare's challenge does).
//
// Under enforcement a string cannot be assigned to an HTML or script sink
// (innerHTML, script text, eval, a worker's URL …); only a value made by a
// policy can. The page hands the runtime such a value, the runtime
// rewrites the text in it — and must hand the sink a trusted value again.
// It makes one with a policy of its own, whose name the proxy added to the
// page's `trusted-types` directive (Go: urlrewrite.TrustedTypesPolicy;
// config.tt). One policy per realm, made before page code runs.
//
// The page's own strings stay strings: where it assigns a plain string,
// the sink sees a plain string, and refuses it (or asks the page's
// default policy) exactly as natively.

type Kind = "HTML" | "Script" | "ScriptURL";

interface Policy {
    createHTML(s: string): unknown;
    createScript(s: string): unknown;
    createScriptURL(s: string): unknown;
}

const policies = new SafeWeakMap<object, Policy | null>();
/** A realm → whether its document requires Trusted Types (read live: an adopted document's config replaces the one before). */
const required = new SafeWeakMap<object, () => boolean>();
let policyName: string | undefined;
/** A realm's Function.prototype → the realm (its global object). */
const realms = new SafeWeakMap<object, object>();

/** The realm (global object) a built-in function belongs to, or this module's. */
export function realmOfFunction(fn: unknown): object {
    try {
        const fp = typeof fn === "function" ? nO.getPrototypeOf(fn) as object | null : null;
        return (fp && realms.get(fp)) || globalThis;
    } catch {
        return globalThis;
    }
}

/** The runtime's policy name (the proxy's, the same for every page it serves), once known. */
export const trustedPolicyName = (): string | undefined => policyName;
const same = (s: string): string => s;

/** Makes the runtime's policy in `realm` (a window or worker scope). Idempotent. */
export function initTrusted(realm: object, name: string | undefined, made?: unknown, requires?: () => boolean): void {
    if (name) policyName = name;
    if (requires) required.set(realm, requires);
    if (policies.has(realm)) return;
    try {
        const fp = nO.getPrototypeOf((realm as { Object: object }).Object) as object | null;
        if (fp) realms.set(fp, realm);
    } catch { /* no Object: not a script realm */ }
    let policy: Policy | null = null;
    if (made && typeof made === "object") {
        policy = made as Policy; // a worker's preamble made it, to load the runtime with
    } else if (name) {
        try {
            const factory = (realm as { trustedTypes?: { createPolicy(n: string, rules: object): Policy } }).trustedTypes;
            if (factory) policy = factory.createPolicy(name, { createHTML: same, createScript: same, createScriptURL: same });
        } catch {
            policy = null; // not admitted, or made already: strings, as before
        }
    }
    policies.set(realm, policy);
}

/** `text` as a trusted value of `kind` in `realm`; the string itself where the realm has no policy. */
export function trusted(realm: object, kind: Kind, text: string): unknown {
    const p = policies.get(realm);
    if (!p) return text;
    try {
        return kind === "HTML" ? p.createHTML(text) : kind === "Script" ? p.createScript(text) : p.createScriptURL(text);
    } catch {
        return text;
    }
}

/**
 * What to hand a sink in place of the page's `given`, whose text the
 * runtime turned into `text`: a trusted value where the page gave one, the
 * string where it gave a string (the sink then judges it as natively).
 */
export function trustedLike(realm: object, kind: Kind, given: unknown, text: string): unknown {
    // Only a Trusted value stays one: a plain object's text is a string, as
    // the native's ToString makes it (under enforcement the default policy
    // then judges it, as natively).
    return isTrustedValue(given) ? trusted(realm, kind, text) : text;
}

/** True when `v` is a Trusted Types value (TrustedHTML, TrustedScript, TrustedScriptURL). */
export function isTrustedValue(v: unknown): boolean {
    if (typeof v !== "object" || v === null) return false;
    const tag = ncall(nOP.toString, v);
    return tag === "[object TrustedHTML]" || tag === "[object TrustedScript]" || tag === "[object TrustedScriptURL]";
}

/** Whether the realm's document requires Trusted Types (config ttr). */
export function ttRequired(realm: object): boolean {
    const req = required.get(realm);
    return req !== undefined && req();
}

const TYPE_NAME: Record<Kind, string> = { HTML: "TrustedHTML", Script: "TrustedScript", ScriptURL: "TrustedScriptURL" };

/**
 * A string the page hands a script sink, judged by the page's default
 * policy as the browser judges it — with the page's own value, before the
 * runtime rewrites it (spec Csp.requiresTrustedTypes; config ttr). Natively,
 * under require-trusted-types-for, the browser calls the default policy
 * with (value, type name, sink name) — measured: ("w.js",
 * "TrustedScriptURL", "Worker constructor"). Handed our rewritten text, the
 * page's policy judged a URL it never wrote (Outlook's refused its worker).
 *
 * Returns the policy's text, which the caller rewrites and hands the sink as
 * a trusted value of the runtime's; null where nothing is judged here — no
 * requirement, a value already trusted, no default policy, or the policy
 * refused (returned null: the native then judges, and refuses, as before).
 * What the policy throws, the page gets, as natively.
 */
export function byDefaultPolicy(realm: object, kind: Kind, given: string, sink: string): string | null {
    const req = required.get(realm);
    if (!req || !req()) return null;
    let policy: Policy | null | undefined;
    try {
        policy = (realm as { trustedTypes?: { defaultPolicy?: Policy | null } }).trustedTypes?.defaultPolicy;
    } catch {
        return null;
    }
    if (!policy) return null;
    const create = kind === "HTML" ? policy.createHTML : kind === "Script" ? policy.createScript : policy.createScriptURL;
    // The public create* passes its extra arguments to the policy's function.
    const made = ncall(create as (...a: unknown[]) => unknown, policy, given, TYPE_NAME[kind], sink);
    const text = String(made);
    // A policy returning null makes an empty value through the public API:
    // the browser's own call would refuse. Left to the native, which asks again.
    return text === "" && given !== "" ? null : text;
}
