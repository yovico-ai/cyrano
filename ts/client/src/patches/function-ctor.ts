// Function(...) / new Function(...), as page code sees them natively: the
// body is JS-rewritten before the native compiles it.
//
// The wrapper is a function of its own, named Function, with the native's
// prototype object, length and [[Prototype]]; it
// replaces the global and Function.prototype.constructor, so
// (function(){}).constructor reaches it too and still === Function. A
// function made this way prints the page's own source: its toString is
// masked by a native twin compiled — never run — from the original
// arguments ("function anonymous(…) {…}").
//
// Its frames name the page's calling frame as eval origin, as natively,
// not this wrapper (the body carries a //# sourceURL tag the stack
// formatter puts back: native/error-stack.ts; Kasada reads it).
//
// Known gap: the AsyncFunction, GeneratorFunction and AsyncGeneratorFunction
// constructors, reachable as (async () => {}).constructor etc., are not
// wrapped yet.

import { SafeWeakSet, nO, nR } from "../native/intrinsics";
import { rewriteJsSource } from "../js/rewriter";
import { madeCodeOptions } from "../js/made-code";
import { maskAs, replaceValue } from "../native/surface";
import { tagFunctionBody } from "../native/error-stack";
import { isTrustedValue, trusted, ttRequired } from "../native/trusted";
import { sharedData } from "../native/shared";

export function patchFunctionConstructor(targetWindow: Window): void {
    const g = targetWindow as unknown as { Function?: FunctionConstructor };
    const NativeFunction = g.Function;
    if (!NativeFunction || maskedRealms.has(NativeFunction)) return;
    maskedRealms.add(NativeFunction);
    const make = (args0: unknown[], newTarget?: unknown): unknown => {
        const given = args0.length ? args0[args0.length - 1] : undefined;
        // A TrustedScript body (Trusted Types) is rewritten like a string, and stays trusted.
        const wasTrusted = isTrustedValue(given);
        // Every argument converted once, in order, as the native does
        // (ToString: an object's toString, a Symbol's TypeError): an object
        // body was left unrewritten (round J), and converting again in the
        // native would call the page's toString twice.
        const args: unknown[] = [];
        for (let i = 0; i < args0.length; i++) {
            const a = args0[i];
            args.push(typeof a === "string" || (i === args0.length - 1 && wasTrusted) ? a : `${a as string}`);
        }
        const body = wasTrusted ? String(given) : args.length ? args[args.length - 1] : undefined;
        if (typeof body !== "string") return nR.construct(NativeFunction, args, (newTarget ?? NativeFunction) as FunctionConstructor);
        const twin = nR.construct(NativeFunction, args) as object; // the page's own source; throws as natively
        const rewritten = args.slice();
        // Tagged: its frames show the page's calling frame as eval origin (native/error-stack.ts).
        const code = tagFunctionBody(targetWindow, rewriteJsSource(body, madeCodeOptions(targetWindow, body, { functionBody: true })));
        // Under the page's Trusted Types the twin above was the browser's
        // judgement — its default policy was handed the page's own source,
        // as natively: the rewritten body goes in trusted, so the policy is
        // not asked again about text the page never wrote.
        // (Every argument: Chromium skips the policy only when all are trusted.)
        rewritten[rewritten.length - 1] = code;
        if (wasTrusted || ttRequired(targetWindow)) {
            for (let i = 0; i < rewritten.length; i++) rewritten[i] = trusted(targetWindow, "Script", rewritten[i] as string);
        }
        const fn = nR.construct(NativeFunction, rewritten, (newTarget ?? NativeFunction) as FunctionConstructor) as object;
        return maskAs(fn, twin);
    };
    // A real function, named Function: where a script's object inherits
    // `constructor` from Function.prototype, V8 names it by that function
    // ("at Function.toString (<anonymous>)" in a stack) — and falls back to
    // "Object" when it finds a Proxy there.
    // (Named through the property it is defined as: a bundler renames a
    // function declared `Function`.)
    const wrapper = ({
        Function: function (this: unknown, ...args: unknown[]): unknown {
            const nt = new.target as unknown;
            return make(args, nt === undefined || nt === wrapper ? undefined : nt);
        },
    }).Function as unknown as FunctionConstructor;
    nO.defineProperty(wrapper, "length", { value: NativeFunction.length, writable: false, enumerable: false, configurable: true });
    nO.defineProperty(wrapper, "prototype", { value: NativeFunction.prototype, writable: false, enumerable: false, configurable: false });
    nO.setPrototypeOf(wrapper, nO.getPrototypeOf(NativeFunction) as object);
    maskAs(wrapper, NativeFunction);
    replaceValue(NativeFunction.prototype, "constructor", wrapper);
    replaceValue(targetWindow, "Function", wrapper);
}

const maskedRealms = sharedData("function.realms", () => new SafeWeakSet<object>());
