# 0111. A GitHub number past 2^53 is read as its digits

- **Status:** accepted
- **Date:** 2026-12-17

## Context

GitHub's webhook delivery ids are about 3.86e18, past `Number.MAX_SAFE_INTEGER`
(about 9.007e15). The bridge's app client (`asApp`,
`apps/bridge/src/invitation-service.ts`) read GitHub's answers with
`JSON.parse`, which rounds such an integer to the nearest double. By the time
`app-hook.ts` saw a delivery, its id already ended in "00". The bridge then asked
GitHub to redeliver deliveries that did not exist. On v0.1.47 all 48 of its
redeliveries at start came back 404 (#443, #447). The digits are gone after the
parse, so the fix has to be made where the text is parsed.

## Decision

- The app's client parses GitHub's answers with `parseGitHubJson`
  (`packages/github/src/exact-json.ts`). That is `JSON.parse` with a reviver that
  reads the value's source text (`context.source`, which Node 22 gives a
  reviver). An integer that is not a safe integer arrives as its decimal digits,
  a string. Every other value is what `JSON.parse` returns.
- A webhook delivery id is held as a decimal string from end to end:
  `RefusedRedelivery.id`, `RedeliveryPass.asked`, the POST path and the log
  line. A safe integer is turned into its digits.
- An id that reached OpenADLC rounded (a number that is not a safe integer) is
  never posted. The pass puts it in `refused` with status 0, so the window holds
  and the log says why. `redeliverLatestFailure` asks for nothing.

This extends ADR 0104's convention, where a repository id is kept as a decimal
string, to delivery ids.

## What this rules out

- **Quoting large ids with a regex before `JSON.parse`.** The regex would also
  match inside a string value and change it, and it is a second parser to
  maintain. The reviver uses the parser's own idea of what a number is.
- **A raw-text read on `AppApi`, parsed only for the deliveries list.** That
  changes an interface the bridge, the CLI and every test fake implement. Every
  other app read would still round without a sign.
- **Numbers everywhere, compared as BigInt.** The digits are already lost
  before any reader could convert them.
- **Dropping a delivery whose id was rounded.** A dropped delivery lets the
  window move past it, which is the silent loss #445 fixed.

## What would make this worth revisiting

- A Node runtime whose `JSON.parse` stops giving a reviver its source. Large ids
  would then arrive rounded again, and be refused rather than asked for.
- Another GitHub id that OpenADLC sends back in a path passing 2^53. Today
  workflow-run, comment, review, invitation, installation and signing-key ids
  are all far below it. The users' `GitHubClient` and the CLI's app client
  still use `JSON.parse`.
