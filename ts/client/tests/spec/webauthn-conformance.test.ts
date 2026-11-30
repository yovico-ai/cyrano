// @vitest-environment node
//
// Conformance of the runtime's WebAuthn answers (src/patches/webauthn.ts
// webAuthnAnswer) with spec/WebAuthn.agda; against Chromium:
// webauthn-vs-chromium.

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { webAuthnAnswer } from "../../src/patches/webauthn";
import { OracleClient, locateOracle, oracleRequired } from "./oracle-client";

const located = locateOracle();
if (located.skip !== "" && oracleRequired) throw new Error(located.skip);

describe.skipIf(located.skip !== "")("WebAuthn answers: spec conformance", () => {
    let oracle: OracleClient;
    beforeAll(() => { oracle = new OracleClient(located.path); });
    afterAll(() => oracle?.close());

    it("webAuthnAnswer is WebAuthn.answer", async () => {
        for (const m of ["get", "create", "GET", "store", "preventSilentAccess", "signalUnknownCredential", "signalAllAcceptedCredentials", "signalCurrentUserDetails", "signalcurrentuserdetails"]) {
            for (const pk of [false, true]) {
                for (const med of ["", "conditional", "Conditional", "optional", "required", "silent", "immediate"]) {
                    expect(webAuthnAnswer(m, pk, med), `${m} ${pk} ${med}`).toBe(await oracle.ask("webauthn", [m, pk ? "1" : "0", med === "" ? "-" : med]));
                }
            }
        }
    });
});
