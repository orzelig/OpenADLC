/**
 * A held model family's fallback: while `model-limit:<accountId>:<family>`
 * fails, a seat in that family starts its tasks on the newest model of the
 * install's fallback family for it, on the same account, and its own
 * assignment is never touched
 * (docs/adr/0116-a-held-family-runs-its-seats-on-a-fallback-family.md).
 *
 * One rule with three readers — the dispatcher, the bridge's start refusal
 * (`limitBlocker`) and the recovery sweep — and the start itself, so what is
 * passed over, what is refused and what starts cannot disagree. It lives here
 * because the dispatcher cannot import the bridge or `@openadlc/engines`:
 * each caller works out the seat's family itself (`familyOfModel`) and passes
 * it in.
 */

/** The install setting: a JSON object of family → fallback family, set only by `PUT /v1/model-fallbacks`. */
export const MODEL_FALLBACKS_KEY = 'modelFallbacks';

/** The `model-limit` check's id prefix, as `apps/bridge/src/health/checks/model-limit.ts` names its rows. */
const LIMIT_ROW = 'model-limit';

/**
 * The saved map, read for use. Bad JSON, a value that is not a family name,
 * or a family mapped to itself is dropped entry by entry, and nothing throws:
 * a corrupt setting reads as "no fallback", which is how an install with no
 * fallbacks behaves.
 */
export function parseModelFallbacks(raw: string | null | undefined): Record<string, string> {
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const out: Record<string, string> = {};
  for (const [family, fallback] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof fallback !== 'string') continue;
    const from = family.trim().toLowerCase();
    const to = fallback.trim().toLowerCase();
    if (!from || !to || from === to) continue;
    out[from] = to;
  }
  return out;
}

/** How a seat's next task starts: on its own model, standing in on a fallback family, or not at all. */
export type SeatRoute =
  | { run: 'own' }
  | { run: 'stand-in'; family: string; fallback: string }
  | { run: 'held'; row: string };

/**
 * The route of a seat's next task, from which `model-limit` rows fail now.
 *
 * - The whole account held: held, as a fallback on the same account is no help.
 * - Its family clear (or no family): its own model.
 * - Its family held, and a fallback set whose own row is clear: stand in.
 * - Otherwise held on its family's row. The fallback's own fallback is never
 *   read: one family stands in, never a chain of them.
 */
export function seatRoute(
  seat: { accountId: string | null | undefined; family: string | null | undefined },
  failing: (rowId: string) => boolean,
  fallbacks: Readonly<Record<string, string>>,
): SeatRoute {
  if (!seat.accountId) return { run: 'own' };
  const whole = `${LIMIT_ROW}:${seat.accountId}`;
  if (failing(whole)) return { run: 'held', row: whole };
  if (!seat.family) return { run: 'own' };
  const own = `${whole}:${seat.family}`;
  if (!failing(own)) return { run: 'own' };
  const fallback = fallbacks[seat.family];
  if (fallback && fallback !== seat.family && !failing(`${whole}:${fallback}`)) {
    return { run: 'stand-in', family: seat.family, fallback };
  }
  return { run: 'held', row: own };
}

/** `failing` for `seatRoute`, from any list of health rows. */
export function failingRows(rows: readonly { id: string; state: string }[]): (rowId: string) => boolean {
  const ids = new Set(rows.filter((row) => row.state === 'failing').map((row) => row.id));
  return (rowId) => ids.has(rowId);
}
