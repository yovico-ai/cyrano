// FedCM (navigator.credentials.get({identity})) cannot go through the
// proxy: the browser itself fetches the identity provider's well-known
// file, config and account list — outside any page, straight to the
// provider, naming the proxy's origin as the relying party. It could not
// work (the provider does not know that origin) and it tells the provider
// where the user is.
//
// Such a request is answered the way Chrome answers when the user has
// turned third-party sign-in off in its settings: the promise rejects with
// a NetworkError, and the site falls back to its redirect or popup
// sign-in (Google Identity Services does). Everything else about
// navigator.credentials is the browser's.

import { stacked } from "../native/stacked";
import { nR } from "../native/intrinsics";
import { wrapMethod } from "../native/surface";

/** About Chrome's round trips to the provider before it rejects (well-known file, config, accounts). */
export const FEDCM_REJECT_MS = 400;
/**
 * get()'s refusal then waits a random part of a minute more, as Chrome's
 * does (Chromium's rejection delay: a random fraction of 60 s, so that the
 * timing tells a page nothing of the user's state; measured, signed out of
 * the provider: 2.1, 6.0, 6.3, 9.6, 13.3, 21.8, 21.9, 26.2, 38.1 s). At
 * 400 ms flat, womansday.com's One Tap moment callback ran within the
 * first seconds, and threw on GSI's skipped moment ("reading 'h'").
 */
export const FEDCM_REJECT_MAX_EXTRA_MS = 60_000;

export function patchFedCM(targetWindow: Window): void {
    const g = targetWindow as unknown as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    const setTimer = g["setTimeout"] as typeof setTimeout; // the native's, saved: no page hook sees it
    // A refusal as Chrome's: a NetworkError after the provider's round trips.
    const refuse = (message: string, extra = 0): Promise<never> => {
        const DE = g["DOMException"] as typeof DOMException;
        const P = g["Promise"] as PromiseConstructor;
        const err = stacked(new DE(message, "NetworkError"));
        return new P((_ok, reject) => { nR.apply(setTimer, targetWindow, [() => reject(err), FEDCM_REJECT_MS + extra]); });
    };
    // IdentityProvider.getUserInfo, called from the provider's own frame
    // (GSI's personalized button): Chrome fetches its config and accounts,
    // then — no account, or the setting off — rejects after ~400 ms with
    // "Error retrieving user info." (measured). Through the proxy the
    // frame's origin is the proxy's and the native rejected at once: GSI's
    // handler read what it had not installed yet ("reading 'P'"). Never the
    // native: it would fetch the provider's files outside the proxy.
    const IP = g["IdentityProvider"] as object | undefined;
    if (IP && "getUserInfo" in IP) {
        wrapMethod<(...a: unknown[]) => unknown>(IP, "getUserInfo", () => refuse("Error retrieving user info."));
    }
    const C = g["CredentialsContainer"]?.prototype as object | undefined;
    if (!C || !("get" in C)) return;
    wrapMethod<(...a: unknown[]) => unknown>(C, "get", (native, self, args) => {
        let identity: unknown;
        try { identity = (args[0] as { identity?: unknown } | undefined)?.identity; } catch { identity = undefined; }
        if (identity === undefined || identity === null) return nR.apply(native, self, args);
        // Chrome rejects after fetching the provider's well-known file,
        // config and accounts list (a few hundred ms), not at once: GSI's
        // button installs what its rejection handler reads after calling
        // get() (abide.com threw "reading 'P'" twice). A timer, no request:
        // the page sees no fetch of ours (none in its resource timing).
        return refuse("Error retrieving a token.", Math.random() * FEDCM_REJECT_MAX_EXTRA_MS);
    });
}
