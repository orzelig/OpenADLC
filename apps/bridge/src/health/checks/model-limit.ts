import { settings, type HealthRow } from '@openadlc/db';
import { familyOfModel } from '@openadlc/engines';
import { MODEL_FALLBACKS_KEY, failingRows, parseModelFallbacks, seatRoute, type Bot, type HealthAction, type ModelAccount } from '@openadlc/shared';
import { usageLimit, type UsageLimit } from '../../usage-limit.js';
import type { CheckResult, HealthCheck } from '../types.js';
import { ACCOUNTS_STEP, accountInWords, accountTrouble, atStart } from '../words.js';

/**
 * A model account at its usage or spend limit: the row `model-limit:<accountId>`
 * is the hold, and the only record of it
 * (docs/adr/0096-a-model-accounts-usage-limit-is-a-health-row-and-its-tasks-end-held.md).
 *
 * The row is opened only by a task ending on the limit (`HealthRegistry.raise`
 * from the task state route), never by this check: no cheap call shows a
 * limit coming. Listing models, which `model-account` does, goes on passing
 * through one. What this check does is clear it, and only on a passing check
 * of the account — the one-line prompt a session's credential is given
 * (`verifyModelAccount`), or a person's Verify that passed after the hold
 * began. A reset time only says when to check: the incident's message named
 * a weekly limit that resets beside a monthly spend limit that does not, and
 * a clock alone would have started every held task into the same wall.
 *
 * A limit whose words name one model family ("your Fable limit resets Dec 23")
 * is held as `model-limit:<accountId>:<family>`, over the account's seats in
 * that family alone, and only a call to a model of that family clears it
 * (docs/adr/0115-a-usage-limit-that-names-a-model-family-holds-only-that-family.md).
 * On 2026-12-18 a Fable limit was held as the whole account's: a Haiku check
 * cleared it, the Fable task started into the same limit, and it was held
 * again every 20 minutes, while the account's Opus seats were held for nothing.
 */

export const MODEL_LIMIT_CHECK = 'model-limit';

/** How often a hold with no reset time, or one past it, is checked again: an admin may raise the limit at any time. */
export const RECHECK_MS = 15 * 60_000;

export interface ModelLimitReader {
  /** The check's own rows as they stand. */
  rows(): Promise<HealthRow[]>;
  accounts(): Promise<ModelAccount[]>;
  crew(): Promise<Bot[]>;
  /**
   * Runs the account's CLI with a one-line prompt, as `verifyModelAccount` does,
   * and records the result on its row. Given a family, the prompt goes to a
   * model of that family (`checkAccountModel`), and nothing is recorded.
   */
  verify(account: ModelAccount, family?: string): Promise<{ ok: boolean; message: string }>;
  /**
   * The install's held-family fallbacks (`modelFallbacks`, docs/adr/0116).
   * Absent, the setting is read from the store.
   */
  fallbacks?(): Promise<Record<string, string>>;
}

/** How a family row's detail ends while its seats stand in on a fallback, read back to be said afresh. */
const MEANWHILE = /; [^;]*? runs? on [^;]*? meanwhile\.$/u;

/**
 * A family hold's card while its seats run on the fallback family: the detail
 * says so ("…; system-engineer runs on Opus meanwhile."), and it is a warning,
 * not blocking, since nothing waits on it (docs/adr/0116). With no stand-in,
 * the words are taken out again and it is blocking. The row stays failing
 * either way: it still drives the family's check and the recovery.
 */
export function withStandIn(
  result: Extract<CheckResult, { ok: false }>,
  users: readonly Pick<Bot, 'name'>[],
  fallback: string | null,
): Extract<CheckResult, { ok: false }> {
  const base = (result.detail ?? '').replace(MEANWHILE, '.');
  if (!fallback) return { ...result, severity: 'blocking', detail: base };
  const run = users.length === 1 ? 'runs' : 'run';
  const said = base.endsWith('.') ? base.slice(0, -1) : base;
  return { ...result, severity: 'warning', detail: `${said}; ${names(users)} ${run} on ${familyInWords(fallback)} meanwhile.` };
}

/** The facts a `model-limit` row keeps, which the card, the dispatcher and the recovery read. */
export interface LimitFacts {
  accountId: string;
  /** The account as a sentence names it, for the dispatcher's and the start's words, which have no account to read. */
  accountName: string;
  /** The model family held, or null when the whole account is (ADR 0115). */
  family: string | null;
  /**
   * What is held, as a sentence names it: "Fable on the Anthropic subscription
   * “Max”" for a family, the account's name otherwise. The one place the hold
   * is put into words; a row written before family holds has only `accountName`.
   */
  heldName: string;
  botIds: string[];
  kind: UsageLimit['kind'];
  words: string;
  resetsAt: string | null;
  url: string | null;
  /** When the hold began: the first task that ended on it. A raise on a held account keeps it. */
  since: string;
  lastCheckedAt: string;
}

const KIND_WORDS: Record<UsageLimit['kind'], string> = {
  spend: 'spend limit',
  weekly: 'weekly limit',
  session: 'usage limit',
  credit: 'credit limit',
  quota: 'quota',
};

/** "spend limit", "quota": what a card and a task's words call a kind of limit. */
export function limitInWords(kind: unknown): string {
  return KIND_WORDS[kind as UsageLimit['kind']] ?? 'usage limit';
}

/** "27 Nov 11:00 UTC": a reset time as a card says it, in UTC so every reader sees the same. */
export function resetInWords(at: string | Date): string {
  const date = typeof at === 'string' ? new Date(at) : at;
  const month = date.toLocaleString('en-GB', { month: 'short', timeZone: 'UTC' });
  const time = date.toISOString().slice(11, 16);
  return `${date.getUTCDate()} ${month} ${time} UTC`;
}

function names(bots: readonly Pick<Bot, 'name'>[]): string {
  const all = bots.map((bot) => bot.name);
  if (all.length <= 1) return all[0] ?? 'No bot';
  return `${all.slice(0, -1).join(', ')} and ${all[all.length - 1]}`;
}

/** "Fable": a family as a card names it. */
export function familyInWords(family: string): string {
  return family.charAt(0).toUpperCase() + family.slice(1);
}

/** What a hold holds, in words: "Fable on the Anthropic subscription “Max”", or the account alone. */
export function heldInWords(account: Pick<ModelAccount, 'label' | 'provider' | 'kind'>, family: string | null | undefined): string {
  return family ? `${familyInWords(family)} on ${accountInWords(account)}` : accountInWords(account);
}

/** The subject of a hold's row: the account, or `<accountId>:<family>` for a family. */
export function limitSubject(accountId: string, family: string | null | undefined): string {
  return family ? `${accountId}:${family}` : accountId;
}

/** The card for an account, or a family on it, at its limit, as the state route raises it and this check keeps it. */
export function limitFailure(
  account: Pick<ModelAccount, 'id' | 'label' | 'provider' | 'kind'>,
  users: readonly Pick<Bot, 'id' | 'name'>[],
  limit: { kind: UsageLimit['kind']; words: string; resetsAt: string | null; url: string | null; family?: string | null },
  at: { since: string; lastCheckedAt: string },
): Extract<CheckResult, { ok: false }> {
  const family = limit.family ?? null;
  const think = users.length === 1 ? 'thinks' : 'think';
  const resets = limit.resetsAt ? ` It says it resets ${resetInWords(limit.resetsAt)}.` : '';
  const action: HealthAction = limit.url ? { label: 'Raise the limit', url: limit.url } : { label: 'Open the model accounts', href: ACCOUNTS_STEP };
  const heldName = heldInWords(account, family);
  const facts: LimitFacts = {
    accountId: account.id,
    accountName: accountInWords(account),
    family,
    heldName,
    botIds: users.map((bot) => bot.id),
    kind: limit.kind,
    words: limit.words,
    resetsAt: limit.resetsAt,
    url: limit.url,
    since: at.since,
    lastCheckedAt: at.lastCheckedAt,
  };
  const detail = family
    ? `${names(users)} ${think} with it, and nothing more is started on it until it works again. Seats on its other models keep working.${resets} ` +
      `The held work starts again by itself once ${familyInWords(family)} answers on the account; press Verify on the model accounts step after raising the limit to check it now.`
    : `${names(users)} ${think} with it, and nothing more is started on it until it works again.${resets} ` +
      'The held work starts again by itself once a check of the account passes; press Verify on the model accounts step after raising the limit to check now.';
  return {
    subject: limitSubject(account.id, family),
    ok: false,
    severity: 'blocking',
    title: `${atStart(heldName)} is at its ${limitInWords(limit.kind)}`,
    detail,
    action,
    facts: facts as unknown as Record<string, unknown>,
  };
}

/**
 * The failing `model-limit` row that holds a seat, from any list of health
 * rows: the account's whole-account row first, then its family's, when the
 * seat's model is in one.
 */
export function limitRowOf<T extends { id: string; state: string }>(
  rows: readonly T[],
  accountId: string | null | undefined,
  family?: string | null,
): T | undefined {
  if (!accountId) return undefined;
  const failing = (id: string) => rows.find((row) => row.id === id && row.state === 'failing');
  return failing(`${MODEL_LIMIT_CHECK}:${accountId}`) ?? (family ? failing(`${MODEL_LIMIT_CHECK}:${accountId}:${family}`) : undefined);
}

export function modelLimitCheck(reader: ModelLimitReader): HealthCheck {
  return {
    id: MODEL_LIMIT_CHECK,
    proves: 'No model account a bot thinks with is at its usage or spend limit',
    how: 'runs the account’s CLI with a one-line prompt once its limit says it resets, or every 15 minutes while it is held',
    everyMinutes: 5,
    steps: ['models'],
    // Each verify runs a CLI on hostd; several held accounts take a while.
    timeoutMs: 3 * 60_000,
    async run(now) {
      const all = await reader.rows();
      const failing = all.filter((row) => row.checkId === MODEL_LIMIT_CHECK && row.state === 'failing');
      if (failing.length === 0) return [];
      const [accounts, crew] = await Promise.all([reader.accounts(), reader.crew()]);
      // Read only when a family is held: a whole account has no fallback.
      const anyFamily = failing.some((row) => typeof (row.facts as Partial<LimitFacts>).family === 'string');
      // A read that fails, however it fails, is no fallback: the card is
      // said as ADR 0115 says it, and the family's check still runs.
      const fallbacks: Record<string, string> = anyFamily
        ? await (async () => (reader.fallbacks ? reader.fallbacks() : parseModelFallbacks(await settings.getSetting(MODEL_FALLBACKS_KEY))))().catch(() => ({}))
        : {};
      const isFailing = failingRows(all);
      const results: CheckResult[] = [];
      for (const row of failing) {
        const subject = row.subject ?? '';
        const facts = row.facts as Partial<LimitFacts>;
        const family = typeof facts.family === 'string' && facts.family ? facts.family : null;
        const accountId = family && typeof facts.accountId === 'string' ? facts.accountId : subject;
        const account = accounts.find((one) => one.id === accountId);
        const users = crew.filter(
          (bot) => bot.modelAccountId === accountId && (!family || (account !== undefined && familyOfModel(bot.model, account.provider) === family)),
        );
        // Gone, or nobody thinks with it: it holds nothing up, and the row is forgotten.
        if (!account || users.length === 0) continue;
        const since = typeof facts.since === 'string' ? facts.since : (row.failingSince ?? now.toISOString());
        // Its seats stand in on the fallback family while it is clear
        // (`seatRoute`, the rule their starts read): the card says so.
        const route = family ? seatRoute({ accountId, family }, isFailing, fallbacks) : null;
        const fallback = route?.run === 'stand-in' ? route.fallback : null;
        const said = (result: Extract<CheckResult, { ok: false }>) => (family ? withStandIn(result, users, fallback) : result);
        const works = { subject, ok: true as const, fixed: `${atStart(heldInWords(account, family))} works again`, facts: { accountId, family } };
        const verifiedAt = account.verifiedAt && !account.verifyError ? Date.parse(account.verifiedAt) : Number.NaN;
        const verifiedSince = verifiedAt > Date.parse(since);

        // A person's Verify that passed after the hold began. That Verify
        // calls the account's small model, which says nothing of a family's
        // limit: for a family hold it only makes the family's own check due,
        // below. Clearing a Fable hold on it was the 2026-12-18 loop.
        if (!family && verifiedSince) {
          results.push(works);
          continue;
        }

        const standing: CheckResult = {
          subject,
          ok: false,
          severity: row.severity ?? 'blocking',
          title: row.title ?? '',
          detail: row.detail ?? '',
          action: row.action ?? { label: 'Open the model accounts', href: ACCOUNTS_STEP },
          facts: { ...row.facts, botIds: users.map((bot) => bot.id) },
        };
        const lastChecked = typeof facts.lastCheckedAt === 'string' ? Date.parse(facts.lastCheckedAt) : Number.NEGATIVE_INFINITY;
        const verifiedSinceCheck = family !== null && verifiedSince && verifiedAt > lastChecked;
        if (!verifiedSinceCheck && !checkDue(facts, now)) {
          results.push(said(standing));
          continue;
        }

        const answer = await (family ? reader.verify(account, family) : reader.verify(account)).catch((error: unknown) => ({ ok: false, message: error instanceof Error ? error.message : String(error) }));
        if (answer.ok) {
          results.push(works);
          continue;
        }
        const limit = usageLimit(answer.message, account.provider, now);
        if (limit) {
          results.push(
            said(limitFailure(
              account,
              users,
              // The family the row holds, not one read again from the
              // check's words: a Fable check answered with a whole-account
              // message is still Fable's hold.
              { kind: limit.kind, words: limit.words, resetsAt: limit.resetsAt?.toISOString() ?? null, url: limit.url ?? (facts.url ?? null), family },
              { since, lastCheckedAt: now.toISOString() },
            )),
          );
          continue;
        }
        // Signed out, or hostd not answering: `model-account` speaks for
        // those. The hold stands, checked again on the next run once due.
        const trouble = accountTrouble(answer.message);
        results.push({
          subject,
          ok: null,
          reason: `its check did not say whether the limit lifted (${trouble}): ${answer.message.slice(0, 200)}`,
          facts: { ...row.facts, lastCheckedAt: now.toISOString() },
        });
      }
      return results;
    },
  };
}

/**
 * Whether the account is due a check: its reset time has passed since it was
 * last checked, or it has not been checked for `RECHECK_MS`. The second rule
 * is what clears a limit with no reset time, and one an admin raised early.
 */
export function checkDue(facts: Partial<LimitFacts>, now: Date): boolean {
  const last = typeof facts.lastCheckedAt === 'string' ? Date.parse(facts.lastCheckedAt) : Number.NEGATIVE_INFINITY;
  const resets = typeof facts.resetsAt === 'string' ? Date.parse(facts.resetsAt) : Number.NaN;
  if (Number.isFinite(resets) && resets <= now.getTime() && last < resets) return true;
  return now.getTime() - last >= RECHECK_MS;
}
