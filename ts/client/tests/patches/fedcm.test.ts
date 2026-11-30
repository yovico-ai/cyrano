import { describe, expect, it, vi } from "vitest";

import { FEDCM_REJECT_MS, patchFedCM } from "../../src/patches/fedcm";

describe("FedCM refusal", () => {
    it("rejects with Chrome's NetworkError after the provider's round trips, not at once", async () => {
        const w = window as unknown as { CredentialsContainer?: { prototype: object } };
        if (!w.CredentialsContainer) {
            class CredentialsContainer { get(): Promise<unknown> { return Promise.resolve("native"); } }
            (w as Record<string, unknown>).CredentialsContainer = CredentialsContainer;
        }
        patchFedCM(window);
        const C = (w.CredentialsContainer as unknown as new () => { get(a: unknown): Promise<unknown> });
        const c = Object.create(C.prototype) as { get(a: unknown): Promise<unknown> };
        const t0 = Date.now();
        let ready = false;
        setTimeout(() => { ready = true; }, 20); // what GSI's button installs after calling get()
        // (Chrome's random extra delay drawn as its least here: up to a minute otherwise.)
        const draw = vi.spyOn(Math, "random").mockReturnValue(0);
        const e = await c.get({ identity: { providers: [{ configURL: "https://idp.example/c.json", clientId: "x" }] } }).then(() => null, (x: unknown) => x as DOMException);
        expect(draw).toHaveBeenCalled();
        draw.mockRestore();
        expect(ready).toBe(true);
        expect(Date.now() - t0).toBeGreaterThanOrEqual(FEDCM_REJECT_MS - 20);
        expect(e?.name).toBe("NetworkError");
        expect(e?.message).toBe("Error retrieving a token.");
    });

    // IdentityProvider.getUserInfo, from the provider's own frame (GSI's
    // personalized button): Chrome fetches the config first and rejects
    // after ~400 ms (measured: NetworkError "Error retrieving user info.").
    // Through the proxy the frame's origin is the proxy's, and the native
    // rejected at once (5 ms): GSI's handler read what it had not installed
    // yet ("reading 'P'", edjoin.org and five more of the top sites).
    it("getUserInfo rejects as Chrome's does, after the round trips", async () => {
        const g = window as unknown as Record<string, unknown>;
        let nativeCalled = false;
        g["IdentityProvider"] = { getUserInfo: () => { nativeCalled = true; return Promise.reject(new Error("native")); } };
        patchFedCM(window);
        const IP = g["IdentityProvider"] as { getUserInfo(o: unknown): Promise<unknown> };
        const t0 = Date.now();
        const e = await IP.getUserInfo({ configURL: "https://idp.example/gsi/fedcm.json", clientId: "x" }).then(() => null, (x: unknown) => x as DOMException);
        expect(nativeCalled).toBe(false);
        expect(Date.now() - t0).toBeGreaterThanOrEqual(FEDCM_REJECT_MS - 20);
        expect(e?.name).toBe("NetworkError");
        expect(e?.message).toBe("Error retrieving user info.");
    });
});
