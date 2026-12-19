# 0116. A held family runs its seats on a fallback family

- **Status:** accepted
- **Date:** 2026-12-19

## Context

ADR 0115 holds a model family on its own row,
`model-limit:<accountId>:<family>`, when a usage limit names it. The seats of
that family then wait until the family answers again, which can be days ("your
Fable limit resets Dec 23"). Meanwhile the same account's other families still
work. Until now, a person who wanted the work done switched each seat's model
by hand, and had to remember to switch it back (#456).

A stand-in breaks one of 0115's assumptions. 0115 holds a family only when it
is the ending task's own seat's family. A Fable seat running on Opus that hits
Opus's limit would fail that test and hold the whole account. Nothing on the
task recorded the model it ran on. Only the ledger rows for each turn did, and
a task stopped on its first call may have none.

## Decision

Amends 0115 on which family a task's limit holds.

- **The fallback is an install setting, never a change to a seat.**
  - `modelFallbacks` maps a family to a family, for example `{ "fable": "opus" }`.
  - Only `PUT /v1/model-fallbacks` sets it, an admin's route. It refuses:
    - a family no engine floats;
    - a pair from two engines, or on an engine with one family;
    - a family mapped to itself;
    - a fallback an account in use by a seat of the family does not list.
  - `PATCH /v1/install` refuses the key.
  - The `bots` row is never written, so nothing has to be switched back.
- **One rule decides the route: `seatRoute`** (`packages/shared/src/model-fallbacks.ts`).
  - It returns `own`, `stand-in` or `held`, from the failing rows and the
    setting.
  - The whole-account row failing → `held`.
  - The family clear → `own`.
  - The family held and its fallback's row clear → `stand-in`.
  - Anything else → `held` on the family row.
  - The dispatcher, the bridge's start refusal (`limitBlocker`), the recovery
    sweep and the start itself all read it, so what is passed over, refused
    and started cannot disagree. A corrupt setting reads as no fallback.
- **The bridge picks the route at each start and resume, and hostd resolves it
  on the seat's own account.**
  - On `stand-in` the bridge sends `standIn: { family, fallback }`.
  - hostd resolves `newest:<fallback>` against what the seat's account lists
    now. It answers with the model it resolved.
  - When the account lists no model of the fallback family, the task fails with
    `ModelUnavailable`, naming the fallback and the account. It never runs a
    quieter model unsaid.
  - The bridge audits each stand-in as `task.model_stand_in`: the model, the
    family it stands in for, the fallback and the account.
  - A running session keeps its model. A resume is a new session and takes the
    route of that moment.
- **`tasks.model` is what a hold and recovery read the family from.**
  - It is written as hostd marks the task running, beside `model_account_id`
    (migration 0178).
  - `limitOf` holds the family of `tasks.model` when the limit names it, and
    falls back to the seat's model only for rows from before the column.
  - So a Fable seat standing in on Opus that hits Opus's limit raises
    `model-limit:<id>:opus`, not the whole account.
  - The ledger already records the model a session ran on, so caps and costs
    count the stand-in model with no change there.
- **There is no chaining.** The fallback's own fallback is never read. When
  the fallback is held too, the seat waits.
- **The card says it.** The held family's row adds "; <seats> run(s) on
  <Fallback> meanwhile". It stays `failing`, since it drives the probe and the
  recovery, and it is a warning while every seat it names stands in.

## What this rules out

- **Switching the seat's assignment while the hold lasts.** That is the
  hand-switch the request asked to end. Someone has to switch it back, and the
  `bots` row would no longer say what a person chose.
- **hostd reading the health rows and choosing for itself.** The dispatcher and
  the bridge's blockers would then disagree with what starts.
- **Reading the model a task ran on from its audit record.** That reads audit
  payloads by task id on every limit. A task with no audit row would fall back
  to its seat's model.
- **Judging a stand-in's limit by its seat's route at the end.** If the seat's
  own family cleared mid-run, an Opus limit would hold the whole account.
- **Chaining to a third family.** Each link is another model the person did not
  pick for the seat, and a chain makes a quieter, cheaper model run silently.
- **Setting the fallback through `PATCH /v1/install`.** That would skip the
  check that each account in use can call the fallback.

## What would make this worth revisiting

- A family whose newest model is not a fair stand-in for another's, so that one
  fallback per family is too coarse and the choice wants to be per seat.
- A provider whose families are billed or limited on separate accounts, where a
  fallback on the seat's own account is no help.
- A console control for the setting, which would want the refusals shown before
  saving rather than as a 400.
