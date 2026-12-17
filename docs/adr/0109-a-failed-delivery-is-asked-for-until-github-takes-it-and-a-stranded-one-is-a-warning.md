# 0109. A failed delivery is asked for until GitHub takes it, and a stranded one is a warning

- **Status:** accepted
- **Date:** 2026-12-17

## Context

On a local install (v0.1.46), the tunnel was down from 12-15 to 12-17. A push,
a `pull_request.synchronize`, an `issue_comment.created` and an
`issues.labeled` delivery all got 502. None was sent again after the repoint,
a reconcile or a restart. The log said nothing, and the webhook check stayed
green while GitHub's newest delivery showed the failed 502. A lost push leaves
a pull request unreviewed, and nothing on the board says so.

GitHub does not retry a failed delivery by itself. The bridge asks it to
(`redeliverFailedSince`, `Scheduler.redeliverFailed`), and four things in that
path lost a delivery without a word:

1. A refused ask was swallowed (`catch { continue; }`), and the pass still
   moved `redeliveredThrough` to its start. No later pass read that delivery
   again.
2. The cap of three redeliveries counted every attempt marked `redelivery`.
   While the tunnel was down, each reconcile's ask went to the dead address,
   got a 502, and was listed as a redelivery. At the restart, each failed
   delivery had used up its three without reaching the bridge once, and was
   skipped as capped. The cap exists for a delivery the bridge keeps
   answering with a 500.
3. The first pass after a start read back only to the last delivery the
   bridge took. A failure older than one delivery that went through, after a
   repoint and before a restart, was outside its window.
4. A person's repoint from the webhook step ran no pass. Only the watch's
   revive did, so what failed waited for the next reconcile.

## Decision

- **Only a redelivery the bridge answered counts toward `MAX_REDELIVERIES`**:
  one with a status of 500 or 501. One with no answer or 502 and up never
  reached it (`unreached`, now one predicate in
  `packages/github/src/app-hook.ts` shared with the webhook status).
- **A refused ask is reported, and holds the window.** `redeliverFailedSince`
  returns `{ asked, refused }`. Each refusal names the delivery's id, event,
  action, time, GitHub's HTTP status (0 for no answer) and its message.
  `Scheduler.redeliverFailed` logs
  `GitHub refused to redeliver <event>.<action> delivery <id> from <time>: <status> <message>; asked again at the next pass`
  and sets `redeliveredThrough` to the earliest refused delivery, so the next
  pass reads it and asks again. Asking stops when GitHub accepts, the bridge
  has answered three redeliveries, or the delivery ages past GitHub's three
  days.
- **The first pass after a start, and the pass after a repoint, read GitHub's
  whole three days.** The fallback to the bridge's last delivery is gone.
  Grouping by guid means nothing that went through is asked for twice.
- **Every repoint runs a pass.** The watch's `afterRevival` already did;
  `WebhookSetup.configure()` now runs `useAfterPoint` once GitHub has taken
  the address and the secret is stored.
- **A stranded newest delivery is a warning.** `WebhookStatus.stranded` is
  GitHub's newest delivery when it failed (0 or 5xx) and is not `unreached`
  at the address GitHub has now. The `webhook` check returns a warning,
  "A delivery GitHub could not make was not sent again", naming its event,
  action, time and status, unless the bridge took a delivery after it. It
  clears once a later attempt or delivery goes through. A newest delivery to
  this address that never arrived keeps its blocking card.

## What this rules out

- **Pausing passes while the watch knows the address is down.** With the cap
  counting only answered redeliveries, asking during an outage costs some API
  calls and loses nothing. Skipping those passes would tie the scheduler to
  the watch's state.
- **Keeping the window in the database across restarts.** Reading the full
  three days once at start does the same job with no table, for a few pages
  of GET.
- **A card for every stranded delivery, not only the newest.** The card says
  whether the newest event is outstanding. The log names every refusal.
- **A blocking card for a stranded delivery.** The address works, and only
  the one event is outstanding. As in 0107, a check that knows more than "no
  answer" says so with a warning.

## What would make this worth revisiting

GitHub starting to retry failed deliveries itself, or the bridge answering its
own failures with a status above 501, which would make the `unreached`
predicate count the bridge's answers as dead addresses.
