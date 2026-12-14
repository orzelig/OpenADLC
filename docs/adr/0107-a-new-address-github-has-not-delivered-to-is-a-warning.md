# 0107. A new address GitHub has not delivered to is a warning

- **Status:** accepted
- **Date:** 2026-12-14

## Context

On an install with a quick tunnel, the tunnel stopped. The watch's first raise
of a replacement failed with Cloudflare's 429, and the retry worked: the app's
webhook pointed at the new address, and the address answered. The board went
on showing "GitHub is delivering to a tunnel that has stopped", with the old
address and "tries again at", more than 22 hours later.

The tunnel was no longer stale, and GitHub had nothing to send, so the
`webhook` check reached `hearing === 'never'` and returned `ok: null`.
`nextRow` keeps a failing row as it was on no answer. That rule is why an
unconfirmed CODEOWNERS card is never cleared on a guess, and it holds for
every check. GitHub lists an app's deliveries for three days, so on a quiet
install its list is empty for an app that has delivered for weeks. For the
same reason, the webhook step asked a person to tick an Active switch that was
already on.

## Decision

The `webhook` check returns a **warning** instead of `ok: null` when all of
these hold:

- GitHub lists no delivery (`hearing === 'never'`).
- The bridge has taken a delivery before.
- The webhook is configured.
- The address is a tunnel the bridge keeps and runs, at the address GitHub has.
- That tunnel started after the bridge's last delivery (`tunnel.since`). Every
  raise, the watch's, a person's or `resume()` at bridge start, is a new quick
  tunnel at a new address, so the keeper's start is the address's age. A
  tunnel that delivered for days, on a repository quiet for more than three,
  is not new, and keeps `ok: null`. So does a tunnel whose start is unknown.
- The watch has not seen that address fail.

The warning, "GitHub has not delivered to the new address yet", names the new
webhook address. It says the address answers from this machine, or that
OpenADLC is still trying it, and that OpenADLC waits for GitHub's first
delivery there. It never names the old address and never says "tries again".
Because the result is `ok: false`, it replaces the stale row's title, detail
and severity. `notificationsDue` takes only blocking rows, so nobody is told
about it. GitHub's first delivery clears it with "GitHub is delivering again",
as before.

"Has delivered before" is read from the bridge's own last delivery
(`lastGithubDelivery`, the newest `events` row with `source = 'github'`, which
pruning always keeps). It is never read from GitHub's three-day delivery list.
The check reads it as `lastHeard`, and the webhook step reads it as
`WebhookStatus.heardBefore`. With it set and `hearing === 'never'`, the step
does not ask for the Active switch. When the tunnel serving the address
started after that delivery, it says GitHub delivered before and that the
next comment, review or push is the first delivery to this address.
Otherwise it says when GitHub last delivered and that it has had nothing to
send since: "nothing to this address" would be false for the address the
last delivery came through.

## What this rules out

- **Changing `nextRow` so `ok: null` lets a stale row go, or rewrites its
  detail.** `ok: null` is never a verdict, for any check. The webhook check
  knows more than "no answer" here, so it says so.
- **`ok: true` with a `says` line.** That shows "GitHub is delivering again"
  before GitHub has delivered anything. A warning is honest, and it is not
  blocking.
- **Telling "delivered before" from GitHub's delivery list.** The list is
  empty after three quiet days, which is exactly when this happens.
- **The warning for an app that has never delivered.** Its Active switch may
  really be off, so it keeps `ok: null`, and the step keeps asking for the
  switch.
- **The warning for an address failing its probes, or a fixed address.** The
  watch does not replace an address that never answered, and does not probe a
  fixed one, so nothing proves either answers. Both keep `ok: null`.

## What would make this worth revisiting

GitHub keeping an app's deliveries long enough that an empty list means it has
never delivered. Or GitHub exposing the webhook's Active switch through an
API, so that the step could read it rather than infer it.
