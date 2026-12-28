# 0108. An engine update proves each engine runs a command against a stand-in

- **Status:** accepted
- **Date:** 2026-12-14

## Context

The weekly engine update proves a candidate bot image before it becomes
`latest`. Until now it checked two things. Each CLI is on a session's PATH
and says the version it was built with. Each model the crew uses answers one
real call. Neither check runs a command.

On 2026-12-14 the update took codex 0.176.0, and it passed both checks. In
0.176, codex derives its approval policy from the worktree's untrusted marking,
which the adapter puts on every invocation. Up to 0.173, `codex exec` held
approvals at `never` whatever the marking said. A headless run now turned every
command into an approval request that nobody answered, and refused it with
`Rejected("approval request failed")`. So every codex reviewer seat failed its
review (#438). The adapter fix is #441: it sets `approval_policy="never"` on
`exec` and `exec resume`. This record covers the check that would have caught
the bug: a CLI that answers its model and refuses every tool call passed
everything the update asked of it.

## Decision

A candidate is proved by running one command a task is allowed, `git
--version`, through each engine the crew uses, before any model is called.
The proof is in `apps/hostd/src/engine-proof.ts`.

- **The engine's real adapter runs it.** hostd constructs `CodexEngine` (contained, as
  in a bot's container) or `ClaudeEngine`, and calls `run()` with pr-review's
  shipped `tools.yaml`. pr-review is the narrowest real seat, and every engine
  sits it. The adapter's binary is a launcher. The launcher runs the CLI in a
  throwaway container from the candidate, with whatever args, working folder
  and environment the adapter spawned it with. So the flags are the adapter's
  by construction: the next change to them is proved without the proof
  changing.
- **A stand-in model inside the same container.** A small Node server on
  `127.0.0.1` speaks the Responses API (codex) and the Messages API (claude).
  It answers with one call of the shell tool the engine offered, asking for
  `git --version`, and records the result it is handed back.
  - Each engine is pointed at it by its config home or its environment, never
    by a flag: a provider in a fresh `CODEX_HOME` for codex, and
    `ANTHROPIC_BASE_URL` for claude.
  - Codex offers its shell in one of two shapes, by the model of the seat.
    Most models get a shell tool in the request's `tools`. `gpt-6.2-sol` gets
    no `tools`: an `additional_tools` item of the input holds namespaces, and
    `functions` has a JavaScript tool named `exec`, whose script reaches the
    shell as `tools.exec_command`. The stand-in reads both. Until it did
    (added 2026-12-27), it refused every candidate of a crew whose first codex
    seat ran that model, on codex 0.173.0 to 0.180.0, though its reviews
    worked.
  - The container runs with `--network none` and a placeholder key. No
    credential is presented, and no model is called.
- **The container gets only the run's environment.** The launcher forwards
  only the variables the run named: its own, the tools policy's, and the ones
  the adapter sets. They go in an env file, never on a command line, and
  never from hostd's own environment.
- **It passes only on positive evidence.** A recorded result that says `git
  version` passes. Anything else within 120 s fails the candidate: a refusal,
  no result, an adapter error, or a timeout. The failure names the engine,
  its version and the refusal in the engine's words. A failure takes the
  path every failed check does: no swap, the candidate untagged, `latest`
  untouched.
- **Once per engine, before the model calls.** The command check runs once
  per engine, not per model or account, and after the CLI checks. The model
  calls follow only if nothing has failed, so a refusing engine costs no
  billed call.
- **Grok is skipped.** No way of pointing Grok Build at a stand-in without a
  real call has been measured. Its check says so, and its model call is what
  proves it.

## What this rules out

- **Rebuilding each engine's `docker run … <cli> <args>` in hostd** from an
  args builder each adapter exports. This is smaller, but hostd would rebuild
  the adapter's environment and run home beside it. The proof could then pass
  on flags a task never gets, which is the class of bug this record is about.
- **Running the proof through the skill runner bundle in a container.** This
  is the most faithful option. But the runner is wired to hostd and the bridge
  for a live task, and a proof mode would widen it and its bundling. Running
  the adapter on hostd with a container launcher gets the same args,
  environment and approval path.
- **A real model call that asks for the command.** It would bill, depend on a
  model's willingness, and still not tell a refusal from a model that chose
  not to call the tool.
- **Dropping the real model call.** It still catches a model the new CLI
  refuses, which a stand-in cannot.
- **Proving every allowed command or every skill's policy.** One allowed
  command under one real policy proves the approval path. A per-skill matrix
  would be a decision of its own.

## What would make this worth revisiting

- An engine changes its wire format or its shell tool's name beyond what the
  stand-in speaks (`shell`, `shell_command`, `exec_command`, `local_shell`,
  `exec` with `tools.exec_command`, `Bash`). The proof then fails every candidate, and names the tools the
  engine offered.
- Grok Build gains a measured way to be pointed at a stand-in. Its check
  should then run like the others.
- A task's approval path comes to depend on something the proof does not
  give: the git shim, a skill other than pr-review, or a credential's kind.
