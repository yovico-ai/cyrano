{-# OPTIONS --safe #-}
------------------------------------------------------------------------
-- Ads off: a session setting (the toolbar's "ads" control) under which
-- the proxy answers ad auctions itself, as an auction answers when nothing
-- sold. Off by default: then every request goes as directly
-- (`offPassesAll`), the engine's promise unchanged.
--
-- Why at the auction, not by URL: an ad blocker refuses requests by URL
-- pattern and hides elements, and ad-block detectors look for exactly
-- that — decoy elements hidden, decoy requests failing, the ad library
-- missing (Admiral on foxnews.com: flags 512 and 8192). Here nothing is
-- refused and nothing hidden: the libraries and decoys load, the page's
-- slots are told "unfilled", which is what unsold inventory looks like
-- on every site, every day.
--
-- Unfilled, not filled with a blank creative (yet): a filled slot makes
-- the ad library report the impression the ad server sends with it, and
-- the advertiser would be billed for an ad nobody saw. Filling waits on
-- those fields being taken out, verified.
--
-- The auctions answered:
--   * Google Ad Manager's ad request (GPT): securepubads.g.doubleclick.net
--     or pubads.g.doubleclick.net, path /gampad/ads — the response kept,
--     each slot's header made empty (no size, the empty flag) and its
--     creative dropped (Go adsoff.go: gamUnfilled);
--   * Prebid Server's auction (path /openrtb2/auction, any host) and
--     Amazon's TAM bid request (aax.amazon-adsystem.com, /e/dtb/bid) are
--     known, and go as directly for now: where Ad Manager serves the page
--     (header bidding's usual setup) a winning bid reaches the page only as
--     an Ad Manager line item, so an unfilled Ad Manager slot shows none of
--     them either; answering them "no bids" waits on an answer that passes
--     the page's CORS check (they are cross-origin requests) — a failed
--     request is what a detector looks for.
-- Everything else goes as directly, ads on or off.
------------------------------------------------------------------------
module AdsOff where

open import Data.Bool.Base using (Bool; true; false; _∧_; _∨_; if_then_else_)
open import Data.List.Base using (List; []; _∷_)
open import Data.String.Base using (toList)
open import Relation.Binary.PropositionalEquality using (_≡_; refl)

open import Data.Char.Base using (toℕ)
open import Data.Nat.Base using (_≡ᵇ_)

open import Url using (Str; eqStr)

-- p is a prefix of s.
prefixOf : Str → Str → Bool
prefixOf []       _        = true
prefixOf (_ ∷ _)  []       = false
prefixOf (a ∷ p)  (b ∷ s)  = (toℕ a ≡ᵇ toℕ b) ∧ prefixOf p s

data AdKind : Set where
  gamAds prebidServer tamBid notAnAd : AdKind

-- host (lowercase), path (without query).
kindOf : Str → Str → AdKind
kindOf host path =
  if (eqStr host (toList "securepubads.g.doubleclick.net") ∨ eqStr host (toList "pubads.g.doubleclick.net"))
     ∧ eqStr path (toList "/gampad/ads")
  then gamAds
  else if eqStr path (toList "/openrtb2/auction") then prebidServer
  else if eqStr host (toList "aax.amazon-adsystem.com") ∧ prefixOf (toList "/e/dtb/bid") path then tamBid
  else notAnAd

data Action : Set where
  asDirect      : Action -- sent, answered as the origin answers
  slotsUnfilled : Action -- sent; each slot's header made empty, creatives dropped

-- adsOff: the session's setting.
action : Bool → AdKind → Action
action false _            = asDirect
action true  gamAds       = slotsUnfilled
action true  prebidServer = asDirect
action true  tamBid       = asDirect
action true  notAnAd      = asDirect

-- With the setting off (the default) nothing changes.
offPassesAll : ∀ k → action false k ≡ asDirect
offPassesAll _ = refl

-- A request that is not an auction goes as directly either way.
notAdPasses : ∀ on → action on notAnAd ≡ asDirect
notAdPasses false = refl
notAdPasses true  = refl
