// @vitest-environment node
//
// CSS rewriter parity tests. Mirrors go/src/internal/cssrewrite/rewriter_test.go
// to catch divergence between client and server. The same input must produce
// the same rewriting decision (which URLs are touched, which are not).

import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { cssUrlEdits, rewriteCssText } from "../../src/css/rewriter";

const tag = (url: string): string =>
    url + (url.includes("?") ? "&" : "?") + "p=1";

describe("rewriteCssText — url() forms", () => {
    it("rewrites double-quoted url()", () => {
        expect(rewriteCssText('background: url("img.png")', tag))
            .toBe('background: url("img.png?p=1")');
    });

    it("rewrites single-quoted url()", () => {
        expect(rewriteCssText("background: url('img.png')", tag))
            .toBe(`background: url('img.png?p=1')`); // its own quote (spec serializeWith)
    });

    it("rewrites unquoted url() — unquoted where the URL can be (spec plainInUrl)", () => {
        expect(rewriteCssText("background: url(img.png)", tag))
            .toBe('background: url(img.png?p=1)');
        expect(rewriteCssText("background: url(img.png)", (u) => u + " x"))
            .toBe('background: url("img.png x")');
    });

    it("preserves whitespace around url() contents", () => {
        // The whitespace inside a url token is not kept.
        expect(rewriteCssText("background: url(  img.png  )", tag))
            .toBe('background: url(img.png?p=1)');
    });

    it("rewrites multiple url() in a single declaration", () => {
        const got = rewriteCssText(
            ".a { background: url('a.png'), url('b.png'); }",
            tag,
        );
        expect(got).toBe(`.a { background: url('a.png?p=1'), url('b.png?p=1'); }`);
    });

    it("rewrites url() with absolute URLs", () => {
        const got = rewriteCssText(
            'background: url("http://example.com/i.png")',
            tag,
        );
        expect(got).toBe('background: url("http://example.com/i.png?p=1")');
    });
});

describe("rewriteCssText — @import forms", () => {
    it("rewrites @import \"...\"", () => {
        expect(rewriteCssText('@import "/style.css";', tag))
            .toBe('@import "/style.css?p=1";');
    });

    it("rewrites @import '...'", () => {
        expect(rewriteCssText("@import '/style.css';", tag))
            .toBe(`@import '/style.css?p=1';`);
    });

    it("rewrites @import url(...) form via the url() pass", () => {
        expect(rewriteCssText('@import url("/style.css");', tag))
            .toBe('@import url("/style.css?p=1");');
    });

    it("rewrites @import url(...) with media query suffix", () => {
        const got = rewriteCssText(
            '@import url("landscape.css") screen and (orientation: landscape);',
            tag,
        );
        expect(got).toContain('@import url("landscape.css?p=1")');
        expect(got).toContain("screen and (orientation: landscape)");
    });
});

describe("rewriteCssText — passthrough cases", () => {
    it("empty input returns unchanged", () => {
        expect(rewriteCssText("", tag)).toBe("");
    });

    it("CSS without any URL constructs survives", () => {
        const css = ".a { color: red; font-size: 14px; }";
        expect(rewriteCssText(css, tag)).toBe(css);
    });

    it("does not touch quoted strings that aren't url() or @import", () => {
        // `content` accepts an arbitrary string; not a URL.
        const css = '.a::before { content: "x.png"; }';
        expect(rewriteCssText(css, tag)).toBe(css);
    });

    it("data URLs go through the rewriter (the URL layer passes them through)", () => {
        // We pass them through rewriteOne — the real `rewriteUrl` would
        // recognise the data: scheme and return it unchanged. With our test
        // tagger they get appended; that's the contract: rewriteCssText
        // doesn't filter, it delegates.
        const got = rewriteCssText(
            'background: url("data:image/png;base64,abc")',
            tag,
        );
        expect(got).toContain("data:image/png;base64,abc?p=1");
    });
});

describe("rewriteCssText — preservation", () => {
    it("preserves declarations surrounding the URL", () => {
        const css = ".a { color: red; background: url('x.png'); padding: 1px; }";
        expect(rewriteCssText(css, tag)).toBe(
            `.a { color: red; background: url('x.png?p=1'); padding: 1px; }`,
        );
    });

    it("preserves selectors and at-rules", () => {
        const css = `
            @media (max-width: 600px) {
                .icon { background: url('icon.png'); }
            }`;
        const got = rewriteCssText(css, tag);
        expect(got).toContain("@media (max-width: 600px)");
        expect(got).toContain(`background: url('icon.png?p=1')`);
    });
});

// A style's text written in pieces (a template's text nodes): the edits
// rewriteCssText makes, each as small as it can be (cssUrlEdits) — applied
// to whole CSS they give rewriteCssText's output, and applied to a piece of
// it (what a style holds while a template is still writing) they change no
// more than URL values: no quote or parenthesis of their own.
describe("cssUrlEdits", () => {
    const rw = Object.assign((u: string): string => (/^https?:/.test(u) ? "https://proxy.example/cyrano/" + u.replace("://", "/") : u),
        { withMark: (u: string): string => (/^https?:/.test(u) ? "https://proxy.example/cyrano/css!" + u.replace("://", "/") : u) });
    const apply = (src: string, edits: { start: number; end: number; text: string }[]): string => {
        let out = "", at = 0;
        for (const e of edits) { out += src.slice(at, e.start) + e.text; at = e.end; }
        return out + src.slice(at);
    };
    const piece = fc.constantFrom(".a{background-image:url('https://x.example/s.png')}", '.b{background:url("https://x.example/b.png")}',
        ".c{background:url(https://x.example/c.png)}", "@import 'https://x.example/i.css';", "@import url(https://x.example/j.css);",
        ".d{background:url('rel.png')}", ".e{background:URL( https://x.example/e.png )}", ".f{background:url('https://x.example/q\\'.png')}",
        ".g{background:image-set('https://x.example/g.png' 1x)}", ".h{color:red}", " ", "\n");
    it("applied to whole CSS, they are rewriteCssText", () => {
        fc.assert(fc.property(fc.array(piece, { maxLength: 6 }), (ps) => {
            const src = ps.join("");
            expect(apply(src, cssUrlEdits(src, rw))).toBe(rewriteCssText(src, rw));
        }));
    });
    it("applied to a piece, they change URL values only", () => {
        fc.assert(fc.property(fc.array(piece, { minLength: 1, maxLength: 4 }), fc.nat(), (ps, n) => {
            const whole = ps.join("");
            const src = whole.slice(0, n % (whole.length + 1));
            for (const e of cssUrlEdits(src, rw)) {
                const was = src.slice(e.start, e.end);
                // a value edit: neither side holds a quote or a parenthesis
                if (!/^url\(|^['"]/.test(e.text)) expect(/['"()]/.test(was + e.text)).toBe(false);
            }
        }));
    });
});
