import { defineConfig, type Plugin } from "vite";
import { resolve } from "node:path";
import ts from "typescript";

// Bundled third-party code calls the built-ins it calls; a page can have
// replaced them (mountaineers.org's Plone bundle made startsWith a RegExp,
// and "[" threw). tldts (the public-suffix list, run on every cookie) is
// routed to the copies saved at load (src/native/intrinsics.ts). Acorn
// calls none of the methods polyfills replace.
const intrinsics = resolve(__dirname, "src/native/intrinsics.ts");
const internals = resolve(__dirname, "src/native/internals.ts");
function savedBuiltins(): Plugin {
    return {
        name: "cyrano-saved-builtins",
        transform(code, id) {
            if (!/node_modules[\\/]tldts/.test(id)) return null;
            // The public-suffix tables are built on first use, and once for
            // a page and its frames (src/native/internals.ts sharedData),
            // not at load in every document.
            if (/data[\\/]trie\.js$/.test(id)) {
                let n = 0;
                const out = code
                    .replace(/export const (rules|exceptions) = \(function \(\) \{/g, (_m, name: string) => { n++; return `const __crn_make_${name} = (function () {`; })
                    .replace(/\}\)\(\);/g, () => { n++; return "});"; });
                if (n !== 4) this.error(`tldts trie: expected two tables, edited ${n} places in ${id}`);
                return {
                    code: `import { sharedData as __crn_shared } from ${JSON.stringify(internals)};\n${out}\n`
                        + `export const rules = () => __crn_shared("psl.rules", __crn_make_rules);\n`
                        + `export const exceptions = () => __crn_shared("psl.exceptions", __crn_make_exceptions);\n`,
                    map: null,
                };
            }
            if (/suffix-trie\.js$/.test(id)) {
                let n = 0;
                code = code.replace(/lookupInTrie\(hostnameParts, (rules|exceptions),/g, (_m, name: string) => { n++; return `lookupInTrie(hostnameParts, ${name}(),`; });
                if (n !== 2) this.error(`tldts suffix-trie: expected two lookups, edited ${n} in ${id}`);
                return { code, map: null };
            }
            if (!/\.(startsWith|endsWith)\(/.test(code)) return null;
            const out = code
                .replace(/\b([A-Za-z_$][\w$]*)\.startsWith\(/g, "__crn_sStarts($1, ")
                .replace(/\b([A-Za-z_$][\w$]*)\.endsWith\(/g, "__crn_sEnds($1, ");
            if (/\.(startsWith|endsWith)\(/.test(out)) this.error(`unrewritten startsWith/endsWith in ${id}`);
            return { code: `import { sStarts as __crn_sStarts, sEnds as __crn_sEnds } from ${JSON.stringify(intrinsics)};\n${out}`, map: null };
        },
    };
}

// Stand-ins V8 prints as natives (src/native/padded.ts): a method whose
// body is `return body(this, args, "__crn_pad__")` gets a comment of 66000
// characters between its name and its parameters — V8 then shows
// "function NAME() { [native code] }" for it, in its messages too.
function padNatives(): Plugin {
    const gap = `/*${" ".repeat(66000)}*/`;
    return {
        name: "cyrano-pad-natives",
        // After every renderChunk (Vite's own esbuild pass strips comments).
        generateBundle(_options, bundle) {
            let n = 0;
            for (const chunk of Object.values(bundle)) {
                if (chunk.type !== "chunk") continue;
                chunk.code = chunk.code.replace(/(\b[A-Za-z_$][\w$]*)\(\.\.\.args\) \{(\s*)return body\(this, args, "__crn_pad__"\);/g,
                    (_m, name: string, ws: string) => { n++; return `${name} ${gap} (...args) {${ws}return body(this, args);`; });
            }
            if (n === 0) this.error("no padded native found (src/native/padded.ts)");
        },
    };
}

// Every global the bundle reads (URL, String, Promise, Request…), captured as
// it loads — before any page script — in the bundle's own scope. A classic
// script's top-level `var URL = "…"` replaces the global object's URL
// (ipat.jra.go.jp's login page): the runtime's `new URL(…)` then threw at
// every call, its unwrapping fell back to the proxied URL (baseURI, a link's
// href), and the links the page wrote went out unproxied. The names are the
// chunk's free identifiers, found by the TypeScript checker; `document`
// stays live (an adopted frame's realm gets a new one), and so do the
// values no script can replace.
const LIVE = new Set(["document", "arguments", "undefined", "NaN", "Infinity"]);
export function freeGlobals(code: string): string[] {
    const file = "/__crn_bundle.js";
    const host = ts.createCompilerHost({ allowJs: true, noEmit: true });
    const getSourceFile = host.getSourceFile.bind(host);
    host.getSourceFile = (name, lang, ...rest) => (name === file ? ts.createSourceFile(file, code, lang, true, ts.ScriptKind.JS) : getSourceFile(name, lang, ...rest));
    const prog = ts.createProgram([file], { allowJs: true, noEmit: true, target: ts.ScriptTarget.ES2022, lib: ["lib.es2023.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"] }, host);
    const checker = prog.getTypeChecker();
    const sf = prog.getSourceFile(file)!;
    const names = new Set<string>();
    const visit = (n: ts.Node): void => {
        if (ts.isIdentifier(n)) {
            const p = n.parent;
            const isMemberName = ((ts.isPropertyAccessExpression(p) || ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p) || ts.isPropertyDeclaration(p)
                || ts.isGetAccessorDeclaration(p) || ts.isSetAccessorDeclaration(p)) && p.name === n)
                || (ts.isBindingElement(p) && p.propertyName === n)
                || ts.isLabeledStatement(p) || ts.isBreakOrContinueStatement(p);
            if (!isMemberName && !LIVE.has(n.text)) {
                const decls = checker.getSymbolAtLocation(n)?.declarations ?? [];
                if (!decls.some((d) => d.getSourceFile() === sf)) names.add(n.text);
            }
        }
        ts.forEachChild(n, visit);
    };
    visit(sf);
    return [...names].sort();
}
function capturedGlobals(): Plugin {
    return {
        name: "cyrano-captured-globals",
        generateBundle(_options, bundle) {
            for (const chunk of Object.values(bundle)) {
                if (chunk.type !== "chunk") continue;
                const names = freeGlobals(chunk.code);
                if (!names.includes("URL")) this.error("captured globals: URL not found among the bundle's free names");
                const head = '(function() {\n  "use strict";';
                if (!chunk.code.startsWith(head)) this.error("captured globals: the bundle does not start with the IIFE's use-strict line");
                // On the directive's own line: no line of the source map moves.
                // First, a frame's realm put back for a document of another
                // origin than the about:blank it replaced (its creator's
                // runtime's `fresh`: native/realm-baseline.ts) — before
                // the globals are taken, which the page may have patched.
                const fresh = `try{var __crn_r=self.$rewriter,__crn_i=__crn_r&&__crn_r._;if(__crn_i&&__crn_i.fresh)__crn_i.fresh()}catch(e){}`;
                chunk.code = head + fresh + `const __crn_g=self,{${names.join(",")}}=__crn_g;` + chunk.code.slice(head.length);
            }
        },
    };
}

// Emits one IIFE-wrapped script per entry, written directly into the shared
// asset root at <repo>/go/assets/client/. That directory is served as the
// static root by the current Node.js server (via proxy/handler.js) and will
// remain the static root once the Go server takes over.
//
// IIFE format avoids any module-loader assumptions on the page side; the script
// runs immediately on tag load, attaches `window.$rewriter_init`, and that's it.
export default defineConfig({
    plugins: [savedBuiltins(), padNatives(), capturedGlobals()],
    build: {
        target: "es2020",
        outDir: resolve(__dirname, "../../go/assets/client"),
        emptyOutDir: false, // other assets in the output dir shouldn't be wiped on partial builds
        minify: false,      // keep readable until we have something to optimize
        sourcemap: true,
        rollupOptions: {
            input: {
                rewriter: resolve(__dirname, "src/rewriter.ts"),
            },
            output: {
                format: "iife",
                entryFileNames: "[name].js",
                // Inline any code-split chunks so the page only needs the one <script>.
                inlineDynamicImports: true,
            },
        },
    },
});
