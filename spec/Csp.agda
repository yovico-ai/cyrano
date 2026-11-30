{-# OPTIONS --safe #-}
-- Content Security Policy as cyrano hands it to the browser: how a policy
-- is read (CSP3 §2.2.1 "parse a serialized CSP", §2.2.2 for a header's
-- comma-separated list) and how it is translated for the proxy.
--
-- Every resource of a proxied page is fetched from the proxy origin, so an
-- origin's policy that lists hosts would block the page's own (rewritten)
-- resources, and the runtime's inline bootstrap needs to run where the
-- page's inline scripts may. The translation *weakens* the policy — it does
-- not translate host-sources to proxied path prefixes (known gap, CLAUDE.md):
--
--   * report-uri / report-to are dropped (reports would leave the proxy);
--   * on a plain-http proxy, upgrade-insecure-requests and
--     block-all-mixed-content are dropped (they would upgrade or block every
--     proxied load);
--   * trusted-types: 'none' is dropped and the runtime's own policy name is
--     admitted beside the page's (unless "*" admits it already);
--   * a fetch directive (CSP3 §6.1) gets the proxy origin, unless it
--     allows nothing ('none', with at most 'report-sample' beside it) or
--     already lists it;
--   * the connect policy admits blob: too: the runtime reads a page's
--     blob: worker script (to rewrite it) with an XHR the page does not
--     make, which connect-src governs (Costco: every such read was a
--     violation, reported and fired at the page). A data: one it decodes
--     itself (DataUrl.agda), so data: is not admitted: a page's
--     `fetch("data:,")` is refused as directly (Cloudflare's challenge
--     probes it: round K). A connect-src gains blob:; a default-src
--     without a connect-src is given one, its own list with it (the
--     others still fall back to default-src unchanged). 'none' alone
--     stays. Known: the page's own `fetch(blobURL)` is then admitted;
--   * a script/style directive (and default-src) with a hash source: the
--     rewritten inline scripts cannot match their hashes, and a hash makes
--     the browser ignore 'unsafe-inline' — its nonces, hashes and
--     'strict-dynamic' are dropped and 'unsafe-inline' and 'self' added
--     (and data: and blob:, which 'strict-dynamic' had admitted).
--     Without a hash, nonces and 'strict-dynamic' stay (the bootstrap is
--     given the nonce: scriptNonce).
--
-- Output is canonical: directives "name value…" joined by "; ", a header's
-- policies by ", ". Directive names come out lowercase; a later duplicate of
-- a directive (which the browser ignores) is left out.
--
-- Framing (frame-ancestors, CSP3 §6.4.2; X-Frame-Options, HTML "check a
-- navigation response's adherence to X-Frame-Options"): under the proxy
-- the browser sees one origin, so the proxy judges a framed document for
-- its embedder and tells the browser the verdict. Only the immediate
-- embedder is judged (natively every ancestor).
--
-- Implemented by go/src/internal/urlrewrite/csp.go (RewriteCSP,
-- ScriptNonce, InlineScriptAllowed, FrameAncestors, XFrameOptionsAllows)
-- and ts/client/src/patches/html-rewriter.ts (rewriteCspContent, for
-- <meta http-equiv>).
module Csp where

open import Data.Bool.Base using (Bool; true; false; _∧_; _∨_; not; if_then_else_)
open import Data.Char.Base using (Char; toℕ)
open import Data.List.Base using (List; []; _∷_; _++_; reverse; map)
open import Data.Maybe.Base using (Maybe; just; nothing)
open import Data.Nat.Base using (ℕ; zero; suc; _<ᵇ_; _≡ᵇ_)
open import Data.Product.Base using (_×_; _,_)
open import Data.String.Base using (String; toList)

open import Scheme using (Scheme; schemeChars; defaultPort; http; https)
open import Url
open import Referrer using (hostOf; sameOriginOf)

------------------------------------------------------------------------
-- Reading (CSP3 §2.2.1).

isAsciiWS : Char → Bool
isAsciiWS c = is 9 c ∨ is 10 c ∨ is 12 c ∨ is 13 c ∨ is 32 c

isAsciiChar : Char → Bool
isAsciiChar c = toℕ c <ᵇ 128

lowerAll : Str → Str
lowerAll []       = []
lowerAll (c ∷ cs) = lowerAscii c ∷ lowerAll cs

-- Split on ASCII whitespace, dropping the empty pieces.
words : Str → List Str
words s = drop (splitOn isAsciiWS s)
  where
  drop : List Str → List Str
  drop []       = []
  drop ([] ∷ ws) = drop ws
  drop (w@(_ ∷ _) ∷ ws) = w ∷ drop ws

Directive : Set
Directive = Str × List Str

member : Str → List Str → Bool
member x []       = false
member x (y ∷ ys) = eqStr x y ∨ member x ys

-- A policy's directives, in order: a token that is empty or not ASCII is
-- skipped, the name is lowercased, a name already seen is skipped.
parsePolicy : Str → List Directive
parsePolicy s = go [] (splitOn (is 59) s)
  where
  go : List Str → List Str → List Directive
  go seen []       = []
  go seen (t ∷ ts) with words t
  ... | []        = go seen ts
  ... | n ∷ vals  =
    if not (all isAsciiChar t) ∨ member (lowerAll n) seen then go seen ts
    else (lowerAll n , vals) ∷ go (lowerAll n ∷ seen) ts

-- A header's value: a comma-separated list of policies (§2.2.2); a
-- <meta http-equiv> content is one policy.
parseHeader : Str → List (List Directive)
parseHeader s = map parsePolicy (splitOn (is 44) s)

-- A header (its policies) declares upgrade-insecure-requests
-- (MixedContent.uirUpgrades): a directive of that name in any policy.
declaresUIR : Str → Bool
declaresUIR h = anyP (parseHeader h)
  where
  anyD : List Directive → Bool
  anyD []             = false
  anyD ((n , _) ∷ ds) = eqStr n (toList "upgrade-insecure-requests") ∨ anyD ds
  anyP : List (List Directive) → Bool
  anyP []       = false
  anyP (p ∷ ps) = anyD p ∨ anyP ps

-- A header (its policies) requires Trusted Types for scripts: a
-- require-trusted-types-for directive listing 'script' (ASCII
-- case-insensitive), enforced or report-only — under either the browser
-- hands a page's string at a script sink to the page's default policy.
-- The runtime does that itself, with the page's own value, before it
-- rewrites it (native/trusted.ts): given our rewritten text, the page's
-- policy judged a URL it never wrote, and Outlook's refused its worker.
requiresTrustedTypes : Str → Bool
requiresTrustedTypes h = anyP (parseHeader h)
  where
  anyV : List Str → Bool
  anyV []       = false
  anyV (v ∷ vs) = eqStr (lowerAll v) (toList "'script'") ∨ anyV vs
  anyD : List Directive → Bool
  anyD []              = false
  anyD ((n , vs) ∷ ds) = (eqStr n (toList "require-trusted-types-for") ∧ anyV vs) ∨ anyD ds
  anyP : List (List Directive) → Bool
  anyP []       = false
  anyP (p ∷ ps) = anyD p ∨ anyP ps

------------------------------------------------------------------------
-- Translating.

-- CSP3 §6.1 fetch directives.
fetchDirective : Str → Bool
fetchDirective n = member n (map toList
  ( "child-src" ∷ "connect-src" ∷ "default-src" ∷ "fenced-frame-src" ∷ "font-src"
  ∷ "frame-src" ∷ "img-src" ∷ "manifest-src" ∷ "media-src" ∷ "object-src"
  ∷ "prefetch-src" ∷ "script-src" ∷ "script-src-elem" ∷ "script-src-attr"
  ∷ "style-src" ∷ "style-src-elem" ∷ "style-src-attr" ∷ "worker-src" ∷ []))

-- form-action and base-uri name URLs the proxied page reaches on the proxy
-- (a form's action, a <base href>, proxified): they admit the proxy origin
-- too, as fetch directives do (dzen.ru's sign-in form post was refused and
-- its page stayed blank).
navigationTarget : Str → Bool
navigationTarget n = member n (map toList ("form-action" ∷ "base-uri" ∷ []))

scriptOrStyle : Str → Bool
scriptOrStyle n = member n (map toList
  ( "default-src" ∷ "script-src" ∷ "script-src-elem" ∷ "script-src-attr"
  ∷ "style-src" ∷ "style-src-elem" ∷ "style-src-attr" ∷ []))

prefixCI : Str → Str → Bool
prefixCI p s = startsWithL (lowerAll p) (lowerAll s)
  where
  startsWithL : Str → Str → Bool
  startsWithL []       _        = true
  startsWithL (_ ∷ _)  []       = false
  startsWithL (a ∷ as) (b ∷ bs) = eqStr (a ∷ []) (b ∷ []) ∧ startsWithL as bs

hashSource : Str → Bool
hashSource t = prefixCI (toList "'sha256-") t ∨ prefixCI (toList "'sha384-") t ∨ prefixCI (toList "'sha512-") t

isNonce : Str → Bool
isNonce t = prefixCI (toList "'nonce-") t

memberCI : Str → List Str → Bool
memberCI x ys = member (lowerAll x) (map lowerAll ys)

anyL : (Str → Bool) → List Str → Bool
anyL p []       = false
anyL p (x ∷ xs) = p x ∨ anyL p xs

filterL : (Str → Bool) → List Str → List Str
filterL p []       = []
filterL p (x ∷ xs) = if p x then x ∷ filterL p xs else filterL p xs

appendIfAbsent : Str → List Str → List Str
appendIfAbsent t vs = if memberCI t vs then vs else vs ++ (t ∷ [])

-- The hash fallback of a script/style directive. What 'strict-dynamic'
-- admitted — any script a trusted one loads — is through the proxy 'self'
-- and the proxy (every http(s) URL), and data: and blob:, added when it
-- was there (devforum.okta.com: Discourse's data: and blob: module stubs
-- were refused).
unhash : List Str → List Str
unhash vs = dynamic (appendIfAbsent (toList "'self'")
    (appendIfAbsent (toList "'unsafe-inline'")
      (filterL (λ t → not (hashSource t ∨ isNonce t ∨ eqStr (lowerAll t) (toList "'strict-dynamic'"))) vs)))
  where
  dynamic : List Str → List Str
  dynamic ws = if anyL (λ t → eqStr (lowerAll t) (toList "'strict-dynamic'")) vs
               then appendIfAbsent (toList "blob:") (appendIfAbsent (toList "data:") ws) else ws

-- A source list that allows nothing: 'none', with nothing beside it but
-- 'report-sample' (x.com's script-src-attr 'none' 'report-sample': with
-- the proxy origin added, 'none' was ignored — and an object-src so
-- would admit the proxy's own URLs).
noneOnly : List Str → Bool
noneOnly ws = anyNone ws ∧ allQuiet ws
  where
  anyNone : List Str → Bool
  anyNone [] = false
  anyNone (t ∷ ts) = eqStr (lowerAll t) (toList "'none'") ∨ anyNone ts
  allQuiet : List Str → Bool
  allQuiet [] = true
  allQuiet (t ∷ ts) = (eqStr (lowerAll t) (toList "'none'") ∨ eqStr (lowerAll t) (toList "'report-sample'")) ∧ allQuiet ts

-- The proxy origin and the runtime's Trusted Types policy name.
record CspProxy : Set where
  field
    origin   : Str
    ttPolicy : Str
    plainHttp : Bool
open CspProxy

-- The proxy's origin as a WebSocket's: a page's sockets go to it
-- (/cyrano/wss/…), and a host-source of scheme https does not admit wss:
-- (CSP3 §6.7.2.9, checked in Chromium: framing-vs-chromium) — a page whose
-- connect-src lists wss://host (not wss: or 'self') had its socket refused
-- proxied (emeralds.com's chat over plain HTTP).
-- (The proxy origin is written as the proxy is configured: lowercase.)
wsOrigin : Str → Str
wsOrigin s = if prefixCI (toList "https://") s then toList "wss://" ++ drop 8 s
             else if prefixCI (toList "http://") s then toList "ws://" ++ drop 7 s
             else s
  where
  drop : ℕ → Str → Str
  drop zero    xs       = xs
  drop (suc n) []       = []
  drop (suc n) (_ ∷ xs) = drop n xs

-- What the runtime reads, admitted to a connect list (with the proxy's
-- WebSocket origin, when there is a proxy origin).
readable : CspProxy → List Str → List Str
readable p ws = if noneOnly ws then ws else appendIfAbsent (toList "blob:") (withWs ws)
  where
  withWs : List Str → List Str
  withWs vs = if isEmpty (origin p) then vs else appendIfAbsent (wsOrigin (origin p)) vs

translateDirective : CspProxy → Directive → Maybe Directive
translateDirective p (n , vs) =
  if eqStr n (toList "report-uri") ∨ eqStr n (toList "report-to") then nothing
  else if plainHttp p ∧ (eqStr n (toList "upgrade-insecure-requests") ∨ eqStr n (toList "block-all-mixed-content")) then nothing
  else if eqStr n (toList "trusted-types") then just (n , tt)
  else if eqStr n (toList "connect-src") then just (n , readable p (withProxy hashed))
  else if fetchDirective n ∨ navigationTarget n then just (n , withProxy hashed)
  else just (n , vs)
  where
  tt : List Str
  tt = let kept = filterL (λ t → not (eqStr (lowerAll t) (toList "'none'"))) vs
       in if isEmpty (ttPolicy p) ∨ member (ttPolicy p) kept ∨ member (toList "*") kept then kept else kept ++ (ttPolicy p ∷ [])

  hashed : List Str
  hashed = if scriptOrStyle n ∧ anyL hashSource vs then unhash vs else vs

  -- (No proxy origin — a caller that has none — adds nothing.)
  withProxy : List Str → List Str
  withProxy ws = if noneOnly ws ∨ isEmpty (origin p) then ws else appendIfAbsent (origin p) ws


translateEach : CspProxy → List Directive → List Directive
translateEach p []       = []
translateEach p (d ∷ ds) with translateDirective p d
... | just d′ = d′ ∷ translateEach p ds
... | nothing = translateEach p ds

-- A default-src that governs connect: an explicit connect-src after it.
translatePolicy : CspProxy → List Directive → List Directive
translatePolicy p ds = withConnect (translateEach p ds)
  where
  named : Str → List Directive → Maybe (List Str)
  named n [] = nothing
  named n ((m , vs) ∷ rest) = if eqStr m n then just vs else named n rest

  withConnect : List Directive → List Directive
  withConnect out with named (toList "connect-src") out | named (toList "default-src") out
  ... | just _  | _       = out
  ... | nothing | nothing = out
  ... | nothing | just vs = if noneOnly vs then out else out ++ ((toList "connect-src" , readable p vs) ∷ [])

------------------------------------------------------------------------
-- Writing.

joinWith : Str → List Str → Str
joinWith sep []           = []
joinWith sep (x ∷ [])     = x
joinWith sep (x ∷ y ∷ xs) = x ++ sep ++ joinWith sep (y ∷ xs)

showDirective : Directive → Str
showDirective (n , vs) = joinWith (toList " ") (n ∷ vs)

showPolicy : List Directive → Str
showPolicy ds = joinWith (toList "; ") (map showDirective ds)

-- A <meta http-equiv="Content-Security-Policy"> content.
translateMeta : CspProxy → Str → Str
translateMeta p s = showPolicy (translatePolicy p (parsePolicy s))

-- A Content-Security-Policy (or -Report-Only) header value.
translateHeader : CspProxy → Str → Str
translateHeader p s = joinWith (toList ", ") (map (λ pol → showPolicy (translatePolicy p pol)) (parseHeader s))

-- A violation event's originalPolicy is the policy as the browser has
-- it: the translated one. The runtime reads it as the page's (measured:
-- Chromium gives each policy of a header trimmed of ASCII whitespace at
-- its ends, as written within): each translated policy paired with the
-- page's text.
trimPolicy : Str → Str
trimPolicy s = reverse (dropWS (reverse (dropWS s)))
  where
  dropWS : Str → Str
  dropWS [] = []
  dropWS (c ∷ cs) = if isAsciiWS c then dropWS cs else c ∷ cs

policyPairs : CspProxy → Str → List (Str × Str)
policyPairs p s = map (λ t → showPolicy (translatePolicy p (parsePolicy t)) , trimPolicy t) (splitOn (is 44) s)

------------------------------------------------------------------------
-- What the bootstrap needs of the policies of a response (header values,
-- as the origin sent them; report-only ones are not passed).

-- The directive that governs script elements: script-src-elem, else
-- script-src, else default-src.
governing : List Directive → Maybe (List Str)
governing ds = pick (toList "script-src-elem" ∷ toList "script-src" ∷ toList "default-src" ∷ [])
  where
  find : Str → List Directive → Maybe (List Str)
  find n []              = nothing
  find n ((m , vs) ∷ xs) = if eqStr n m then just vs else find n xs

  pick : List Str → Maybe (List Str)
  pick []       = nothing
  pick (n ∷ ns) with find n ds
  ... | just vs = just vs
  ... | nothing = pick ns

-- The value of a well-formed nonce source ('nonce-…').
nonceValue : Str → Maybe Str
nonceValue t = if isNonce t then strip (dropN 7 t) else nothing
  where
  dropN : ℕ → Str → Str
  dropN zero    s        = s
  dropN (suc k) []       = []
  dropN (suc k) (_ ∷ cs) = dropN k cs

  strip : Str → Maybe Str
  strip s with reverse s
  ... | c ∷ rs = if eqStr (c ∷ []) (toList "'") then just (reverse rs) else nothing
  ... | []     = nothing

-- The nonce the bootstrap script needs: the first nonce of the governing
-- directive of the first policy that has one (a governing directive
-- without a nonce settles its policy: the next is asked).
scriptNonce : List Str → Maybe Str
scriptNonce headers = overPolicies (concatPolicies headers)
  where
  concatPolicies : List Str → List (List Directive)
  concatPolicies []       = []
  concatPolicies (h ∷ hs) = parseHeader h ++ concatPolicies hs

  firstNonce : List Str → Maybe Str
  firstNonce []       = nothing
  firstNonce (t ∷ ts) with nonceValue t
  ... | just v  = just v
  ... | nothing = firstNonce ts

  overPolicies : List (List Directive) → Maybe Str
  overPolicies []       = nothing
  overPolicies (ds ∷ dss) with governing ds
  ... | nothing = overPolicies dss
  ... | just vs with firstNonce vs
  ...   | just v  = just v
  ...   | nothing = overPolicies dss

-- Whether an inline <script> runs under every policy once translated: the
-- governing directive (if any) has 'unsafe-inline', a nonce (the bootstrap
-- gets it) or a hash (translated to 'unsafe-inline').
inlineScriptAllowed : List Str → Bool
inlineScriptAllowed headers = allP (concatPolicies headers)
  where
  concatPolicies : List Str → List (List Directive)
  concatPolicies []       = []
  concatPolicies (h ∷ hs) = parseHeader h ++ concatPolicies hs

  admits : Str → Bool
  admits t = eqStr (lowerAll t) (toList "'unsafe-inline'") ∨ isNonce t ∨ hashSource t

  allP : List (List Directive) → Bool
  allP []         = true
  allP (ds ∷ dss) with governing ds
  ... | nothing = allP dss
  ... | just vs = anyL admits vs ∧ allP dss

-- Whether no page script runs at all under the policies (header values as
-- sent; report-only ones not passed): some policy's script-element
-- directive (script-src-elem, else script-src, else default-src) and some
-- policy's attribute directive (script-src-attr, else script-src, else
-- default-src) each allow nothing. An element directive allows nothing
-- when none of its tokens is a source (only 'none', 'unsafe-eval',
-- 'wasm-unsafe-eval', 'report-sample', 'unsafe-hashes',
-- 'inline-speculation-rules', or no token) — under 'strict-dynamic', when
-- it has no nonce or hash; an attribute directive — inline
-- handlers — unless it has 'unsafe-inline' and no nonce, hash or
-- 'strict-dynamic', or 'unsafe-hashes' and a hash. Or some policy has a
-- `sandbox` directive without allow-scripts. Then the
-- document needs no runtime (nothing of the page's reads anything), and
-- gets none: natively it runs no script, and neither does it proxied.
-- It is sound, not complete, over several policies: a script must pass
-- each, so two that admit different scripts (one a nonce, one a hash)
-- may together admit none, which this does not see — the runtime is then
-- injected, needlessly. Checked against Chromium (no-scripts-vs-chromium):
-- exact for one policy; for two, "none" here is none there.
noScriptsRun : List Str → Bool
noScriptsRun headers = (anyP elem pols ∧ anyP attr pols) ∨ anyP sandboxed pols
  where
  pols : List (List Directive)
  pols = concatPolicies headers
    where
    concatPolicies : List Str → List (List Directive)
    concatPolicies []       = []
    concatPolicies (h ∷ hs) = parseHeader h ++ concatPolicies hs

  find : Str → List Directive → Maybe (List Str)
  find n []              = nothing
  find n ((m , vs) ∷ xs) = if eqStr n m then just vs else find n xs

  pick : List Directive → List Str → Maybe (List Str)
  pick ds []       = nothing
  pick ds (n ∷ ns) with find n ds
  ... | just vs = just vs
  ... | nothing = pick ds ns

  kw : String → Str → Bool
  kw k t = eqStr (lowerAll t) (toList k)

  noSource : Str → Bool
  noSource t = kw "'none'" t ∨ kw "'unsafe-eval'" t ∨ kw "'wasm-unsafe-eval'" t ∨ kw "'report-sample'" t
             ∨ kw "'unsafe-hashes'" t ∨ kw "'inline-speculation-rules'" t

  -- under 'strict-dynamic' only a nonce or a hash admits a script
  elemNothing : Maybe (List Str) → Bool
  elemNothing (just vs) =
    if anyL (kw "'strict-dynamic'") vs then not (anyL (λ t → isNonce t ∨ hashSource t) vs)
    else not (anyL (λ t → not (noSource t)) vs)
  elemNothing nothing   = false

  attrNothing : Maybe (List Str) → Bool
  attrNothing (just vs) = not ((anyL (kw "'unsafe-inline'") vs ∧ not (anyL (λ t → isNonce t ∨ hashSource t ∨ kw "'strict-dynamic'" t) vs))
                               ∨ (anyL (kw "'unsafe-hashes'") vs ∧ anyL hashSource vs))
  attrNothing nothing   = false

  -- A `sandbox` directive without allow-scripts (its tokens ASCII
  -- case-insensitive): no script runs in the document (Microsoft's
  -- company-target sync frame; the bootstrap was blocked).
  sandboxed : List Directive → Bool
  sandboxed ds with find (toList "sandbox") ds
  ... | just vs = not (anyL (kw "allow-scripts") vs)
  ... | nothing = false

  elem attr : List Directive → Bool
  elem ds = elemNothing (pick ds (toList "script-src-elem" ∷ toList "script-src" ∷ toList "default-src" ∷ []))
  attr ds = attrNothing (pick ds (toList "script-src-attr" ∷ toList "script-src" ∷ toList "default-src" ∷ []))

  anyP : (List Directive → Bool) → List (List Directive) → Bool
  anyP f []         = false
  anyP f (ds ∷ dss) = f ds ∨ anyP f dss

------------------------------------------------------------------------
-- Source expressions against an ancestor's origin (CSP3 §6.7.2.8–9), for
-- frame-ancestors: the URL matched is the ancestor origin's serialization,
-- so its path is "/" and it has no query.

-- scheme-part matching: an expression's scheme also admits its secure
-- upgrade. Chromium's rule (services/network csp_source.cc), checked by
-- framing-vs-chromium: "http" admits "https", "ws" admits "wss". (CSP3
-- §6.7.2.9 would also let "ws" admit http(s); Chromium 147 does not.)
schemePartMatch : Str → Scheme → Bool
schemePartMatch a b =
  eqStr a bs
  ∨ (eqStr a (toList "http") ∧ eqStr bs (toList "https"))
  ∨ (eqStr a (toList "ws") ∧ eqStr bs (toList "wss"))
  where
  bs : Str
  bs = schemeChars b

-- The explicit port of a canonical URL (none when it is the scheme's default).
portOf : Abs → Maybe Str
portOf a = after (hostPort (auth a))
  where
  -- what follows the host: "[…]" or up to the last ':'.
  afterColon : Str → Maybe Str
  afterColon []       = nothing
  afterColon (c ∷ cs) = if is 58 c then just cs else afterColon cs

  after : Str → Maybe Str
  after s with hostOf a
  ... | h = afterColon (dropN h s)
    where
    dropN : Str → Str → Str
    dropN []       t        = t
    dropN (_ ∷ xs) []       = []
    dropN (_ ∷ xs) (_ ∷ ys) = dropN xs ys

isSchemeStart : Char → Bool
isSchemeStart = isAlpha

isSchemeCharCsp : Char → Bool
isSchemeCharCsp c = isAlpha c ∨ isDigit c ∨ is 43 c ∨ is 45 c ∨ is 46 c

-- "scheme:" alone (scheme-source).
schemeSource : Str → Maybe Str
schemeSource s with reverse s
... | c ∷ rs = if is 58 c then (body (reverse rs)) else nothing
  where
  body : Str → Maybe Str
  body []       = nothing
  body (d ∷ ds) = if isSchemeStart d ∧ all isSchemeCharCsp ds then just (d ∷ ds) else nothing
... | []     = nothing

record HostSource : Set where
  field
    hsScheme : Maybe Str
    hsHost   : Str
    hsPort   : Maybe Str
    hsPath   : Str
open HostSource

-- [ scheme "://" ] host [ ":" port ] [ path ], lowercased; nothing when
-- the host is empty or a part holds what its grammar does not.
hostSource : Str → Maybe HostSource
hostSource s with splitScheme s
  where
  splitScheme : Str → Maybe Str × Str
  splitScheme t = find [] t
    where
    find : Str → Str → Maybe Str × Str
    find acc []                     = nothing , t
    find acc (':' ∷ '/' ∷ '/' ∷ rest) = just (reverse acc) , rest
    find acc (c ∷ rest)             = if isSchemeCharCsp c then find (c ∷ acc) rest else (nothing , t)
... | (sch , rest) with break (λ c → is 58 c ∨ is 47 c) rest
...   | (h , tl) = build h (portAndPath tl)
  where
  portAndPath : Str → Maybe (Maybe Str) × Str
  portAndPath (':' ∷ more) with break (is 47) more
  ... | (pt , path) = (if isEmpty pt then nothing else
                        if eqStr pt (toList "*") ∨ all isDigit pt then just (just pt) else nothing) , path
  portAndPath other = just nothing , other

  hostChar : Char → Bool
  hostChar c = isAlpha c ∨ isDigit c ∨ is 45 c ∨ is 46 c ∨ is 42 c

  schemeOK : Maybe Str → Bool
  schemeOK (just []) = false
  schemeOK (just (c ∷ cs)) = isAlpha c
  schemeOK nothing = true

  build : Str → Maybe (Maybe Str) × Str → Maybe HostSource
  build h (just pt , path) =
    if isEmpty h ∨ not (all hostChar h) ∨ not (schemeOK sch) then nothing
    else just (record { hsScheme = lowerM sch ; hsHost = lowerAll h ; hsPort = pt ; hsPath = path })
    where
    lowerM : Maybe Str → Maybe Str
    lowerM (just x) = just (lowerAll x)
    lowerM nothing  = nothing
  build h (nothing , _) = nothing

-- host-part matching: "*" alone matches any host, "*.x" a proper
-- subdomain of x, otherwise ASCII case-insensitive equality.
hostPartMatch : Str → Str → Bool
hostPartMatch ('*' ∷ []) host = true
hostPartMatch ('*' ∷ rest) host = endsWithL rest (lowerAll host)
  where
  endsWithL : Str → Str → Bool
  endsWithL suf h = startsWithR (reverse suf) (reverse h)
    where
    startsWithR : Str → Str → Bool
    startsWithR []       _        = true
    startsWithR (_ ∷ _)  []       = false
    startsWithR (a ∷ as) (b ∷ bs) = eqStr (a ∷ []) (b ∷ []) ∧ startsWithR as bs
hostPartMatch pat host = eqStr pat (lowerAll host)

portPartMatch : Maybe Str → Abs → Bool
portPartMatch nothing  u = isNothing (portOf u)
  where
  isNothing : Maybe Str → Bool
  isNothing nothing  = true
  isNothing (just _) = false
portPartMatch (just p) u =
  eqStr p (toList "*") ∨ same (portOf u)
  where
  same : Maybe Str → Bool
  same (just q) = digitsValue p ≡ᵇ digitsValue q
  same nothing  = digitsValue p ≡ᵇ defaultPort (scheme u)

-- The url's path is "/": a path-part matches it when empty or "/".
pathPartMatchRoot : Str → Bool
pathPartMatchRoot p = isEmpty p ∨ eqStr p (toList "/")

httpLike : Scheme → Bool
httpLike http  = true
httpLike https = true
httpLike _     = false

-- 'self' (§6.7.2.8 step for 'self'): the same origin, or the same host and
-- port (or default ports) with a secure (or same, http) scheme.
selfMatch : Abs → Abs → Bool
selfMatch self u =
  sameOriginOf self u
  ∨ (eqStr (lowerAll (hostOf self)) (lowerAll (hostOf u)) ∧ portsAgree
     ∧ (eqStr us (toList "https") ∨ eqStr us (toList "wss")
        ∨ (eqStr (schemeChars (scheme self)) (toList "http") ∧ (eqStr us (toList "http") ∨ eqStr us (toList "ws")))))
  where
  us : Str
  us = schemeChars (scheme u)

  portsAgree : Bool
  portsAgree with portOf self | portOf u
  ... | nothing | nothing = true
  ... | just a  | just b  = eqStr a b
  ... | _       | _       = false

-- Does the ancestor's origin (as a URL) match the source expression, for a
-- document of origin self?
sourceMatch : Abs → Abs → Str → Bool
sourceMatch self u expr with lowerAll expr
... | e = if eqStr e (toList "*") then httpLike (scheme u) ∨ sameScheme (scheme u) (scheme self)
          else if eqStr e (toList "'self'") then selfMatch self u
          else viaScheme (schemeSource e)
  where
  viaHost : Maybe HostSource → Bool
  viaHost nothing   = false
  viaHost (just hs) =
    schemeOK (hsScheme hs)
    ∧ hostPartMatch (hsHost hs) (hostOf u)
    ∧ portPartMatch (hsPort hs) u
    ∧ pathPartMatchRoot (hsPath hs)
    where
    schemeOK : Maybe Str → Bool
    schemeOK (just sc) = schemePartMatch sc (scheme u)
    schemeOK nothing   = schemePartMatch (schemeChars (scheme self)) (scheme u)

  viaScheme : Maybe Str → Bool
  viaScheme (just sc) = schemePartMatch sc (scheme u)
  viaScheme nothing   = viaHost (hostSource e)

-- A header's frame-ancestors verdict for an embedder: nothing when no
-- policy of it has the directive; otherwise whether every policy that has
-- it admits the embedder (a source list that is 'none', or empty, admits
-- none).
frameAncestors : Str → Abs → Abs → Maybe Bool
frameAncestors header ancestor self = over (parseHeader header) nothing
  where
  find : List Directive → Maybe (List Str)
  find []              = nothing
  find ((n , vs) ∷ ds) = if eqStr n (toList "frame-ancestors") then just vs else find ds

  admits : List Str → Bool
  admits []       = false
  admits (v ∷ vs) = sourceMatch self ancestor v ∨ admits vs

  combineV : Maybe Bool → Bool → Maybe Bool
  combineV nothing  b = just b
  combineV (just a) b = just (a ∧ b)

  over : List (List Directive) → Maybe Bool → Maybe Bool
  over []         acc = acc
  over (ds ∷ dss) acc with find ds
  ... | nothing = over dss acc
  ... | just vs = over dss (combineV acc (admits vs))

------------------------------------------------------------------------
-- X-Frame-Options (HTML §7.1.? "check a navigation response's adherence to
-- X-Frame-Options"), when no enforced policy has frame-ancestors: the
-- header's values (every field line, split on ",", trimmed of space and
-- tab, lowercased, as a set); conflicting values block; "deny" blocks;
-- "sameorigin" admits a same-origin embedder only; anything else admits.

xfoAllows : List Str → Bool → Bool
xfoAllows lines sameOriginEmbedder with dedupe (concatMapL values lines) []
  where
  isOWS′ : Char → Bool
  isOWS′ c = is 32 c ∨ is 9 c

  trimO : Str → Str
  trimO s = reverse (dropWhile isOWS′ (reverse (dropWhile isOWS′ s)))

  values : Str → List Str
  values l = map (λ v → lowerAll (trimO v)) (splitOn (is 44) l)

  concatMapL : (Str → List Str) → List Str → List Str
  concatMapL f []       = []
  concatMapL f (x ∷ xs) = f x ++ concatMapL f xs

  dedupe : List Str → List Str → List Str
  dedupe []       acc = reverse acc
  dedupe (x ∷ xs) acc = if member x acc then dedupe xs acc else dedupe xs (x ∷ acc)
... | []          = true
... | v ∷ []      = if eqStr v (toList "deny") then false
                    else if eqStr v (toList "sameorigin") then sameOriginEmbedder
                    else true
... | vs@(_ ∷ _ ∷ _) = not (member (toList "deny") vs ∨ member (toList "allowall") vs ∨ member (toList "sameorigin") vs)

------------------------------------------------------------------------
-- The page's fetch directives, enforced by the proxy (CSP3 §6.6 "should
-- request be blocked"; csp-enforce-vs-chromium). The policy the browser
-- is given admits the proxy, where every proxied resource is: a script the
-- page's own policy refuses ran (awishcometrue.com: Mailchimp's
-- mc-validate.js, refused directly, replaced the page's jQuery and its
-- carousel broke). The proxy judges a subresource request by the
-- document's original policies (every header and <meta> one) and the
-- original URLs, and refuses what they refuse — a network error, as for
-- CORS (no violation is reported: a gap). Not judged: a script or style
-- list holding a nonce, a hash or 'strict-dynamic' (the proxy sees no
-- element and no loader), and a source's path (after a redirect CSP
-- ignores it, and the proxy cannot tell a redirect's hop: it never
-- refuses by path).

-- The directives that govern a request for `dest` (Sec-Fetch-Dest), the
-- first present one in effect (CSP3 §6.8.1–6.8.2).
effectiveFor : Str → List Str
effectiveFor d =
  if is′ "script" then names ("script-src-elem" ∷ "script-src" ∷ "default-src" ∷ [])
  else if is′ "worker" ∨ is′ "sharedworker" ∨ is′ "serviceworker" then names ("worker-src" ∷ "child-src" ∷ "script-src" ∷ "default-src" ∷ [])
  else if is′ "style" then names ("style-src-elem" ∷ "style-src" ∷ "default-src" ∷ [])
  else if is′ "image" then names ("img-src" ∷ "default-src" ∷ [])
  else if is′ "font" then names ("font-src" ∷ "default-src" ∷ [])
  else if is′ "audio" ∨ is′ "video" ∨ is′ "track" then names ("media-src" ∷ "default-src" ∷ [])
  else if is′ "iframe" ∨ is′ "frame" then names ("frame-src" ∷ "child-src" ∷ "default-src" ∷ [])
  else if is′ "object" ∨ is′ "embed" then names ("object-src" ∷ "default-src" ∷ [])
  else if is′ "manifest" then names ("manifest-src" ∷ "default-src" ∷ [])
  else if is′ "empty" ∨ is′ "websocket" then names ("connect-src" ∷ "default-src" ∷ [])
  else []
  where
  is′ : String → Bool
  is′ s = eqStr (lowerAll d) (toList s)
  names : List String → List Str
  names = map toList

-- Does the URL match the source expression, path aside.
sourceMatchPathless : Abs → Abs → Str → Bool
sourceMatchPathless self u expr with lowerAll expr
... | e = if eqStr e (toList "*") then httpLike (scheme u) ∨ sameScheme (scheme u) (scheme self) ∨ wsLike
          else if eqStr e (toList "'self'") then selfMatch self u
          else viaScheme (schemeSource e)
  where
  wsLike : Bool
  wsLike = eqStr (schemeChars (scheme u)) (toList "ws") ∨ eqStr (schemeChars (scheme u)) (toList "wss")
  viaHost : Maybe HostSource → Bool
  viaHost nothing   = false
  viaHost (just hs) =
    schemeOK (hsScheme hs) ∧ hostPartMatch (hsHost hs) (hostOf u) ∧ portPartMatch (hsPort hs) u
    where
    schemeOK : Maybe Str → Bool
    schemeOK (just sc) = schemePartMatch sc (scheme u)
    schemeOK nothing   = schemePartMatch (schemeChars (scheme self)) (scheme u)
  viaScheme : Maybe Str → Bool
  viaScheme (just sc) = schemePartMatch sc (scheme u)
  viaScheme nothing   = viaHost (hostSource e)

-- One policy's verdict for a request: nothing when no directive governs
-- it or it is one the proxy does not judge; else whether it admits.
policyAdmits : Abs → Abs → Str → List Directive → Maybe Bool
policyAdmits self u d ds = byList (firstOf (effectiveFor d))
  where
  find : Str → List Directive → Maybe (List Str)
  find n []              = nothing
  find n ((m , vs) ∷ xs) = if eqStr n m then just vs else find n xs
  firstOf : List Str → Maybe (List Str)
  firstOf [] = nothing
  firstOf (n ∷ ns) with find n ds
  ... | just vs = just vs
  ... | nothing = firstOf ns
  kw : String → Str → Bool
  kw k t = eqStr (lowerAll t) (toList k)
  unjudged : List Str → Bool
  unjudged vs = anyL (λ t → isNonce t ∨ hashSource t ∨ kw "'strict-dynamic'" t) vs
  admits : List Str → Bool
  admits []       = false
  admits (v ∷ vs) = sourceMatchPathless self u v ∨ admits vs
  byList : Maybe (List Str) → Maybe Bool
  byList nothing   = nothing
  byList (just vs) = if unjudged vs then nothing else just (admits vs)

-- Is the request refused: the document's policies (each a header's field
-- value or a <meta>'s content), what it is for, the document's origin
-- (as a URL), the target.
cspRefuses : List Str → Str → Abs → Abs → Bool
cspRefuses policies d self u = anyPol (concatH policies)
  where
  concatH : List Str → List (List Directive)
  concatH []       = []
  concatH (h ∷ hs) = parseHeader h ++ concatH hs
  refusesOne : List Directive → Bool
  refusesOne ds with policyAdmits self u d ds
  ... | just false = true
  ... | _          = false
  anyPol : List (List Directive) → Bool
  anyPol []         = false
  anyPol (p ∷ ps) = refusesOne p ∨ anyPol ps

-- How the proxy refuses (cspRefuses). Not by a network error alone:
-- natively the page is also told — a `securitypolicyviolation` event,
-- trusted, at the document, naming the page's URL, the directive and the
-- policy (measured: csp-enforce-vs-chromium). The proxy answers 307 to
-- refusalLocation, and the browser's own policy — the page's, its source
-- lists gaining the proxy and the additions above — refuses that as the
-- page's refuses the target: a list that admits no URL of the target's
-- host admits no name under .invalid (a scheme source admitting https:
-- would admit the target too, unless the target is http: — then the
-- browser follows it, and .invalid resolves nowhere: a plain network
-- error). So the browser itself reports the violation, for the URL
-- before the redirect (Chromium, measured) — the proxified URL, which
-- the event's accessors read as the page's — and the element gets its
-- error event, fetch rejects: as directly, nothing sent. Not for a
-- WebSocket (no redirect there: a network error). Limits: a fetch with
-- redirect "manual" reads an opaque redirect where natively it rejects;
-- where the browser's own policy admits the location after all (seen on
-- kosho.or.jp, a document whose policy came with a page it then rewrote in
-- place) it follows it — a network error, no event, nothing sent.
refusalLocation : Str
refusalLocation = toList "https://cyrano-refused.invalid/"
