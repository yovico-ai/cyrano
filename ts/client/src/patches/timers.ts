// setTimeout / setInterval given code as a string (or anything not
// callable: converted once, as the native converts it — ToString, a
// TrustedScript kept trusted): the code is rewritten as global code, as an
// indirect eval's is, before the native compiles it. It read the proxy's
// location, and what it navigated went to the navigation net only (round
// J). Windows and workers. Under the page's Trusted Types a plain string
// is judged by the page's default policy first, with the page's own text
// and Chromium's sink name ("Window setTimeout"; native/trusted.ts).

import { nO, nR } from "../native/intrinsics";
import { wrapMethod } from "../native/surface";
import { byDefaultPolicy, isTrustedValue, trusted } from "../native/trusted";
import { rewriteJsSource } from "../js/rewriter";
import { madeCodeOptions } from "../js/made-code";

export function patchTimers(scope: object): void {
    for (const name of ["setTimeout", "setInterval"]) {
        let holder: object | null = scope;
        while (holder && !nO.getOwnPropertyDescriptor(holder, name)) holder = nO.getPrototypeOf(holder) as object | null;
        if (!holder || typeof nO.getOwnPropertyDescriptor(holder, name)?.value !== "function") continue;
        wrapMethod<(...a: unknown[]) => unknown>(holder, name, (native, self, args) => {
            // (a Symbol: the native's own TypeError, its message the binding's)
            if (!args.length || typeof args[0] === "function" || typeof args[0] === "symbol") return nR.apply(native, self, args);
            const h = args[0];
            const given = isTrustedValue(h);
            const raw = given ? String(h) : `${h as string}`;
            const judged = given ? null : byDefaultPolicy(scope, "Script", raw, `Window ${name}`);
            const text = judged ?? raw;
            const code = rewriteJsSource(text, madeCodeOptions(scope, text));
            return nR.apply(native, self, [given || judged !== null ? trusted(scope, "Script", code) : code, ...args.slice(1)]);
        });
    }
}
