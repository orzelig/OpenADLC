import type { HealthRow } from '@openadlc/db';
import type { Bot, ModelAccount } from '@openadlc/shared';
import { describe, expect, it, vi } from 'vitest';
import { checkDue, limitFailure, limitRowOf, modelLimitCheck, resetInWords, withStandIn, type ModelLimitReader } from './model-limit.js';

/**
 * The check that clears a model account's usage-limit hold: only a passing
 * check of the account does, and the reset time only says when to check.
 */

const SINCE = '2026-11-25T14:00:00.000Z';
const ACCOUNT: ModelAccount = { id: 'acct-1', provider: 'anthropic', kind: 'subscription', label: 'Shared Claude', createdAt: '2026-10-01T00:00:00.000Z' };
const BUILDER = { id: 'bot-builder', name: 'openadlc-atlas-janedoe', modelAccountId: 'acct-1' } as Bot;
const LIMIT_TEXT = "You've hit your org's monthly spend limit · ask your admin to raise it at https://claude.ai/admin-settings/usage";

function row(facts: Record<string, unknown>): HealthRow {
  const failing = limitFailure(
    ACCOUNT,
    [BUILDER],
    { kind: 'spend', words: LIMIT_TEXT, resetsAt: (facts.resetsAt as string | null) ?? null, url: 'https://claude.ai/admin-settings/usage' },
    { since: SINCE, lastCheckedAt: (facts.lastCheckedAt as string) ?? SINCE },
  );
  return {
    id: 'model-limit:acct-1',
    checkId: 'model-limit',
    subject: 'acct-1',
    state: 'failing',
    severity: 'blocking',
    title: failing.title,
    detail: failing.detail,
    action: failing.action,
    facts: { ...failing.facts, ...facts },
    waitingFor: [],
    failingSince: SINCE,
    checkedAt: SINCE,
    notifiedAt: null,
    fixedAt: null,
    fixedTitle: null,
    fixedDismissedAt: null,
  };
}

function reader(rows: HealthRow[], options: { account?: Partial<ModelAccount>; verify?: { ok: boolean; message: string }; crew?: Bot[] } = {}) {
  const verify = vi.fn(async () => options.verify ?? { ok: false, message: LIMIT_TEXT });
  const subject: ModelLimitReader = {
    rows: async () => rows,
    accounts: async () => [{ ...ACCOUNT, ...options.account }],
    crew: async () => options.crew ?? [BUILDER],
    verify,
  };
  return { subject, verify };
}

const at = (iso: string) => new Date(iso);

describe('the model-limit check', () => {
  it('makes no call while the reset is ahead and the account was checked within 15 minutes', async () => {
    const { subject, verify } = reader([row({ resetsAt: '2026-11-26T11:00:00.000Z', lastCheckedAt: '2026-11-25T14:10:00.000Z' })]);
    const results = await modelLimitCheck(subject).run(at('2026-11-25T14:20:00.000Z'));
    expect(verify).not.toHaveBeenCalled();
    expect(results).toEqual([expect.objectContaining({ subject: 'acct-1', ok: false })]);
  });

  it('makes one call once the reset time has passed', async () => {
    const { subject, verify } = reader([row({ resetsAt: '2026-11-25T14:15:00.000Z', lastCheckedAt: '2026-11-25T14:10:00.000Z' })]);
    const results = await modelLimitCheck(subject).run(at('2026-11-25T14:16:00.000Z'));
    expect(verify).toHaveBeenCalledTimes(1);
    expect(results[0]).toMatchObject({ ok: false, facts: { lastCheckedAt: '2026-11-25T14:16:00.000Z', since: SINCE } });
  });

  it('with no reset time, calls every 15 minutes', async () => {
    const check = modelLimitCheck(reader([row({ resetsAt: null, lastCheckedAt: '2026-11-25T14:00:00.000Z' })]).subject);
    const early = reader([row({ resetsAt: null, lastCheckedAt: '2026-11-25T14:00:00.000Z' })]);
    await modelLimitCheck(early.subject).run(at('2026-11-25T14:14:00.000Z'));
    expect(early.verify).not.toHaveBeenCalled();
    const due = reader([row({ resetsAt: null, lastCheckedAt: '2026-11-25T14:00:00.000Z' })]);
    await modelLimitCheck(due.subject).run(at('2026-11-25T14:15:00.000Z'));
    expect(due.verify).toHaveBeenCalledTimes(1);
    expect(check.id).toBe('model-limit');
  });

  it('turns ok when the account’s check passes', async () => {
    const { subject } = reader([row({ resetsAt: null, lastCheckedAt: SINCE })], { verify: { ok: true, message: 'ok' } });
    const results = await modelLimitCheck(subject).run(at('2026-11-25T15:00:00.000Z'));
    expect(results).toEqual([expect.objectContaining({ subject: 'acct-1', ok: true, fixed: 'The Anthropic subscription “Shared Claude” works again' })]);
  });

  it('turns ok, with no call, after a person’s Verify passed since the hold began', async () => {
    const { subject, verify } = reader([row({ resetsAt: '2026-11-30T00:00:00.000Z', lastCheckedAt: '2026-11-25T14:20:00.000Z' })], {
      account: { verifiedAt: '2026-11-25T14:21:00.000Z', verifyError: null },
    });
    const results = await modelLimitCheck(subject).run(at('2026-11-25T14:22:00.000Z'));
    expect(verify).not.toHaveBeenCalled();
    expect(results[0]?.ok).toBe(true);
  });

  it('does not count a Verify from before the hold, or one that failed', async () => {
    const before = reader([row({ lastCheckedAt: '2026-11-25T14:20:00.000Z' })], { account: { verifiedAt: '2026-11-25T13:00:00.000Z', verifyError: null } });
    expect((await modelLimitCheck(before.subject).run(at('2026-11-25T14:22:00.000Z')))[0]?.ok).toBe(false);
    const failed = reader([row({ lastCheckedAt: '2026-11-25T14:20:00.000Z' })], { account: { verifiedAt: '2026-11-25T14:21:00.000Z', verifyError: 'limit' } });
    expect((await modelLimitCheck(failed.subject).run(at('2026-11-25T14:22:00.000Z')))[0]?.ok).toBe(false);
  });

  it('gives no verdict when the check fails some other way', async () => {
    const { subject } = reader([row({ lastCheckedAt: SINCE })], { verify: { ok: false, message: 'hostd did not answer' } });
    const results = await modelLimitCheck(subject).run(at('2026-11-25T15:00:00.000Z'));
    expect(results[0]?.ok).toBeNull();
  });

  it('never opens a hold, and forgets one for an account nobody uses', async () => {
    const none = reader([]);
    expect(await modelLimitCheck(none.subject).run(at('2026-11-25T15:00:00.000Z'))).toEqual([]);
    expect(none.verify).not.toHaveBeenCalled();
    const unused = reader([row({ lastCheckedAt: SINCE })], { crew: [] });
    expect(await modelLimitCheck(unused.subject).run(at('2026-11-25T15:00:00.000Z'))).toEqual([]);
  });
});

describe('the card', () => {
  it('names the limit, the bots, the reset time and the link', () => {
    const card = limitFailure(
      ACCOUNT,
      [BUILDER],
      { kind: 'spend', words: LIMIT_TEXT, resetsAt: '2026-11-27T11:00:00.000Z', url: 'https://claude.ai/admin-settings/usage' },
      { since: SINCE, lastCheckedAt: SINCE },
    );
    expect(card.title).toBe('The Anthropic subscription “Shared Claude” is at its spend limit');
    expect(card.detail).toContain('openadlc-atlas-janedoe thinks with it');
    expect(card.detail).toContain('resets 27 Nov 11:00 UTC');
    expect(card.action).toEqual({ label: 'Raise the limit', url: 'https://claude.ai/admin-settings/usage' });
    expect(card.severity).toBe('blocking');
  });

  it('points at the model accounts step when the message had no link', () => {
    const card = limitFailure(ACCOUNT, [BUILDER], { kind: 'weekly', words: 'x', resetsAt: null, url: null }, { since: SINCE, lastCheckedAt: SINCE });
    expect(card.action).toEqual({ label: 'Open the model accounts', href: '/onboarding?step=models' });
    expect(card.detail).not.toContain('resets');
  });

  it('says a reset in UTC', () => {
    expect(resetInWords('2026-11-27T11:00:00.000Z')).toBe('27 Nov 11:00 UTC');
  });

  it('finds an account’s failing row and no other', () => {
    const rows = [
      { id: 'model-limit:acct-1', state: 'failing' },
      { id: 'model-limit:acct-2', state: 'ok' },
    ];
    expect(limitRowOf(rows, 'acct-1')?.id).toBe('model-limit:acct-1');
    expect(limitRowOf(rows, 'acct-2')).toBeUndefined();
    expect(limitRowOf(rows, null)).toBeUndefined();
  });

  it('is due a check by its reset, or by 15 minutes', () => {
    expect(checkDue({ lastCheckedAt: SINCE, resetsAt: '2026-11-25T14:05:00.000Z' }, at('2026-11-25T14:06:00.000Z'))).toBe(true);
    expect(checkDue({ lastCheckedAt: '2026-11-25T14:07:00.000Z', resetsAt: '2026-11-25T14:05:00.000Z' }, at('2026-11-25T14:08:00.000Z'))).toBe(false);
  });
});

/**
 * A limit that names one model family is that family's hold, and only a call
 * to a model of that family clears it (ADR 0115). On 2026-12-18 a Haiku check
 * cleared a Fable hold, and the held Fable task started into the same limit
 * every 20 minutes.
 */
describe('a model family’s hold', () => {
  const FABLE_TEXT = "You've hit your org's monthly spend limit · your Fable limit resets Dec 23, 5am (UTC)";
  const MAX: ModelAccount = { ...ACCOUNT, label: 'Max' };
  const FABLE_SEAT = { ...BUILDER, model: 'newest:fable' } as Bot;
  const OPUS_SEAT = { id: 'bot-opus', name: 'openadlc-lead-janedoe', modelAccountId: 'acct-1', model: 'claude-opus-4-1' } as Bot;

  function familyRow(facts: Record<string, unknown> = {}): HealthRow {
    const failing = limitFailure(
      MAX,
      [FABLE_SEAT],
      { kind: 'spend', words: FABLE_TEXT, resetsAt: null, url: null, family: 'fable' },
      { since: SINCE, lastCheckedAt: (facts.lastCheckedAt as string) ?? SINCE },
    );
    return {
      ...row({}),
      id: 'model-limit:acct-1:fable',
      subject: failing.subject ?? null,
      title: failing.title,
      detail: failing.detail,
      action: failing.action,
      facts: { ...failing.facts, ...facts },
    };
  }

  function familyReader(
    rows: HealthRow[],
    options: { account?: Partial<ModelAccount>; verify?: { ok: boolean; message: string }; fallbacks?: Record<string, string> } = {},
  ) {
    const verify = vi.fn(async (_account: ModelAccount, _family?: string) => options.verify ?? { ok: false, message: FABLE_TEXT });
    const subject: ModelLimitReader = {
      rows: async () => rows,
      accounts: async () => [{ ...MAX, ...options.account }],
      crew: async () => [FABLE_SEAT, OPUS_SEAT],
      verify,
      fallbacks: async () => options.fallbacks ?? {},
    };
    return { subject, verify };
  }

  it('is a row of its own, whose card names the family and the seats in it alone', () => {
    const failing = limitFailure(MAX, [FABLE_SEAT], { kind: 'spend', words: FABLE_TEXT, resetsAt: null, url: null, family: 'fable' }, { since: SINCE, lastCheckedAt: SINCE });
    expect(failing.subject).toBe('acct-1:fable');
    expect(failing.title).toBe('Fable on the Anthropic subscription “Max” is at its spend limit');
    expect(failing.detail).toMatch(/^openadlc-atlas-janedoe thinks with it, .* Seats on its other models keep working\./);
    expect(failing.facts).toMatchObject({ accountId: 'acct-1', family: 'fable', heldName: 'Fable on the Anthropic subscription “Max”', botIds: ['bot-builder'] });
  });

  it('is cleared when a check of the family answers, and the check asks the family', async () => {
    const { subject, verify } = familyReader([familyRow()], { verify: { ok: true, message: 'answered: OK' } });
    const results = await modelLimitCheck(subject).run(at('2026-11-25T14:16:00.000Z'));
    expect(verify).toHaveBeenCalledTimes(1);
    expect(verify.mock.calls[0]?.[1]).toBe('fable');
    expect(results).toEqual([
      expect.objectContaining({ subject: 'acct-1:fable', ok: true, fixed: 'Fable on the Anthropic subscription “Max” works again' }),
    ]);
  });

  it('is never checked with the account’s own small model', async () => {
    const { subject, verify } = familyReader([familyRow()]);
    await modelLimitCheck(subject).run(at('2026-11-25T14:16:00.000Z'));
    expect(verify).toHaveBeenCalledTimes(1);
    expect(verify.mock.calls.every((call) => call[1] === 'fable')).toBe(true);
  });

  it('is not cleared by a person’s passing Verify, which makes the family’s check due at once instead', async () => {
    const verifiedAt = '2026-11-25T14:05:00.000Z';
    const still = familyReader([familyRow({ lastCheckedAt: '2026-11-25T14:00:00.000Z' })], { account: { verifiedAt, verifyError: null } });
    const results = await modelLimitCheck(still.subject).run(at('2026-11-25T14:06:00.000Z'));
    // Due at once, though 15 minutes have not passed, and still held: Fable is still at its limit.
    expect(still.verify).toHaveBeenCalledWith(expect.objectContaining({ id: 'acct-1' }), 'fable');
    expect(results).toEqual([expect.objectContaining({ subject: 'acct-1:fable', ok: false, facts: expect.objectContaining({ family: 'fable' }) })]);

    // A Verify from before the family's last check makes nothing due.
    const old = familyReader([familyRow({ lastCheckedAt: '2026-11-25T14:05:30.000Z' })], { account: { verifiedAt, verifyError: null } });
    await modelLimitCheck(old.subject).run(at('2026-11-25T14:06:00.000Z'));
    expect(old.verify).not.toHaveBeenCalled();
  });

  it('keeps its family when the check answers with a limit that names none', async () => {
    const { subject } = familyReader([familyRow()], { verify: { ok: false, message: "You've hit your org's monthly spend limit" } });
    const results = await modelLimitCheck(subject).run(at('2026-11-25T14:16:00.000Z'));
    expect(results[0]).toMatchObject({ subject: 'acct-1:fable', ok: false, facts: { family: 'fable', botIds: ['bot-builder'] } });
  });

  it('is forgotten once no seat on the account thinks with the family', async () => {
    const verify = vi.fn(async () => ({ ok: true, message: 'ok' }));
    const results = await modelLimitCheck({ rows: async () => [familyRow()], accounts: async () => [MAX], crew: async () => [OPUS_SEAT], verify, fallbacks: async () => ({}) }).run(
      at('2026-11-25T14:16:00.000Z'),
    );
    expect(results).toEqual([]);
    expect(verify).not.toHaveBeenCalled();
  });

  it('is found for a seat in the family, after the whole account’s row', () => {
    const rows = [
      { id: 'model-limit:acct-1:fable', state: 'failing' },
      { id: 'model-limit:acct-2', state: 'failing' },
      { id: 'model-limit:acct-2:fable', state: 'failing' },
    ];
    expect(limitRowOf(rows, 'acct-1', 'fable')?.id).toBe('model-limit:acct-1:fable');
    expect(limitRowOf(rows, 'acct-1', 'opus')).toBeUndefined();
    expect(limitRowOf(rows, 'acct-1')).toBeUndefined();
    expect(limitRowOf(rows, 'acct-2', 'fable')?.id).toBe('model-limit:acct-2');
  });

  /** Its seats start on the install's fallback family meanwhile (docs/adr/0116). */
  describe('while its seats stand in on a fallback family', () => {
    const NOT_DUE = at('2026-11-25T14:05:00.000Z');
    const opusRow = (state: string): HealthRow => ({ ...row({}), id: 'model-limit:acct-1:opus', subject: 'acct-1:opus', state: state as HealthRow['state'] });

    it('says which seats run on the fallback, and is a warning rather than blocking, still failing', async () => {
      const { subject } = familyReader([familyRow()], { fallbacks: { fable: 'opus' } });
      const results = await modelLimitCheck(subject).run(NOT_DUE);
      expect(results).toHaveLength(1);
      const card = results[0] as Extract<(typeof results)[number], { ok: false }>;
      expect(card.ok).toBe(false);
      expect(card.severity).toBe('warning');
      expect(card.detail).toMatch(/; openadlc-atlas-janedoe runs on Opus meanwhile\.$/);
    });

    it('is blocking with no fallback set, or while the fallback is held too', async () => {
      const none = await modelLimitCheck(familyReader([familyRow()]).subject).run(NOT_DUE);
      expect(none[0]).toMatchObject({ ok: false, severity: 'blocking' });
      expect((none[0] as { detail: string }).detail).not.toMatch(/meanwhile/);

      const both = await modelLimitCheck(familyReader([familyRow(), opusRow('failing')], { fallbacks: { fable: 'opus' } }).subject).run(NOT_DUE);
      expect(both.find((one) => one.subject === 'acct-1:fable')).toMatchObject({ ok: false, severity: 'blocking' });
    });

    it('says it on a card raised again by the family’s check too', async () => {
      const { subject } = familyReader([familyRow()], { fallbacks: { fable: 'opus' } });
      const results = await modelLimitCheck(subject).run(at('2026-11-25T14:16:00.000Z'));
      expect(results[0]).toMatchObject({ ok: false, severity: 'warning', detail: expect.stringMatching(/runs on Opus meanwhile\.$/) });
    });

    it('is said once, however many times the card is said again, and taken back out', () => {
      const card = limitFailure(MAX, [FABLE_SEAT], { kind: 'spend', words: FABLE_TEXT, resetsAt: null, url: null, family: 'fable' }, { since: SINCE, lastCheckedAt: SINCE });
      const once = withStandIn(card, [FABLE_SEAT], 'opus');
      const twice = withStandIn(once, [FABLE_SEAT, { name: 'system-engineer' }], 'opus');
      expect(twice.detail?.match(/meanwhile/g)).toHaveLength(1);
      expect(twice.detail).toMatch(/; openadlc-atlas-janedoe and system-engineer run on Opus meanwhile\.$/);
      expect(withStandIn(twice, [FABLE_SEAT], null)).toMatchObject({ severity: 'blocking', detail: card.detail });
    });
  });
});
