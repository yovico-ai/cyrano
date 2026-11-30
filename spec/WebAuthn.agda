{-# OPTIONS --safe #-}
------------------------------------------------------------------------
-- WebAuthn (passkeys) through the proxy (2026-11-30). Every proxied site
-- is the proxy's origin to the browser, so no WebAuthn call can be made
-- for the site: one naming the site's RP ID (facebook.com) is not a
-- registrable suffix of the proxy's host, and Chrome then fetches
-- https://<rp>/.well-known/webauthn itself — outside the proxy, telling
-- the site the proxy's origin — and refuses with a SecurityError
-- (m.facebook.com's conditional sign-in logged it through ErrorUtils);
-- one naming none would make or use a passkey of the proxy's host, which
-- every proxied site shares. (CLAUDE.md: passkeys cannot work by design.)
--
-- Such a call is answered as Chrome answers a user with no passkey for
-- the site, by the runtime, and the browser is never asked:
--   get, conditional mediation  pending until its signal aborts (then
--                               rejected with the signal's reason) —
--                               measured: Chrome's autofill request
--                               waits for the user;
--   get / create otherwise      NotAllowedError, as when the user
--                               dismisses Chrome's dialog (its message is
--                               the same whatever the cause, by design);
--   the Signal API              (signalUnknownCredential,
--                               signalAllAcceptedCredentials,
--                               signalCurrentUserDetails) resolves with
--                               nothing: there is nothing to update;
--   anything else               the browser's (no publicKey member: a
--                               password or federated credential;
--                               isConditionalMediationAvailable and the
--                               other capability queries ask no one).
------------------------------------------------------------------------

module WebAuthn where

open import Data.Bool.Base using (Bool; true; false; if_then_else_)
open import Data.List.Base using (List)
open import Data.Char.Base using (Char)
open import Data.String.Base using (toList)

open import Url using (Str; eqLower)

data Answer : Set where
  native pendingUntilAbort notAllowed nothingToDo : Answer

answerName : Answer → Str
answerName native            = toList "native"
answerName pendingUntilAbort = toList "pending"
answerName notAllowed        = toList "notallowed"
answerName nothingToDo       = toList "nothing"

-- method: "get", "create", or a Signal API method's name; publicKey:
-- whether the options name one; mediation as the page gave it.
answer : Str → Bool → Str → Answer
answer m pk med =
  if eqLower m (toList "signalunknowncredential") then nothingToDo
  else if eqLower m (toList "signalallacceptedcredentials") then nothingToDo
  else if eqLower m (toList "signalcurrentuserdetails") then nothingToDo
  else if pk then
    (if eqLower m (toList "get") then (if eqLower med (toList "conditional") then pendingUntilAbort else notAllowed)
     else if eqLower m (toList "create") then notAllowed
     else native)
  else native

private
  open import Relation.Binary.PropositionalEquality using (_≡_; refl)

  -- m.facebook.com's sign-in: an autofill request waits
  ex1 : answer (toList "get") true (toList "conditional") ≡ pendingUntilAbort
  ex1 = refl
  ex2 : answer (toList "get") true (toList "optional") ≡ notAllowed
  ex2 = refl
  ex3 : answer (toList "create") true (toList "") ≡ notAllowed
  ex3 = refl
  -- a password credential is the browser's
  ex4 : answer (toList "get") false (toList "conditional") ≡ native
  ex4 = refl
  ex5 : answer (toList "signalUnknownCredential") false (toList "") ≡ nothingToDo
  ex5 = refl
