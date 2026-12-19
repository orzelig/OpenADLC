# 0115. A usage limit that names a model family holds only that family

- **Status:** accepted
- **Date:** 2026-12-19

## Context

ADR 0096 made a model account's usage limit the health row
`model-limit:<accountId>`. It holds every seat on the account, and the row is
cleared by a passing check of the account. That check is a one-line prompt to
the provider's small model (`claude-haiku-4-5` for Anthropic).

On 2026-12-18 a Fable seat ended on "You've hit your org's monthly spend limit
· your Fable limit resets Dec 23". Only Fable was at its limit, but:

- the hold covered the account's Opus seats too, which worked;
- the Haiku check answered, which cleared the hold;
- the held Fable task started, ran into the same limit, and raised the hold
  again, every 20 minutes (#455).

## Decision

Amends 0096.

Amended by 0116: the family a task's limit holds is read from the model the
task ran on (`tasks.model`), not its seat's, since a seat may stand in on a
fallback family
(docs/adr/0116-a-held-family-runs-its-seats-on-a-fallback-family.md).

- **A limit that names one family is held per family, on the row
  `model-limit:<accountId>:<family>`.**
  - `usageLimit` reads the family from the limit's words: a family in
    `limitFamilies(provider)` written directly before "limit", with at most one
    limit word between (`familyNamed`).
  - A family mentioned anywhere else is not read.
  - A message that names two families, or none, keeps today's whole-account row,
    `model-limit:<accountId>`, cleared as today.
- **The family is used only when it is the ending task's own seat's family**
  (`familyOfModel(bot.model) === limit.family`). Otherwise the hold is the
  whole account's.
  - Suppose a Fable message ended an Opus seat's task and was held as Fable's.
    The task would wait on a family its seat is not in. The recovery would read
    that as the seat having moved, and start the task again into the same
    limit.
- **A seat's family is the family name its model contains.** `familyOfModel` in
  `packages/engines/src/model-choice.ts` reads it from a `newest:` alias, or
  from the family name inside the id (`claude-fable-5-2` → `fable`).
  - The dispatcher, which does not depend on engines, keeps the same rule in
    `limitHold`.
  - The dispatcher, the seat's start refusal, the recovery and the check all
    hold only the seats of that family. The account's whole-account row is
    still read first.
- **Only a call to a model of the family clears a family row.**
  - The check calls `checkAccountModel`. It sends the one-line prompt to the
    model the first held seat (by id) thinks with. A `newest:` alias, or
    `newest:<family>` when no seat resolves, is resolved against what the
    account lists now.
  - hostd's `POST /model-accounts/:id/verify` takes that `model`, and refuses
    one that is not an id or not the account's provider's.
  - A family's probe runs apart from the account's own probe: its own
    one-at-a-time key, and its own container.
- **A family's probe is not recorded on the account.** A family at its limit is
  not the account failing. Writing `verifyError` would show the whole account
  broken in Settings and on its `model-account` row, and a pass is not a
  person's Verify.
- **A person's Verify does not clear a family row.** Verify calls the small
  model, which says nothing about the family. A Verify that passed after the
  family's last check makes the family's check due at once, so pressing Verify
  after raising the limit clears the card within seconds if the family answers.
- **A provider with one family (codex, grok) is always held whole.**
  `limitFamilies` returns none for it: there is nothing to keep working.
- **What is held is put into words once, as `facts.heldName`**: "Fable on the
  Anthropic subscription “Max”". The card's title, the dispatcher's decision
  and the start refusal read it. A row written before this change has only
  `accountName`, and they fall back to that.
- **The held reason names the family**: `held on model account <id> for
  <family>: …`. `heldRowOf` reads it back as the family row, and still reads a
  reason written before this change as the whole account's.

## What this rules out

- **One row per account, with `facts.family`.** Two families at their limits on
  one account would overwrite each other's facts. One check would then clear
  both, or neither. A row per family keeps each hold, and its check, apart.
  `HealthRegistry` already keys rows `check:subject`, so this needs no new
  store.
- **Probing every family on every whole-account check.** That is four calls
  where one is enough. It also does not fix the fault, which is a family's hold
  being cleared by another family's answer.
- **Holding the family a message names whatever the task's seat thinks with.**
  The recovery would read the seat as moved, and start the task again into the
  same limit.
- **Recording a family's probe as the account's verification.** One family at
  its limit would show the whole account as broken.

## What would make this worth revisiting

- A provider's limit message that names its family some other way than
  "<family> limit". Such a message would be held whole again, which is safe,
  but it brings back the loop for that provider.
- A one-family provider gaining a second family in `ALIAS_FAMILIES`, or model
  ids that no longer contain their family's name.
- A cheap way to read a family's remaining allowance without calling it.
