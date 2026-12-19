import { audit, bots, modelAccounts, settings, type ModelAccount } from '@openadlc/db';
import {
  ALIAS_FAMILIES,
  MODEL_ALIAS_PREFIX,
  ProviderKeyRejected,
  aliasFamily,
  aliasesFor,
  familyOfModel,
  isAlias,
  listProviderModels,
  modelListCache,
  modelListKey,
  newestIn,
  resolveModel,
  scrubSecret,
  sortNewestFirst,
  type AvailableModel,
  type ModelListCache,
  type ModelProvider,
} from '@openadlc/engines';
import { getSecretStore, modelAccountRef, type SecretStore } from '@openadlc/github';
import { MODEL_FALLBACKS_KEY, parseModelFallbacks, type AccountCheck, type Bot, type EngineName, type SubscriptionLogin } from '@openadlc/shared';
import type { CliModel } from './hostd-client.js';
import type { Router } from './router.js';

/**
 * Adding an account, and refusing one that cannot list models.
 *
 * Verify first, then write the row, then the secret. A key that fails is not
 * stored, and neither is a row that would claim it was. A Claude subscription
 * stores the token `claude setup-token` prints, the same way. An OpenAI or xAI
 * subscription stores nothing here: it is signed in from the console, by its
 * own CLI, into a directory hostd keeps for the account.
 */
export interface ModelAccountDeps {
  accounts: {
    list: typeof modelAccounts.list;
    get: typeof modelAccounts.get;
    create: typeof modelAccounts.create;
    remove: typeof modelAccounts.remove;
    recordVerification: typeof modelAccounts.recordVerification;
    clearVerification: typeof modelAccounts.clearVerification;
  };
  secrets: SecretStore;
  listModels: typeof listProviderModels;
  recordAudit: (input: {
    actor: string;
    action: string;
    target: string;
    payload?: Record<string, unknown>;
  }) => Promise<void>;
  /** hostd, which signs a subscription in and checks an account. Absent, those routes say so. */
  logins?: ModelAccountLogins;
  /**
   * The lists this bridge asked a provider for, kept a few minutes per
   * account so a picker opened twice is one request. An xAI seat's list is
   * hostd's to remember, and is not kept here as well.
   */
  cache?: ModelListCache;
  /**
   * Told when an account may have started answering, or stopped: added,
   * given a key, signed in, checked, removed. The health checks ask again then.
   */
  changed?: () => void;
  /**
   * Told when a person's Verify has been recorded. A model account held at its
   * usage limit (`model-limit`) is cleared by a Verify that passed after the
   * hold began, so its check is asked now: a person who raised the limit and
   * pressed Verify sees the card go, and the held work start, in seconds.
   */
  verified?: () => void;
  /**
   * The held-family fallbacks' setting and the crew it is checked against
   * (`saveModelFallbacks`, docs/adr/0116). Absent, the store's.
   */
  fallbackStore?: ModelFallbackStore;
}

/** Where `modelFallbacks` is read and written, and who thinks with which account now. */
export interface ModelFallbackStore {
  read: () => Promise<string | null>;
  /** An empty value clears it. */
  write: (value: string, actor: string) => Promise<void>;
  crew: () => Promise<Pick<Bot, 'name' | 'model' | 'modelAccountId'>[]>;
}

const STORED_FALLBACKS: ModelFallbackStore = {
  read: () => settings.getSetting(MODEL_FALLBACKS_KEY),
  write: (value, actor) => settings.setSetting(MODEL_FALLBACKS_KEY, value, actor),
  crew: () => bots.listBots(),
};

/** What the bridge asks hostd about an account. `HostdClient` is one. */
export interface ModelAccountLogins {
  startLogin(accountId: string, identity: string): Promise<SubscriptionLogin>;
  loginStatus(accountId: string): Promise<SubscriptionLogin>;
  forgetLogin(accountId: string, identity: string): Promise<void>;
  /** Given a model, the one-line prompt goes to it rather than to the provider's small one. */
  verifyAccount(accountId: string, identity: string, options?: { model?: string }): Promise<AccountCheck>;
  /** What an xAI seat's CLI lists, run by hostd with the seat's login. */
  accountModels(accountId: string): Promise<{ models: CliModel[] }>;
}

export interface AddModelAccountInput {
  provider: string;
  kind: string;
  label: string;
  key?: string;
  actor: string;
}

export interface AddedModelAccount {
  account: ModelAccount;
  /** What the key can call. Empty for a subscription, which has no key to ask with. */
  models: AvailableModel[];
}

export class ModelAccountRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ModelAccountRequestError';
  }
}

const PROVIDERS: readonly ModelProvider[] = ['anthropic', 'openai', 'xai'];

const PROVIDER_NAME: Record<ModelProvider, string> = { anthropic: 'Anthropic', openai: 'OpenAI', xai: 'xAI' };

/**
 * The token `claude setup-token` prints, or a refusal that says what was
 * expected. One line, no spaces: a long token copied out of a terminal that
 * wrapped it arrives with a line break in the middle, and stored like that it
 * fails every task with an error that says nothing about why.
 */
function setupToken(value: string): string {
  const token = value.trim();
  if (!token || /\s/.test(token) || !token.startsWith('sk-ant-oat')) {
    throw new ModelAccountRequestError(
      400,
      'a Claude subscription takes the token `claude setup-token` prints — one line starting with sk-ant-oat, ' +
        'with no spaces or line breaks (if the terminal wrapped it, copy it again as one line)',
    );
  }
  return token;
}

/** An OpenAI or xAI subscription, whose credential is its CLI's own sign-in. */
function signsInByDevice(account: Pick<ModelAccount, 'kind' | 'provider'>): boolean {
  return account.kind === 'subscription' && account.provider !== 'anthropic';
}

function deviceSignInOnly(provider: ModelProvider): ModelAccountRequestError {
  return new ModelAccountRequestError(
    400,
    `an ${PROVIDER_NAME[provider]} subscription stores no key — its credential is the sign-in, ` +
      'which the “Foundation model accounts / API keys” step runs for it with Sign in',
  );
}

function asProvider(value: string): ModelProvider {
  if ((PROVIDERS as readonly string[]).includes(value)) return value as ModelProvider;
  throw new ModelAccountRequestError(400, 'provider must be anthropic, openai or xai');
}

function asKind(value: string): 'key' | 'subscription' {
  if (value === 'key' || value === 'subscription') return value;
  throw new ModelAccountRequestError(400, 'kind must be key or subscription');
}

// A body is whatever was posted. A field that is not a string is treated as
// missing, so it is a 400 that names the field rather than a 500 from .trim().
function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// An id that is not a uuid cannot name an account. Postgres would refuse it
// with a syntax error, which reaches the operator as a 500.
async function accountFor(id: string, deps: ModelAccountDeps): Promise<ModelAccount> {
  const account = UUID.test(id) ? await deps.accounts.get(id) : null;
  if (!account) throw new ModelAccountRequestError(404, `no model account ${id}`);
  return account;
}

function rejectUnverified(error: unknown, key: string): never {
  const raw = error instanceof Error ? error.message : 'the provider refused this key';
  throw new ProviderKeyRejected(scrubSecret(raw, key));
}

export function defaultModelAccountDeps(logins?: ModelAccountLogins): ModelAccountDeps {
  // Resolved per call. A store installed after the routes were registered —
  // tests do this, and so does a bridge that swaps the store at startup — has
  // to be the one a paste writes to.
  const secrets: SecretStore = {
    get: (ref) => getSecretStore().get(ref),
    set: (ref, value) => getSecretStore().set(ref, value),
    delete: (ref) => getSecretStore().delete(ref),
    list: (prefix) => getSecretStore().list(prefix),
  };
  return {
    accounts: modelAccounts,
    secrets,
    listModels: listProviderModels,
    recordAudit: audit,
    ...(logins ? { logins } : {}),
    cache: modelListCache(),
  };
}

/**
 * One account, one secret. Rotating it is a later write to the same ref, so
 * every bot assigned to it picks the new key up on its next task.
 */
export async function addModelAccount(
  input: AddModelAccountInput,
  deps: ModelAccountDeps,
): Promise<AddedModelAccount> {
  const provider = asProvider(text(input.provider).trim());
  const kind = asKind(text(input.kind).trim());
  const label = text(input.label).trim();
  if (!label) throw new ModelAccountRequestError(400, 'an account needs a label');

  const key = text(input.key).trim();

  if (kind === 'subscription') {
    // A key pasted onto an OpenAI or xAI seat would be stored and then
    // injected, which is the opposite of what a seat is. Refused rather than
    // dropped quietly. A Claude seat's token is checked before the row exists,
    // so a paste that is not one leaves nothing behind.
    if (provider !== 'anthropic' && key) throw deviceSignInOnly(provider);
    const token = provider === 'anthropic' && key ? setupToken(key) : null;

    const account = await deps.accounts.create({ provider, kind, label });
    if (token) {
      try {
        await deps.secrets.set(modelAccountRef(account.id), token);
      } catch (error) {
        await deps.accounts.remove(account.id).catch(() => undefined);
        throw error;
      }
    }
    await deps.recordAudit({
      actor: input.actor,
      action: 'model_account.added',
      target: account.id,
      // Whether a token came with it, never the token.
      payload: { provider, kind, label, ...(provider === 'anthropic' ? { tokenStored: token !== null } : {}) },
    });
    return { account, models: [] };
  }

  if (!key) throw new ModelAccountRequestError(400, 'an API key account needs a key');

  let models: AvailableModel[];
  try {
    models = await deps.listModels(provider, key);
  } catch (error) {
    rejectUnverified(error, key);
  }

  const account = await deps.accounts.create({ provider, kind, label });
  try {
    await deps.secrets.set(modelAccountRef(account.id), key);
  } catch (error) {
    // The row would say a key is stored. It is not, and a bot assigned to it
    // would start with nothing rather than fall back to a per-bot key.
    await deps.accounts.remove(account.id).catch(() => undefined);
    throw error;
  }

  await deps.recordAudit({
    actor: input.actor,
    action: 'model_account.added',
    target: account.id,
    // The fact of a key, never the key and never its length.
    payload: { provider, kind, label },
  });

  return { account, models };
}

/**
 * Replaces the secret at the same ref. Verified before the write, so a bad
 * paste does not destroy the key every bot on this account is using.
 *
 * A Claude subscription's token is replaced here too, checked for being the
 * shape `claude setup-token` prints; whether it works is what Verify asks.
 * Either way the last check is forgotten, because it was about the old one.
 */
export async function replaceModelAccountKey(
  input: { id: string; key: string; actor: string },
  deps: ModelAccountDeps,
): Promise<AddedModelAccount> {
  const account = await accountFor(input.id, deps);

  if (account.kind === 'subscription') {
    if (account.provider !== 'anthropic') throw deviceSignInOnly(account.provider);
    const token = setupToken(text(input.key));
    await deps.secrets.set(modelAccountRef(account.id), token);
    await deps.accounts.clearVerification(account.id);
    await deps.recordAudit({
      actor: input.actor,
      action: 'model_account.token_set',
      target: account.id,
      payload: { provider: account.provider, kind: account.kind },
    });
    return { account: { ...account, verifiedAt: null, verifyError: null }, models: [] };
  }

  const key = text(input.key).trim();
  if (!key) throw new ModelAccountRequestError(400, 'an API key account needs a key');

  let models: AvailableModel[];
  try {
    models = await deps.listModels(account.provider, key);
  } catch (error) {
    rejectUnverified(error, key);
  }

  await deps.secrets.set(modelAccountRef(account.id), key);
  await deps.accounts.clearVerification(account.id);
  await deps.recordAudit({
    actor: input.actor,
    action: 'model_account.key_rotated',
    target: account.id,
    payload: { provider: account.provider, kind: account.kind },
  });

  return { account: { ...account, verifiedAt: null, verifyError: null }, models };
}

export async function removeModelAccount(
  input: { id: string; actor: string },
  deps: ModelAccountDeps,
): Promise<{ id: string }> {
  const account = await accountFor(input.id, deps);

  // Throws AccountInUse, naming the bots, before the secret is touched. A
  // refusal must leave the credential where those bots still read it.
  await deps.accounts.remove(account.id);
  // A key, or a Claude subscription's token; nothing, for any other seat.
  await deps.secrets.delete(modelAccountRef(account.id));

  await deps.recordAudit({
    actor: input.actor,
    action: 'model_account.removed',
    target: account.id,
    payload: { provider: account.provider, kind: account.kind, label: account.label },
  });

  // The login an OpenAI or xAI seat signed in to, which hostd holds. After
  // the row, so a refusal above leaves it for the bots still on it, and best
  // effort, because the account is gone either way: a hostd that is down now
  // leaves a directory nothing can mount again, not a credential in use.
  if (signsInByDevice(account) && deps.logins) {
    await deps.logins.forgetLogin(account.id, input.actor).catch((error: unknown) => {
      const reason = error instanceof Error ? error.message.slice(0, 200) : 'hostd did not answer';
      console.warn(`[bridge] model account ${account.id} is removed, but hostd did not forget its login: ${reason}`);
    });
  }

  return { id: account.id };
}

function loginsOf(deps: ModelAccountDeps): ModelAccountLogins {
  if (!deps.logins) throw new ModelAccountRequestError(503, 'this bridge has no hostd to sign in or check with');
  return deps.logins;
}

/**
 * Starts an OpenAI or xAI subscription's sign-in. The answer is the link and
 * one-time code for the operator to enter in their own browser, and it goes
 * nowhere else: not to the audit trail, not to a log.
 */
export async function startSubscriptionLogin(
  input: { id: string; actor: string },
  deps: ModelAccountDeps,
): Promise<SubscriptionLogin> {
  const account = await accountFor(input.id, deps);
  if (account.kind === 'key') {
    throw new ModelAccountRequestError(400, 'an API key account has nothing to sign in to — its key is the credential');
  }
  if (!signsInByDevice(account)) {
    throw new ModelAccountRequestError(
      400,
      'a Claude subscription does not sign in here — run `claude setup-token` and paste the token it prints on the account',
    );
  }
  return loginsOf(deps).startLogin(account.id, input.actor);
}

export async function subscriptionLoginStatus(id: string, deps: ModelAccountDeps): Promise<SubscriptionLogin> {
  const account = await accountFor(id, deps);
  if (!signsInByDevice(account)) return { state: 'signed-out' };
  return loginsOf(deps).loginStatus(account.id);
}

/**
 * Runs the account's CLI with a one-line prompt, with the credential a
 * session on it would get, and keeps what happened on the row — so the
 * accounts step can say ✓ and when, or × and the CLI's own words.
 */
export async function verifyModelAccount(
  input: { id: string; actor: string },
  deps: ModelAccountDeps,
): Promise<AccountCheck & { account: ModelAccount }> {
  const account = await accountFor(input.id, deps);
  const check = await loginsOf(deps).verifyAccount(account.id, input.actor);

  // hostd scrubbed it already. The secret is here too, and this is the copy
  // that is kept and shown, so it is taken out once more by value.
  const secret = (await deps.secrets.get(modelAccountRef(account.id)).catch(() => null)) ?? '';
  const message = scrubSecret(check.message, secret);
  const recorded = await deps.accounts.recordVerification(account.id, {
    checkedAt: check.checkedAt,
    error: check.ok ? null : message,
  });
  return { ok: check.ok, message, checkedAt: check.checkedAt, account: recorded };
}

/**
 * Whether one model family on the account answers again: the one-line prompt
 * of `verifyModelAccount`, sent to a model of that family, for the check that
 * clears a family's usage-limit hold
 * (docs/adr/0115-a-usage-limit-that-names-a-model-family-holds-only-that-family.md).
 * On 2026-12-18 the check of a Fable hold called Haiku, which answered, and
 * the held Fable task started into the same limit every 20 minutes.
 *
 * The model is the one the first held seat (by id) in the family thinks with;
 * a `newest:` alias is resolved against what the account lists now, and with
 * no seat, or none that resolves, `newest:<family>` is. Nothing is recorded on
 * the account: a family at its limit is not the account failing, and writing
 * that on it would show the whole account broken in Settings. A model that
 * cannot be had is a failed answer naming no limit, so the hold stands.
 */
export async function checkAccountModel(
  input: { id: string; family: string; seats: readonly { id: string; model: string }[]; actor: string },
  deps: ModelAccountDeps,
): Promise<AccountCheck> {
  const account = await accountFor(input.id, deps);
  const checkedAt = () => new Date().toISOString();
  const seat = [...input.seats]
    .filter((one) => familyOfModel(one.model, account.provider) === input.family)
    .sort((a, b) => a.id.localeCompare(b.id))[0];
  const wanted = [seat?.model, `newest:${input.family}`].filter((one): one is string => Boolean(one));

  let model: string | null = null;
  let why = `no ${input.family} model to check on this account`;
  let listed: AvailableModel[] | null = null;
  for (const configured of wanted) {
    if (!isAlias(configured)) {
      model = configured;
      break;
    }
    try {
      listed ??= (await listAccountModels(account.id, deps)).models;
      const resolved = resolveModel(configured, listed).resolved;
      if (familyOfModel(resolved, account.provider) === input.family) {
        model = resolved;
        break;
      }
    } catch (error) {
      why = error instanceof Error ? error.message : String(error);
    }
  }
  if (!model) return { ok: false, message: `the ${input.family} check could not choose a model: ${why}`, checkedAt: checkedAt() };

  const check = await loginsOf(deps).verifyAccount(account.id, input.actor, { model });
  // hostd scrubbed it already; once more by value, as `verifyModelAccount` does.
  const secret = (await deps.secrets.get(modelAccountRef(account.id)).catch(() => null)) ?? '';
  return { ok: check.ok, message: scrubSecret(check.message, secret), checkedAt: check.checkedAt };
}

/** One model a picker can offer. */
export interface ListedModel {
  id: string;
  /** When the provider says it was released, or null when it does not say. */
  createdAt: string | null;
  /** The one the provider uses unasked. Only grok marks one. */
  isDefault: boolean;
}

/** What `GET /v1/model-accounts/:id/models` answers, for every kind of account. */
export interface AccountModels {
  /** Newest first by date; the provider's default first when nothing is dated. */
  models: ListedModel[];
  /** The `newest:` families this account can resolve: offered only when the list has one in the family. */
  aliases: string[];
}

/**
 * The models a stored account can call, for a picker that has to offer real
 * ones and say what `newest:opus` is today.
 *
 * Every account answers. A key is asked with the key already stored; a Claude
 * subscription with its setup token, which lists the same way; an xAI
 * subscription through hostd, which runs `grok models` with the seat's login;
 * an OpenAI subscription lists nothing and floats nothing, because codex has
 * nothing that lists what a ChatGPT plan can call. No secret is part of the
 * answer.
 *
 * A list that could not be had is a 502 in the provider's words, scrubbed —
 * not an empty list, which would read as "this account can call nothing" and
 * leave a picker offering only what was already stored.
 */
export async function listAccountModels(id: string, deps: ModelAccountDeps): Promise<AccountModels> {
  const account = await accountFor(id, deps);

  if (account.kind === 'subscription' && account.provider === 'openai') return { models: [], aliases: [] };

  let listed: AvailableModel[];
  if (account.kind === 'subscription' && account.provider === 'xai') {
    // hostd's words and status travel as they are: a seat that is not signed
    // in is a 502 saying so, and hostd not answering is one too.
    listed = (await loginsOf(deps).accountModels(account.id)).models;
  } else {
    const seat = account.kind === 'subscription';
    const secret = ((await deps.secrets.get(modelAccountRef(account.id))) ?? '').trim();
    if (!secret) {
      throw new ModelAccountRequestError(
        409,
        seat
          ? 'this subscription has no token stored, so its models cannot be listed — ' +
              'paste the one `claude setup-token` prints'
          : 'this account has no key stored, so its models cannot be listed',
      );
    }
    const load = () => deps.listModels(account.provider, secret, undefined, { auth: seat ? 'oauth' : 'key' });
    try {
      listed = deps.cache ? await deps.cache.modelsFor(modelListKey(account.id, secret), load) : await load();
    } catch (error) {
      const raw = error instanceof Error ? error.message : `${PROVIDER_NAME[account.provider]} did not list models`;
      throw new ModelAccountRequestError(502, scrubSecret(raw, secret));
    }
  }

  return {
    models: sortNewestFirst(listed).map((model) => ({
      id: model.id,
      createdAt: model.createdAt ?? null,
      isDefault: model.isDefault === true,
    })),
    aliases: aliasesFor(account).filter((alias) => {
      const family = aliasFamily(alias);
      return family !== null && newestIn(family, listed) !== null;
    }),
  };
}

/** The engine whose `newest:` families include this one, or null for a family no engine floats. */
function engineOfFamily(family: string): EngineName | null {
  for (const [engine, families] of Object.entries(ALIAS_FAMILIES) as [EngineName, string[] | undefined][]) {
    if (families?.includes(family)) return engine;
  }
  return null;
}

function familyInWords(family: string): string {
  return family.charAt(0).toUpperCase() + family.slice(1);
}

/** What `GET` and `PUT /v1/model-fallbacks` answer: the saved map, as the starts read it. */
export interface ModelFallbacks {
  fallbacks: Record<string, string>;
}

export async function readModelFallbacks(deps: ModelAccountDeps): Promise<ModelFallbacks> {
  return { fallbacks: parseModelFallbacks(await (deps.fallbackStore ?? STORED_FALLBACKS).read()) };
}

/**
 * Saves the held-family fallbacks: while a family's `model-limit` row fails,
 * its seats start on the newest model of its fallback family on their own
 * account (docs/adr/0116-a-held-family-runs-its-seats-on-a-fallback-family.md).
 *
 * Refused, with nothing saved: a family no engine floats; a pair from two
 * engines, or from an engine with one family (codex and grok hold the whole
 * account, so there is nothing to stand in on); a family mapped to itself;
 * and a fallback an account cannot call where a seat in the family thinks
 * with that account now. A seat would otherwise wait on a fallback its
 * account cannot reach, or, worse, start on a quieter model than anyone set.
 * An account whose list cannot be had is a refusal too, not a pass. An empty
 * object clears the setting.
 */
export async function saveModelFallbacks(input: { fallbacks: unknown; actor: string }, deps: ModelAccountDeps): Promise<ModelFallbacks> {
  const store = deps.fallbackStore ?? STORED_FALLBACKS;
  const raw = input.fallbacks;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ModelAccountRequestError(400, 'send the fallbacks as an object of family to family: { "fable": "opus" }');
  }
  const wanted: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== 'string') throw new ModelAccountRequestError(400, `the fallback for ${key} must be a family's name`);
    const family = key.trim().toLowerCase();
    const fallback = value.trim().toLowerCase();
    const engine = engineOfFamily(family);
    const fallbackEngine = engineOfFamily(fallback);
    const known = Object.values(ALIAS_FAMILIES).flat().join(', ');
    if (!engine) throw new ModelAccountRequestError(400, `${key} is not a model family OpenADLC knows (${known})`);
    if (!fallbackEngine) throw new ModelAccountRequestError(400, `${value} is not a model family OpenADLC knows (${known})`);
    if (family === fallback) throw new ModelAccountRequestError(400, `${family} cannot be its own fallback`);
    if (engine !== fallbackEngine) {
      throw new ModelAccountRequestError(400, `${family} and ${fallback} are run by different engines (${engine}, ${fallbackEngine}); a fallback runs on the seat's own account`);
    }
    if ((ALIAS_FAMILIES[engine] ?? []).length < 2) {
      throw new ModelAccountRequestError(400, `${engine} has one model family, whose limit holds the whole account, so it has nothing to fall back on`);
    }
    wanted[family] = fallback;
  }

  // Each account a seat in a family thinks with now has to list its fallback.
  const crew = await store.crew();
  const accounts = new Map<string, Promise<ModelAccount | null>>();
  const accountOf = (id: string) => {
    let found = accounts.get(id);
    if (!found) accounts.set(id, (found = deps.accounts.get(id)));
    return found;
  };
  const listings = new Map<string, Promise<AccountModels>>();
  for (const [family, fallback] of Object.entries(wanted)) {
    const byAccount = new Map<string, string[]>();
    for (const seat of crew) {
      if (!seat.modelAccountId) continue;
      const account = await accountOf(seat.modelAccountId);
      if (!account || familyOfModel(seat.model, account.provider) !== family) continue;
      byAccount.set(account.id, [...(byAccount.get(account.id) ?? []), seat.name]);
    }
    for (const [accountId, seats] of byAccount) {
      const account = (await accountOf(accountId))!;
      const named = `${PROVIDER_NAME[account.provider]} ${account.kind === 'subscription' ? 'subscription' : 'account'} “${account.label}”`;
      let listed = listings.get(accountId);
      if (!listed) listings.set(accountId, (listed = listAccountModels(accountId, deps)));
      let models: AccountModels;
      try {
        models = await listed;
      } catch (error) {
        const why = error instanceof Error ? error.message : String(error);
        const status = error instanceof ModelAccountRequestError ? error.status : 502;
        throw new ModelAccountRequestError(status, `could not check that the ${named} can call ${familyInWords(fallback)}, which ${seats.join(', ')} would fall back on: ${why}`);
      }
      if (!models.aliases.includes(`${MODEL_ALIAS_PREFIX}${fallback}`)) {
        throw new ModelAccountRequestError(
          400,
          `the ${named} has no ${familyInWords(fallback)} model, and ${seats.join(', ')} think${seats.length === 1 ? 's' : ''} with it in ${familyInWords(family)}: ` +
            `it lists ${models.aliases.length > 0 ? models.aliases.join(', ') : 'no newest: family'}`,
        );
      }
    }
  }

  const before = parseModelFallbacks(await store.read());
  await store.write(Object.keys(wanted).length > 0 ? JSON.stringify(wanted) : '', input.actor);
  await deps.recordAudit({
    actor: input.actor,
    action: 'settings.model_fallbacks_set',
    target: MODEL_FALLBACKS_KEY,
    payload: { before, after: wanted },
  });
  // The cards and the blocked seats read it: ask the checks again.
  deps.changed?.();
  return { fallbacks: wanted };
}

export function registerModelAccountRoutes(router: Router, deps: ModelAccountDeps = defaultModelAccountDeps()): void {
  // A held family's fallback (docs/adr/0116); an admin's, as every route not
  // listed in roles.ts is.
  router.get('/v1/model-fallbacks', async () => readModelFallbacks(deps));
  router.add('PUT', '/v1/model-fallbacks', async ({ body, identity }) => {
    const input = await body<{ fallbacks?: unknown }>();
    return saveModelFallbacks({ fallbacks: input.fallbacks, actor: identity }, deps);
  });

  router.get('/v1/model-accounts', async () => {
    const accounts = await deps.accounts.list();
    return { accounts };
  });

  const told = <T>(result: T): T => {
    deps.changed?.();
    return result;
  };

  router.post('/v1/model-accounts', async ({ body, identity }) => {
    const input = await body<{ provider?: unknown; kind?: unknown; label?: unknown; key?: unknown }>();
    return told(await addModelAccount(
      {
        provider: text(input.provider),
        kind: text(input.kind),
        label: text(input.label),
        ...(input.key !== undefined ? { key: text(input.key) } : {}),
        actor: identity,
      },
      deps,
    ));
  });

  router.get('/v1/model-accounts/:id/models', async ({ params }) => {
    return listAccountModels(params.id ?? '', deps);
  });

  router.post('/v1/model-accounts/:id/key', async ({ params, body, identity }) => {
    const input = await body<{ key?: unknown }>();
    return told(await replaceModelAccountKey({ id: params.id ?? '', key: text(input.key), actor: identity }, deps));
  });

  router.post('/v1/model-accounts/:id/remove', async ({ params, identity }) => {
    return told(await removeModelAccount({ id: params.id ?? '', actor: identity }, deps));
  });

  router.post('/v1/model-accounts/:id/login', async ({ params, identity }) => {
    return startSubscriptionLogin({ id: params.id ?? '', actor: identity }, deps);
  });

  router.get('/v1/model-accounts/:id/login', async ({ params }) => {
    const login = await subscriptionLoginStatus(params.id ?? '', deps);
    // The accounts step asks this while a sign-in finishes; the moment it has
    // is the moment the account's card can go.
    return login.state === 'signed-in' ? told(login) : login;
  });

  router.post('/v1/model-accounts/:id/verify', async ({ params, identity }) => {
    const verified = told(await verifyModelAccount({ id: params.id ?? '', actor: identity }, deps));
    deps.verified?.();
    return verified;
  });
}
