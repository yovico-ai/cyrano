{-# OPTIONS --safe #-}
-- Which attributes of which elements hold URLs, and how cyrano treats
-- each (both runtimes: the server for markup, the client for setAttribute,
-- IDL setters and getters, innerHTML).
--
--   oneUrl     the value is a URL the browser fetches or navigates to:
--              proxified.
--   urlList    a set of space-separated URLs, each fetched (a/area ping,
--              attributionsrc): each token proxified, the whitespace as
--              written (rewriteUrlList).
--   srcsetList a srcset (spec/Srcset.agda).
--   cssValue   an SVG presentation attribute that takes a <url> (clip-path,
--              cursor, fill, filter, marker-start/-mid/-end, mask, stroke),
--              on any SVG element: its value is CSS, rewritten as a style
--              attribute is (spec/Css.agda rewriteCss). Google Charts
--              writes clip-path="url(<page URL>#id)": directly a reference
--              into the document itself; proxied an external document,
--              fetched outside the proxy and never applied
--              (definitions.net, 2026-11-20). (The style attribute itself
--              is rewritten the same way, outside this table.)
--   reflected  never fetched, but its IDL getter resolves it as a URL
--              (q.cite, img.longDesc, img.lowsrc, object.codeBase): kept as
--              written; the runtime's getter resolves it as the page's
--              base would (the native one resolves against the proxy's).
--   handler    an event handler content attribute (onclick, onload, …):
--              its value is a function body the browser compiles, rewritten
--              by the JS rules as a body (R1–R17: its `location` read was
--              the proxy's — a Lijit sync frame's `onload="q(location,
--              document)"` on birdies.com built its script URL from the
--              proxy's host; Basis' `onload="window.location.href='…'"` on
--              guns.com navigated a written frame to the origin). Any
--              namespace's element; the name "on" and one or more ASCII
--              lowercase letters (the parser lowercases HTML attribute
--              names). Every name Chromium compiles is one; a name it does
--              not compile has its text rewritten all the same, read back
--              as written. Before every other kind (no URL attribute is so
--              named).
--   none       not a URL.
--
-- Elements by namespace and local name (lowercase; an SVG element's
-- feImage is "feimage"). In HTML, "image" is "img" (the parser renames it).
--
-- Besides the URLs (both runtimes, markup and setAttribute alike):
--   integrity    dropped (rewritten content cannot match a hash); the page
--                reads back what it wrote.
--   crossorigin  on an HTML element, use-credentials — a resource and its
--                preload keep one credentials mode (crossoriginValue) —
--                except a font preload or prefetch, kept as written to
--                match @font-face's anonymous fetch, and a fetch one, kept
--                to match the page's own fetch(), whose credentials mode
--                the runtime leaves (Spotify's locale JSON was fetched
--                twice).
--   sandbox      kept as written: a sandboxed frame is opaque through the
--                proxy as directly (allow-same-origin, once added, let the
--                parent read the frame's document, its messages come from
--                a real origin, its cookies work).
--
-- Checked against Chromium (attrs-vs-chromium): every pair Chromium
-- fetches from is oneUrl, urlList or srcsetList; every pair it does not is
-- none or reflected; every IDL property resolving a URL is on a pair that
-- is not none.
module Attrs where

open import Data.Bool.Base using (Bool; true; false; _∨_; _∧_; if_then_else_)
open import Data.List.Base using (List; []; _∷_; _++_; map; reverse)
open import Data.Maybe.Base using (Maybe; just; nothing)
open import Data.String.Base using (String; toList)
open import Data.Char.Base using (Char)
open import Data.Product.Base using (_×_; _,_; proj₁; proj₂)

open import Url

data Ns : Set where
  htmlNs svgNs : Ns

data AttrKind : Set where
  oneUrl urlList srcsetList cssValue reflected handler animUrls none : AttrKind

kindName : AttrKind → Str
kindName oneUrl     = toList "url"
kindName urlList    = toList "urllist"
kindName srcsetList = toList "srcset"
kindName cssValue   = toList "css"
kindName reflected  = toList "reflected"
kindName handler    = toList "handler"
kindName animUrls   = toList "animurls"
kindName none       = toList "none"

inS : Str → List Str → Bool
inS x []       = false
inS x (y ∷ ys) = eqStr x y ∨ inS x ys

strs : List String → List Str
strs = map toList

htmlKind : Str → Str → AttrKind
htmlKind t a =
  if inS a (strs ("src" ∷ [])) ∧′ inS t (strs ("audio" ∷ "embed" ∷ "frame" ∷ "iframe" ∷ "img" ∷ "input" ∷ "script" ∷ "source" ∷ "track" ∷ "video" ∷ []))
  then oneUrl
  else if eqStr a (toList "href") ∧′ inS t (strs ("a" ∷ "area" ∷ "base" ∷ "link" ∷ []))
  then oneUrl
  else if eqStr a (toList "action") ∧′ eqStr t (toList "form") then oneUrl
  else if eqStr a (toList "formaction") ∧′ inS t (strs ("button" ∷ "input" ∷ [])) then oneUrl
  else if eqStr a (toList "data") ∧′ eqStr t (toList "object") then oneUrl
  else if eqStr a (toList "poster") ∧′ eqStr t (toList "video") then oneUrl
  else if eqStr a (toList "background") ∧′ inS t (strs ("body" ∷ "table" ∷ "tbody" ∷ "td" ∷ "tfoot" ∷ "th" ∷ "thead" ∷ "tr" ∷ []))
  then oneUrl
  else if eqStr a (toList "ping") ∧′ inS t (strs ("a" ∷ "area" ∷ [])) then urlList
  else if eqStr a (toList "attributionsrc") ∧′ inS t (strs ("a" ∷ "area" ∷ "img" ∷ "script" ∷ [])) then urlList
  else if eqStr a (toList "srcset") ∧′ inS t (strs ("img" ∷ "source" ∷ [])) then srcsetList
  else if eqStr a (toList "imagesrcset") ∧′ eqStr t (toList "link") then srcsetList
  else if eqStr a (toList "cite") ∧′ inS t (strs ("blockquote" ∷ "del" ∷ "ins" ∷ "q" ∷ [])) then reflected
  else if eqStr a (toList "longdesc") ∧′ inS t (strs ("frame" ∷ "iframe" ∷ "img" ∷ [])) then reflected
  else if eqStr a (toList "lowsrc") ∧′ eqStr t (toList "img") then reflected
  else if eqStr a (toList "codebase") ∧′ eqStr t (toList "object") then reflected
  else none
  where
  _∧′_ : Bool → Bool → Bool
  true  ∧′ b = b
  false ∧′ _ = false

svgKind : Str → Str → AttrKind
svgKind t a =
  if (eqStr a (toList "href") ∨ eqStr a (toList "xlink:href")) ∧′ inS t (strs ("a" ∷ "feimage" ∷ "image" ∷ "script" ∷ "use" ∷ []))
  then oneUrl
  else if inS a (strs ("clip-path" ∷ "cursor" ∷ "fill" ∷ "filter" ∷ "marker-start" ∷ "marker-mid" ∷ "marker-end" ∷ "mask" ∷ "stroke" ∷ []))
  then cssValue
  else none
  where
  _∧′_ : Bool → Bool → Bool
  true  ∧′ b = b
  false ∧′ _ = false

-- "on" then one or more of a–z.
isHandler : Str → Bool
isHandler ('o' ∷ 'n' ∷ c ∷ cs) = lower c ∧ all′ cs
  where
  lower : Char → Bool
  lower x = within 97 122 x
  all′ : Str → Bool
  all′ []       = true
  all′ (y ∷ ys) = lower y ∧ all′ ys
isHandler _ = false

attrKind : Ns → Str → Str → AttrKind
attrKind n t a with isHandler a
... | true = handler
attrKind htmlNs t a | false = htmlKind (if eqStr t (toList "image") then toList "img" else t) a
attrKind svgNs  t a | false = svgKind t a

------------------------------------------------------------------------
-- SVG animation (SMIL; round H probe, measured in Chromium): a <set> or
-- <animate> gives the attribute its attributeName names the values of its
-- to, from, by and values (a ';'-separated list), and Chromium loads them
-- as it loads that attribute: href / xlink:href (an <image>'s, a <use>'s),
-- and the presentation attributes that take a <url> (clip-path, cursor,
-- filter, mask — CSS). So their kind is the animated attribute's: a URL
-- (values: animUrls, each item a URL), CSS (a values list is CSS text with
-- ';' between: rewritten as one); any other attribute's values stay. The
-- target element is not looked at (an <a>'s href, which loads nothing, is
-- rewritten too and reads back as written).

animated : Str → Str → Bool
animated t a = inS t (strs ("set" ∷ "animate" ∷ [])) ∧ inS a (strs ("to" ∷ "from" ∷ "by" ∷ "values" ∷ []))

animKind : Str → Maybe Str → AttrKind
animKind a nothing   = none
animKind a (just an) =
  if eqStr an (toList "href") ∨ eqStr an (toList "xlink:href")
  then (if eqStr a (toList "values") then animUrls else oneUrl)
  else if inS an (strs ("clip-path" ∷ "cursor" ∷ "fill" ∷ "filter" ∷ "marker-start" ∷ "marker-mid" ∷ "marker-end" ∷ "mask" ∷ "stroke" ∷ []))
  then cssValue
  else none

-- The kind of an attribute of an element whose attributeName is `an`
-- (nothing: it has none).
attrKindIn : Ns → Str → Str → Maybe Str → AttrKind
attrKindIn svgNs t a an = if animated t a then animKind a an else attrKind svgNs t a
attrKindIn htmlNs t a _ = attrKind htmlNs t a

-- A values list of URLs: items separated by ';', each one's URL rewritten,
-- the whitespace around it kept as written (an empty item stays).
isAnimWS : Char → Bool
isAnimWS c = is 9 c ∨ is 10 c ∨ is 12 c ∨ is 13 c ∨ is 32 c

rewriteAnimUrls : (Str → Maybe Str) → Str → Str
rewriteAnimUrls rw s = joinSemi (map item (splitOn (is 59) s))
  where
  dropWS : Str → Str × Str   -- leading whitespace, the rest
  dropWS [] = [] , []
  dropWS (c ∷ cs) = if isAnimWS c then (let r = dropWS cs in (c ∷ proj₁ r) , proj₂ r) else [] , c ∷ cs
  item : Str → Str
  item x with dropWS x
  ... | (lead , rest) with dropWS (reverse rest)
  ...   | (trailR , coreR) with reverse coreR
  ...     | [] = x
  ...     | core with rw core
  ...       | just u  = lead ++ u ++ reverse trailR
  ...       | nothing = x
  joinSemi : List Str → Str
  joinSemi []       = []
  joinSemi (y ∷ []) = y
  joinSemi (y ∷ ys) = y ++ ';' ∷ joinSemi ys

------------------------------------------------------------------------
-- A URL list: tokens separated by ASCII whitespace (HTML "split a string
-- on ASCII whitespace"); each token rewritten, the separators kept.

isHtmlWS : Char → Bool
isHtmlWS c = is 9 c ∨ is 10 c ∨ is 12 c ∨ is 13 c ∨ is 32 c

rewriteUrlList : (Str → Maybe Str) → Str → Str
rewriteUrlList rw s = go s []
  where
  flush : Str → Str
  flush [] = []
  flush tok with rw tok
  ... | just u  = u
  ... | nothing = tok

  -- acc: the current token, reversed
  go : Str → Str → Str
  go [] acc = flush (reverse acc)
  go (c ∷ cs) acc =
    if isHtmlWS c then flush (reverse acc) ++ c ∷ go cs [] else go cs (c ∷ acc)

------------------------------------------------------------------------
-- What an attribute's URL is requested for, when it is a script or a
-- stylesheet (spec/Containment.agda Dest): the proxified URL is marked
-- so, and the proxy rewrites the response as such whatever its
-- Content-Type (spec/Disposition.agda).
--
--   <script src>, an SVG script's href / xlink:href          → script
--   <link href> whose rel has stylesheet                     → style
--   <link href> whose rel has modulepreload                  → script
--   <link href> whose rel has preload or prefetch, as=script → script
--                                                  as=style  → style
-- rel: the link types (ASCII-lowercased, as split); as: its as
-- (ASCII-lowercased; nothing: absent).

open import Containment using (Dest; destScript; destStyle; destFrame; destImageSet; destCred; destScriptCred; destStyleCred)

hasRel : String → List Str → Bool
hasRel r []       = false
hasRel r (x ∷ xs) = eqStr x (toList r) ∨ hasRel r xs

urlDest : Ns → Str → Str → List Str → Maybe Str → Maybe Dest
urlDest svgNs t a _ _ =
  if eqStr t (toList "script") ∧′ (eqStr a (toList "href") ∨ eqStr a (toList "xlink:href")) then just destScript else nothing
  where
  _∧′_ : Bool → Bool → Bool
  true  ∧′ b = b
  false ∧′ _ = false
urlDest htmlNs t a rel as =
  if eqStr t (toList "script") ∧′ eqStr a (toList "src") then just destScript
  else if eqStr t (toList "link") ∧′ eqStr a (toList "href") then linkDest
  -- An image a srcset offers (MixedContent: blocked where src is upgraded).
  else if eqStr a (toList "srcset") ∧′ (eqStr t (toList "img") ∨ eqStr t (toList "source")) then just destImageSet
  else if eqStr a (toList "imagesrcset") ∧′ eqStr t (toList "link") then just destImageSet
  -- The document a frame is given by the document that holds it.
  else if eqStr a (toList "src") ∧′ (eqStr t (toList "iframe") ∨ eqStr t (toList "frame") ∨ eqStr t (toList "embed")) then just destFrame
  else if eqStr t (toList "object") ∧′ eqStr a (toList "data") then just destFrame
  else nothing
  where
  _∧′_ : Bool → Bool → Bool
  true  ∧′ b = b
  false ∧′ _ = false
  asIs′ : Maybe Str → String → Bool
  asIs′ (just x) v = eqStr x (toList v)
  asIs′ nothing  v = false
  asIs : String → Bool
  asIs v = asIs′ as v
  linkDest : Maybe Dest
  linkDest =
    if hasRel "stylesheet" rel then just destStyle
    else if hasRel "modulepreload" rel then just destScript
    else if hasRel "preload" rel ∨ hasRel "prefetch" rel then
      (if asIs "script" then just destScript else if asIs "style" then just destStyle else nothing)
    else nothing

------------------------------------------------------------------------
-- crossorigin, as written by the runtimes (nothing: left as written).
-- html: an HTML element; rel, as: its attributes (ASCII case aside).

crossoriginValue : Bool → Str → Str → Str → Maybe Str
crossoriginValue html tag rel as =
  if not html then nothing
  else if eqStr tag (toList "link") ∧ (eqStr r (toList "preload") ∨ eqStr r (toList "prefetch")) ∧ (eqStr a (toList "font") ∨ eqStr a (toList "fetch")) then nothing
  else just (toList "use-credentials")
  where
  open import Data.Bool.Base using (not; _∧_)
  r a : Str
  r = map lowerAscii rel
  a = map lowerAscii as

-- The destination of an element whose crossorigin is use-credentials (as
-- the page wrote it): its credentialed form (Containment destCred …) — a
-- script's, a stylesheet's, or none other's; a frame's or a srcset's is
-- no CORS request and stays.
credDest : Bool → Maybe Dest → Maybe Dest
credDest false d                  = d
credDest true  nothing            = just destCred
credDest true  (just destScript)  = just destScriptCred
credDest true  (just destStyle)   = just destStyleCred
credDest true  d                  = d

------------------------------------------------------------------------
-- A data: URL an element's URL attribute holds (spec/DataUrl.agda): its
-- text is code the rewriter never saw, read as the browser reads it and
-- given back as a data: URL of the rewritten text — by what it is
-- requested for: a script's as JavaScript, a stylesheet's (a link's, a
-- style preload's, an @import's) as CSS, in which a reference naming its
-- scheme is proxified (a data: one again so) and a relative one stays as
-- written (a script's resolves against nothing; a stylesheet's against the
-- document's base — measured in Chromium — which the browser holds
-- proxied: through the proxy either way). Anything else keeps its
-- data: URL (images, media: they load nothing). A stylesheet given so
-- loaded its @font-face sources and @import from their origins
-- (business.facebook.com's fonts, betpawa.ug's Google Fonts, 2026-11-30).

data DataText : Set where
  jsText cssText : DataText

dataText : Maybe Dest → Maybe DataText
dataText (just destScript)     = just jsText
dataText (just destScriptCred) = just jsText
dataText (just destStyle)      = just cssText
dataText (just destStyleCred)  = just cssText
dataText _                     = nothing

dataTextName : Maybe DataText → Str
dataTextName (just jsText)  = toList "js"
dataTextName (just cssText) = toList "css"
dataTextName nothing        = toList "-"
