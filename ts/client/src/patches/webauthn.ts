// WebAuthn (passkeys) through the proxy (spec/WebAuthn.agda). Every proxied
// site is the proxy's origin to the browser: a call naming the site's RP ID
// had Chrome fetch https://<rp>/.well-known/webauthn itself — outside the
// proxy, naming the proxy's origin — and refuse with a SecurityError
// (m.facebook.com's conditional sign-in logged it through ErrorUtils); one
// naming none would make or use a passkey of the proxy's host, which every
// proxied site shares. Such a call is answered as Chrome answers a user
// with no passkey for the site, and the browser is never asked:
//   get, conditional mediation — pending until its signal aborts, then the
//     signal's reason (measured);
//   get / create otherwise — NotAllowedError, as when the user dismisses
//     Chrome's dialog (one message whatever the cause, by design);
//   the Signal API — resolves with nothing.
// A request with no publicKey member (a password, a federated credential)
// and the capability queries are the browser's.

import { stacked } from "../native/stacked";
import { nR } from "../native/intrinsics";
import { wrapMethod } from "../native/surface";

export type WebAuthnAnswer = "native" | "pending" | "notallowed" | "nothing";

const lower = (s: string): string => s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));

/** spec WebAuthn.answer: method "get" / "create" / a Signal API method; mediation as the page gave it ("" for none). */
export function webAuthnAnswer(method: string, publicKey: boolean, mediation: string): WebAuthnAnswer {
    const m = lower(method);
    if (m === "signalunknowncredential" || m === "signalallacceptedcredentials" || m === "signalcurrentuserdetails") return "nothing";
    if (!publicKey) return "native";
    if (m === "get") return lower(mediation) === "conditional" ? "pending" : "notallowed";
    if (m === "create") return "notallowed";
    return "native";
}

/** Chrome's message for a refused WebAuthn request (the same whatever the cause). */
export const NOT_ALLOWED = "The operation either timed out or was not allowed. See: https://www.w3.org/TR/webauthn-2/#sctn-privacy-considerations-client.";

export function patchWebAuthn(targetWindow: Window): void {
    const g = targetWindow as unknown as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    const P = (): PromiseConstructor => g["Promise"] as PromiseConstructor;
    const answer = (a: WebAuthnAnswer, options: unknown): Promise<unknown> => {
        if (a === "nothing") return P().resolve(undefined);
        if (a === "notallowed") {
            const DE = g["DOMException"] as typeof DOMException;
            return P().reject(stacked(new DE(NOT_ALLOWED, "NotAllowedError")));
        }
        // pending until the signal aborts, then its reason (an aborted one: at once)
        let signal: AbortSignal | undefined;
        try { signal = (options as { signal?: AbortSignal } | null | undefined)?.signal ?? undefined; } catch { signal = undefined; }
        return new (P())((_ok, reject) => {
            if (!signal) return;
            if (signal.aborted) { reject(signal.reason); return; }
            signal.addEventListener("abort", () => reject(signal!.reason), { once: true });
        });
    };
    const C = g["CredentialsContainer"]?.prototype as object | undefined;
    if (C) {
        for (const method of ["get", "create"] as const) {
            if (!(method in C)) continue;
            wrapMethod<(...a: unknown[]) => unknown>(C, method, (native, self, args) => {
                const o = args[0] as { publicKey?: unknown; mediation?: unknown } | null | undefined;
                let pk = false, med = "";
                try { pk = o !== null && typeof o === "object" && o.publicKey !== undefined; med = pk && o!.mediation !== undefined ? String(o!.mediation) : ""; } catch { pk = false; }
                const a = webAuthnAnswer(method, pk, med);
                return a === "native" ? nR.apply(native, self, args) : answer(a, o);
            });
        }
    }
    const PKC = g["PublicKeyCredential"] as object | undefined;
    if (PKC) {
        for (const method of ["signalUnknownCredential", "signalAllAcceptedCredentials", "signalCurrentUserDetails"]) {
            if (typeof (PKC as Record<string, unknown>)[method] !== "function") continue;
            wrapMethod<(...a: unknown[]) => unknown>(PKC, method, () => answer("nothing", undefined));
        }
    }
}
