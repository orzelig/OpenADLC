# 0110. A push with no delivery is taken up by the gate sweep

- **Status:** accepted
- **Date:** 2026-12-17

Amends 0077, which covered only a pull request's first round.

## Context

#442's head 7195638 went twelve hours with no review. Its
`pull_request.synchronize` never arrived. The gate sweep
(`Scheduler.settleGates`) said "review gate is pending (waiting on
second-reviewer, security-reviewer)" every pass and asked neither seat.

`openMissingReviews` (`apps/bridge/src/task-service.ts`) does not ask whether
a seat reviewed this head. It asks whether the seat had a task since the
newest `review.round_opened`, and only the `synchronize` handler records a
round on a new head. With the delivery lost, the newest round was still on the
old head, so each seat's task there counted as asked. `reviewStanding`, which
compares heads and diffs, kept waiting on them.

A push does much more than record the round. It cancels the old head's host
check and compares the diff against the base. It classifies a conflict
resolution round's push, notices a stacked update or the merge line's own
update, and dismisses stale approvals. It also checks for a forbidden push,
holds a crew head with no local CI pass, holds a conflicting head, and opens
the seats. A repair has to do all of that, or it opens a round that the
delivery would have held or refused.

The forbidden-push check and the local-CI hold both read the delivery's
`sender`. The sender is who pushed, the one fact about a push the pusher
cannot choose. The commits' authors are typed by whoever commits.

## Decision

**A head is taken up once.** The `synchronize` handling runs under the pull
request's round lock (`firstRoundLock`, the same lock 0077's first round takes)
in `takeUpPush`, held until the handling is done. Inside the lock:

- A push to the head that is already the last head taken up (below) is not
  handled again. It is the newest record that counts, not any record of the
  sha: a branch moved from A to B and back to A is a push to A again, and B's
  round dismissed A's approvals, so it is handled like any other push.
- Otherwise the handling runs as before. On any way out of it that does not
  throw, `review.head_taken_up {subjectRef, sha, before, by?}` is recorded,
  whatever the handling decided: approvals stand, stacked update, forbidden
  push, `updatedFirst`, local-CI hold, conflict hold, or round opened.
- A handling that threw records nothing, and the next sweep tries again.

A delivery whose lock or reads fail goes on without them, as 0077's opening
does. The sweep throws instead. A redelivered `synchronize` for a head that was
already taken up now does nothing. Before, it recorded a second round, which
moved where the seats' tasks counted from. A late redelivery of an older head's
push, after a newer head was taken up, is handled again, as every
`synchronize` was before: it errs to a round, and the sweep then takes up the
real head from it.

**The gate sweep synthesizes the `synchronize` that never came**
(`Webhooks.pushUnheard`, wired through `Scheduler.useUnheardPushes`). It is
called for each pull request the sweep would settle, before `reviewStanding`:

- **The last head taken up** is the sha on the newest of `review.round_opened`,
  `review.head_taken_up` and `conflict.resolved` (its `to`) for the pull
  request, by when each was recorded and then by row id.
  - With none recorded, there is nothing to take up: a first round is
    `reviewUnheard`'s.
  - A head that is the newest of the three already counts as taken up. This
    covers pull requests from before this change.
- **While a builder holds the pull request, the sweep waits.** That is a queued
  or running implement or patch task, or one paused within 0051's hold
  (`builderOn`). Nothing is read or written. Its pushes arrive as deliveries,
  and the head it leaves is taken up once it ends.
- **The pusher is read from GitHub's repository activity**
  (`GitHubClient.listBranchPushes`, `GET /repos/{repo}/activity` for the
  branch, metadata read only). The sweep walks each push's `before` back from
  the head to the last head taken up.
  - If any push on that chain was made by an account that never authors, that
    account is the `sender`, so `FORBIDDEN_PUSH` still holds for it.
  - Otherwise the newest push's actor is the `sender`.
  - The merge line's own update still passes through `pushedByLine`.
  - When the chain cannot be read, does not connect, or names no actor, the
    sweep sets `review-gate` pending on the head with "who pushed it could not
    be read" and asks again on its next pass. A chain that was read and does
    not connect says "GitHub's activity does not reach back to" the last head
    taken up: the activity lists only the newest hundred entries, and more
    pushes than that wait until a person looks.
- **`before` is the last head taken up**, not GitHub's previous head. With
  several pushes lost, the new diff is compared with the one the round's
  approvals are on. If GitHub no longer has that head, its fingerprint is
  null, which reads as changed: a full round, the safe side.
- **Taken up, the sweep logs it and audits it.** It logs `taken up as its
  push` with the last head and the pusher, and audits `review.push_unheard`.
  The pull request is left for the next pass to settle on its new round. So is
  one the sweep waits on. If the hook throws, the pull request is settled as
  before, and the action line says why.

## What this rules out

- **Keying on the `review-gate` status, as `reviewUnheard` does.** The sweep
  sets `review-gate` on every head it settles, so after one pass every head
  "has" one.
- **Leaving the pusher unknown, or taking the pull request's author.** Either
  would let a reviewer's push made while the tunnel was down skip
  `FORBIDDEN_PUSH`, with only the forgeable commit author left to check.
- **Making `openMissingReviews` compare each task's head and diff.** Tasks do
  not record the head they reviewed. Even with that, it would open the seats
  but skip the dismissals, the conflict round and the lead's re-check that a
  push gets.
- **Moving this into the reconciler.** The gate sweep already reads every open
  pull request it settles on each pass. The reconciler keeps first rounds.
- **A new code path for the repair.** The sweep runs the same `onPullRequest`
  handler a delivery does. No synchronize logic is copied.

## What would make this worth revisiting

- GitHub guaranteeing delivery after an outage, which would make the repair
  unnecessary.
- Review tasks recording the head and diff they reviewed, which would let a
  seat's "asked" be judged without a round.
- The repository activity API going away or needing a permission the
  automation account does not hold.
