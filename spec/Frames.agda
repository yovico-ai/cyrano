{-# OPTIONS --safe #-}
-- The origin a frame element's document is from, or is about to be from
-- (TS: patches/cross-origin-windows.ts pendingOrigin, used by
-- native/cross-origin.ts crossOriginView): page code that takes a frame's
-- contentWindow before its navigation commits must get the object it will
-- later see as a message's source — a browser has one WindowProxy for a
-- frame throughout — so the runtime decides at once whether the frame is
-- cross-origin, from the element.
--
--   * an iframe with a srcdoc attribute: about:srcdoc, its creator's origin;
--   * else its URL as the src (iframe, frame, embed) or data (object)
--     property reads it (the original URL, resolved): an http(s) URL's
--     origin is the frame's;
--   * a data: URL: an opaque origin, which the browser itself keeps
--     cross-origin (nothing for the runtime to do); so is an object's
--     javascript: URL, which the browser does not run (no document);
--   * anything else (none, about:blank, javascript:, blob:): its
--     creator's origin.
--
-- Checked against Chromium (frame-origin-vs-chromium): once the frame has
-- loaded, its document is reachable from the page exactly when this says
-- same-origin. Known gap: a frame redirected to another origin keeps the
-- origin of the URL it was given.
module Frames where

open import Data.Bool.Base using (Bool; true; false; _∨_; _∧_; if_then_else_)
open import Data.List.Base using (List; []; _∷_)
open import Data.Maybe.Base using (Maybe; just; nothing)
open import Data.String.Base using (toList)

open import Messaging using (take)
import DataUrl
import Disposition
open import Url using (Str; eqStr; eqLower; parse; url; originText; scheme; auth; hostPort; Parsed)

data FrameOrigin : Set where
  originOf : Str → FrameOrigin   -- an http(s) URL's origin
  creator  : FrameOrigin         -- the creating document's
  opaqueF  : FrameOrigin         -- unreachable by the browser's own rules (data:)

-- object: an <object> (its data); srcdoc: an iframe's srcdoc attribute.
frameOrigin : Bool → Bool → Str → FrameOrigin
frameOrigin _ true  _   = creator
frameOrigin object false src =
  if eqLower (take 5 src) (toList "http:") ∨ eqLower (take 6 src) (toList "https:") then byParse (parse nothing src)
  else if eqLower (take 5 src) (toList "data:") ∨ (object ∧ eqLower (take 11 src) (toList "javascript:")) then opaqueF
  else creator
  where
  byParse : Parsed → FrameOrigin
  byParse (url u) = originOf (originText (scheme u) (hostPort (auth u)))
  byParse _       = creator

------------------------------------------------------------------------
-- What a document reads of its own origin (TS: patches/location.ts).
--
-- The browser gives a proxied document the sandbox it would have direct,
-- so its native `origin` reads "null" exactly when its origin is opaque
-- (a sandboxed frame, a CSP sandbox). Then, as direct: `self.origin` is
-- "null" and `document.domain` "" (HTML: an opaque origin has no host).
-- Else they are the original document's: its origin and its host (the
-- creator's for about:blank / about:srcdoc, `frameOrigin` creator).
-- `location.origin` is not among them: it is the URL's origin, opaque or
-- not (the location view). Checked against Chromium
-- (opaque-origin-vs-chromium).

opaqueByNative : Str → Bool
opaqueByNative nativeOrigin = eqStr nativeOrigin (toList "null")

selfOrigin : Str → Str → Str
selfOrigin nativeOrigin original = if opaqueByNative nativeOrigin then toList "null" else original

documentDomain : Str → Str → Str
documentDomain nativeOrigin host = if opaqueByNative nativeOrigin then [] else host

-- Setting document.domain (HTML "document.domain setter"; Chromium,
-- measured: document-domain-vs-chromium). Through the proxy the runtime's
-- setter did nothing: a bad value did not throw, a good one did not take
-- (round I, K). host: the origin's host; ip: it is an IP address; current:
-- what document.domain reads now (Chromium names it in the message); v: the
-- value canonicalized as a URL host (lowercase, "1" → "0.0.0.1"); empty: the
-- value given was ""; publicSuffix: v is a public suffix, ICANN or private
-- (github.io is refused). The check is against the origin's host, not the
-- current domain (a page may set it back).
data DomainSet : Set where
  setTo     : Str → DomainSet
  emptyDom  : DomainSet
  topLevel  : Str → DomainSet
  notSuffix : Str → Str → DomainSet

domainSet : Str → Bool → Str → Str → Bool → Bool → DomainSet
domainSet host ip current v empty publicSuffix =
  if empty then emptyDom
  else if ip then (if eqStr v host then setTo v else notSuffix v current)
  else if publicSuffix then topLevel v
  else if eqStr v host ∨ endsDot v host then setTo v
  else notSuffix v current
  where
  open import Data.List.Base using (reverse)
  endsWith : Str → Str → Bool
  endsWith [] _ = true
  endsWith (_ ∷ _) [] = false
  endsWith (a ∷ as) (b ∷ bs) = eqStr (a ∷ []) (b ∷ []) ∧ endsWith as bs
  endsDot : Str → Str → Bool
  endsDot x h = endsWith (reverse ('.' ∷ x)) (reverse h) -- h ends with "." ++ x

-- Two documents relaxed to one domain script each other: both set
-- document.domain, to the same value, and their origins share a scheme and
-- port (measured: one side setting it changes nothing).
relaxed : Maybe Str → Maybe Str → Bool → Bool
relaxed (just a) (just b) sameSchemePort = eqStr a b ∧ sameSchemePort
relaxed _ _ _ = false

------------------------------------------------------------------------
-- Who embeds a framed document (Go: proxy/frame_ancestors.go): the
-- document the proxy judges its frame-ancestors and X-Frame-Options
-- against (spec/Csp.agda frameAncestors, xfoAllows). Natively that is the
-- frame's parent, whoever started the navigation. The proxy sees the
-- Referer — the parent's when the parent gives the frame its URL, the
-- frame's own previous document when the frame navigates itself (a link,
-- a form, a script of its own). The URL tells them apart: a document
-- gives its frames marked URLs (Containment destFrame; Attrs urlDest),
-- its own navigations are unmarked.
--
--   marked:   the frame's URL carries the frame mark;
--   recorded: the embedder recorded for the Referer's document when it
--             was itself loaded as a frame (nothing: it was not);
--   referer:  the Referer's document.
--
-- A marked navigation, or one from a document that is no frame, is
-- embedded by the Referer's document; an unmarked one from a frame's
-- document keeps that frame's embedder. (support.microsoft.com's silent
-- sign-in frame comes back from login.microsoftonline.com by a form POST:
-- it was judged against login.microsoftonline.com and refused; its parent
-- is support.microsoft.com.) Not told apart: a framed document navigating
-- a frame of its own by name (a link's or form's target) — unmarked, it is
-- taken for the document navigating itself.
embedderOf : Bool → Maybe Str → Str → Str
embedderOf true  _        referer = referer
embedderOf false (just e) referer = e
embedderOf false nothing  referer = referer

------------------------------------------------------------------------
-- A frame in which no script runs: an iframe whose sandbox attribute has
-- no allow-scripts (its tokens split on ASCII whitespace, compared ASCII
-- case-insensitively). Natively nothing runs there, and the runtime's
-- bootstrap would be the only script — blocked, with a console message
-- (Microsoft's company-target sync frame). The document holding the
-- iframe says so in the frame's mark (`frameDest`: destInert in place of
-- destFrame), and the proxy gives such a document no runtime
-- (`inertFrame`), nor the documents that frame then navigates itself to:
-- the sandbox stays with the frame. (As for a CSP under which no script
-- runs: Csp noScriptsRun.) Not covered: a sandbox attribute changed
-- after the frame's URL was given and the frame was inserted.

open import Containment using (Dest; destFrame; destInert)
open import Data.Bool.Base using (not)
open import Data.Char.Base using (Char)
open import Url using (is; lowerAscii)
open import Data.List.Base using (map)

sandboxAllowsScripts : Str → Bool
sandboxAllowsScripts s = go s []
  where
  ws : Char → Bool
  ws c = is 9 c ∨ is 10 c ∨ is 12 c ∨ is 13 c ∨ is 32 c
  isAllow : Str → Bool
  isAllow rev = eqStr (map lowerAscii (Data.List.Base.reverse rev)) (toList "allow-scripts")
  -- acc: the current token, reversed
  go : Str → Str → Bool
  go [] acc = isAllow acc
  go (c ∷ cs) acc = if ws c then (isAllow acc ∨ go cs []) else go cs (c ∷ acc)

-- sandbox: the iframe's sandbox attribute, when it has one.
frameDest : Maybe Str → Dest
frameDest nothing  = destFrame
frameDest (just s) = if sandboxAllowsScripts s then destFrame else destInert

-- Whether a framed document being navigated to gets no runtime.
--   markInert: its URL carries the inert mark; marked: it carries a frame
--   mark of either kind; recorded: the Referer's document was itself
--   recorded as an inert frame's.
inertFrame : Bool → Bool → Bool → Bool
inertFrame markInert marked recorded = markInert ∨ (not marked ∧ recorded)


-- ---------------------------------------------------------------------
-- A frame given a blob: URL of a document built in the browser
-- (TypeScript: patches/blob-document.ts). Its markup never passes the
-- server: the frame is given a blob: URL of the same document rewritten
-- as a srcdoc is (URLs proxified, the bootstrap first), and the page reads
-- back the URL it gave. Rewritten: a blob whose type Chromium renders as
-- an HTML document — text/html, parameters aside, any case. Others (XML,
-- SVG, text, images) load as given. Found: TradingView's chart frame
-- (bitrue.com) loaded its bundles from their origin.
-- So too a blob given to <script src> (classic or module, by the element's
-- type: Html.agda's script kinds) or to import(): rewritten as JavaScript;
-- a module's specifiers resolve against the page's blob URL, which its
-- import.meta.url stays (jelivestock.com: a Wix module imported direct).
-- The same wherever a blob: URL of a document the page built becomes a
-- document: an object's data, an embed's src, and navigations — location,
-- a link, a form, window.open (the navigation net sends them to the
-- rewritten copy; the runtime never rewrites a copy it made). Round J:
-- they loaded unrewritten, with no runtime.
blobDocument : Str → Bool
blobDocument ty = eqLower (essence ty) (toList "text/html")
  where
  -- The type before any ";", spaces and tabs around it dropped.
  essence : Str → Str
  essence s = trim (upTo s)
    where
    upTo : Str → Str
    upTo [] = []
    upTo (c ∷ cs) = if Url.is 59 c then [] else c ∷ upTo cs
    trim : Str → Str
    trim s = Data.List.Base.reverse (dropWs (Data.List.Base.reverse (dropWs s)))
      where
      import Data.List.Base
      dropWs : Str → Str
      dropWs [] = []
      dropWs (c ∷ cs) = if Url.is 32 c ∨ Url.is 9 c then dropWs cs else c ∷ cs

-- A blob: URL cannot be a base (its path is opaque): in a blob document
-- (before a <base href> that names its scheme) a reference resolves only
-- when it names its scheme — after leading C0 controls and spaces, an
-- ASCII letter, then letters, digits, "+", "-", ".", then ":". Others
-- ("x", "/x", "//h/x") stay as written and fail proxied as directly; a
-- <base href> that does not resolve is passed over, and the first that
-- does is the base from there on. (Measured in Chromium. A blob
-- stylesheet's references resolve against the document's base instead.)
blobBase : Str → Bool
blobBase s = start (dropC0 s)
  where
  open import Data.Nat.Base using (_≤ᵇ_)
  code : _ → _
  code c = Data.Char.Base.toℕ c
    where import Data.Char.Base
  dropC0 : Str → Str
  dropC0 [] = []
  dropC0 (c ∷ cs) = if code c ≤ᵇ 32 then dropC0 cs else c ∷ cs
  alpha : _ → Bool
  alpha c = ((65 ≤ᵇ code c) ∧ (code c ≤ᵇ 90)) ∨ ((97 ≤ᵇ code c) ∧ (code c ≤ᵇ 122))
  digit : _ → Bool
  digit c = (48 ≤ᵇ code c) ∧ (code c ≤ᵇ 57)
  rest : Str → Bool
  rest [] = false
  rest (c ∷ cs) = if Url.is 58 c then true
                  else if alpha c ∨ digit c ∨ Url.is 43 c ∨ Url.is 45 c ∨ Url.is 46 c then rest cs
                  else false
  start : Str → Bool
  start [] = false
  start (c ∷ cs) = alpha c ∧ rest cs

-- A frame given a data: URL of a document (an iframe's or frame's src, an
-- object's data, an embed's src: round I, its images and fetches went to
-- their origins) has the document rewritten as a srcdoc is, the runtime
-- first, and is given a data: URL of the rewritten text (DataUrl.wrapped):
-- an opaque origin still. A document type as for a blob document (text/html),
-- its body rewritable (DataUrl.rewritable); anything else is given as is.
-- Its base is its own URL, against which nothing relative resolves: such
-- references stay as written, as directly. (Known: the frame reads the
-- rewritten data: URL as its location, as a blob document's.)
dataDocument : Str → Bool
dataDocument s with DataUrl.read s
... | just d  = blobDocument (DataUrl.head d) ∧ DataUrl.rewritable d
... | nothing = false


-- Of what kind a frame's data: document is: an HTML one (as above), an XML
-- one the browser renders (Disposition.isXmlType: SVG, XHTML, XML —
-- rewritten as XML, XmlDoc.rewriteXml, the XML bootstrap), or neither.
data DataDoc : Set where
  htmlDoc xmlDoc notDoc : DataDoc

dataDocKind : Str → DataDoc
dataDocKind s with DataUrl.read s
... | nothing = notDoc
... | just d  = if Data.Bool.Base.not (DataUrl.rewritable d) then notDoc
                else if blobDocument (DataUrl.head d) then htmlDoc
                else if Disposition.isXmlType (Disposition.essence (DataUrl.head d)) then xmlDoc
                else notDoc
  where import Data.Bool.Base

------------------------------------------------------------------------
-- The runtime a frame's window has, document by document (TS:
-- runtime/iframe-injection.ts frameRuntime, runtime/bootstrap.ts
-- adoptDocument). A frame's window keeps its realm when its initial
-- about:blank gives way to a document of the same origin — through the
-- proxy every proxied document is: the realm, its patched natives, and
-- the runtime a creator put there stay.
--
--   * Its initial about:blank, whatever URL the frame is on its way to
--     (pendingFrame): page code reaches it until that navigation commits
--     (it writes a script into it: Ruffle on freeasteroids.org; it runs
--     rewritten code there: `$rewriter is not defined` on nordstrom.com),
--     so it is given its creator's runtime and config. Until 2026-11-26 a
--     frame with a proxied src was given none: its script loaded from the
--     origin. So too a later about:blank / about:srcdoc it is given.
--   * A document of its own with a bootstrap of its own: the runtime in
--     place (a realm is patched once) reads that document's config — its
--     cookies, policies, referrer, credentials — and what is installed on
--     a document, not the realm, is installed on it.
--   * A document of its own under which none of its scripts runs (no
--     bootstrap, Csp noScriptsRun), or a same-origin sandboxed one
--     (inertFrame): no runtime of its own; if the window holds its
--     creator's, it is told the document's own URL (its config stays the
--     creator's: the document has none).

-- Whether the window, and its realm, is kept when a document replaces the
-- frame's initial about:blank (HTML "navigate", Window reuse; measured in
-- Chromium: frame-realm-reset-vs-chromium): only for a document of the
-- about:blank's own origin — its creator's. Directly, a document of
-- another origin gets a new Window, and whatever page code did to the
-- about:blank's realm is gone. Through the proxy every document is the
-- proxy's origin, so the browser keeps the Window: the runtime puts the
-- realm back as it was when it was given the runtime (its natives, its
-- prototypes, its global's properties) before the document's first script
-- runs (an anti-adblock bundle's `removeChild` on every frame it reached
-- ran inside Google's sodar frame on tigerdroppings.com and freep.com).
-- creator: the about:blank's origin; doc: the new document's (original).
realmKept : Str → Str → Bool
realmKept a b = eqStr a b

data FrameDoc : Set where
  pendingFrame : FrameDoc          -- its initial about:blank (on its way anywhere, or nowhere)
  blankLater   : FrameDoc          -- about:blank / about:srcdoc it was given after
  ownBooted    : FrameDoc          -- a document of its own, with its bootstrap
  ownBare      : FrameDoc          -- a document of its own where no script of its own runs
  inertSame    : FrameDoc          -- sandboxed without scripts, same origin (its parent scripts it)

data FrameRuntime : Set where
  noRuntime   : FrameRuntime
  creators    : FrameRuntime       -- the creator's runtime and config
  ownConfig   : FrameRuntime       -- the runtime in place, the document's own config
  creatorsOwnUrl : FrameRuntime    -- the creator's runtime and config, told the document's URL

-- held: the window already holds a runtime (a creator gave it one for an earlier document).
frameRuntime : Bool → FrameDoc → FrameRuntime
frameRuntime _     pendingFrame = creators
frameRuntime _     blankLater   = creators
frameRuntime _     ownBooted    = ownConfig
frameRuntime true  ownBare      = creatorsOwnUrl
frameRuntime false ownBare      = noRuntime
frameRuntime _     inertSame    = creatorsOwnUrl

private
  open import Relation.Binary.PropositionalEquality using (_≡_; refl)
  -- A frame on its way to a proxied URL, then its document: creator's, then its own.
  fr1 : frameRuntime false pendingFrame ≡ creators
  fr1 = refl
  fr2 : frameRuntime true ownBooted ≡ ownConfig
  fr2 = refl
  -- A frame whose document has no script of its own: never the creator's URL.
  fr3 : frameRuntime true ownBare ≡ creatorsOwnUrl
  fr3 = refl
  rk1 : realmKept (toList "https://www.tigerdroppings.com") (toList "https://ep2.adtrafficquality.google") ≡ false
  rk1 = refl
  rk2 : realmKept (toList "https://a.example") (toList "https://a.example") ≡ true
  rk2 = refl
  fr4 : frameRuntime false ownBare ≡ noRuntime
  fr4 = refl
