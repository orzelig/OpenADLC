# 0112. A late delivery is judged against the newest one the bridge recorded

- **Status:** accepted
- **Date:** 2026-12-18

## Context

A redelivery carries its payload exactly as GitHub first built it. On v0.1.48,
64 redeliveries arrived at once, hours or days old (#449). Three were wrongly
applied:

- An old request for changes on merged #446 said `state: open`. It reached
  `SendBack.reviewRound`, found no lease, and `nobodyToSendTo` commented on
  the merged pull request, added `needs-human` and recorded `review.stalled`.
- An old `issues.labeled` for #438 said `state: open` with `adlc:review`. The
  closed-issue guard in `onIssueChanged` never ran, and the label was read as
  a crew account's backward move: the card went from Done back to Review.
- Old label deliveries for #443 were stored as its row's labels.

None of this can be judged from the payload alone. The bridge already keeps
every delivery it received: `receive` stores the whole payload in `events`
(`source = 'github'`) before it dispatches, for `OPENADLC_EVENT_RETENTION_DAYS`
(30 by default). GitHub keeps deliveries for three days, so a redelivery is
younger than the bridge's own record.

## Decision

- `Webhooks.receive` asks `stale` after access and attribution and before
  `dispatch`. It reads the newest other delivery recorded about the same
  issue or pull request (`newestGithubDeliveryAbout`,
  `packages/db/src/store/audit.ts`). It matches the repository by
  `repository.id` (ADR 0104), looks back to the delivery's own timestamp less
  ten minutes of clock slack, and leaves the delivery's own row out.
- An `issues.labeled` or `issues.unlabeled` whose `issue.updated_at` is
  strictly earlier than the newest `issue.updated_at` recorded (from `issues.*`
  or `issue_comment.*`) is skipped. Equal is the same delivery again, which is
  handled as before: GitHub's clock has one-second resolution, and that path
  is idempotent.
- Any `pull_request_review` on a pull request is skipped when the payload says
  it is closed, or when the newest record says it is closed and is not older
  than the payload's `pull_request.updated_at`. A closed record older than an
  open payload means it was reopened, and the review is applied.
- A skip writes one log line naming the delivery, the event, `repo#number`
  and why, and marks the event processed. It posts nothing, audits nothing,
  sets no gate and moves no card.
- The check fails open. No timestamp, no repository id, nothing recorded or a
  read that throws all mean the delivery is handled as before.
- The retention setting bounds it. Set below three days, a redelivery can be
  older than the record it needs, and it is handled as before.

## What this rules out

- **A high-water column (`issues.github_updated_at`).** It needs a migration
  and a writer on every path that stores the row, and it covers only issues
  the board has a row for. A person's pull request, such as a revert, has
  none, and that is where `nobodyToSendTo` comments.
- **Comparing with `issues.updated_at`.** That column is the bridge's clock at
  its last write, and the bridge writes the row for reasons of its own
  (`pr_changed_paths`, `pr_number`). A person's current label delivery,
  arriving a second after such a write, would be skipped.
- **Asking GitHub live for each delivery.** It adds a call on the hot path,
  and an outcome to handle when that call fails.
- **Judging other events.** `issues.edited`, `pull_request.*`, comments,
  checks and pushes are unchanged; `synchronize` has its own take-up rule
  (ADR 0110). Widening the check is its own change.
- **Changing `send-back.ts`.** The stale review is stopped before `onReview`;
  the stall path's other callers are not deliveries.

## What would make this worth revisiting

- A late delivery of another kind doing harm, which would widen the check.
- GitHub keeping deliveries longer than the bridge keeps its records, or the
  retention setting commonly set below three days.
- Deliveries ceasing to carry a usable `updated_at`.
