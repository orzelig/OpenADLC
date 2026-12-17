/**
 * GitHub's JSON, read so that an integer past `Number.MAX_SAFE_INTEGER` keeps
 * its digits.
 *
 * GitHub's webhook delivery ids are about 3.86e18. `JSON.parse` rounded them to
 * the nearest double, which ends in "00", and every redelivery the bridge asked
 * for named a delivery that did not exist: GitHub answered 404 to all of them
 * (#443, #447). The digits are gone by the time anyone reads the parsed value,
 * so they are kept here, where the text is parsed.
 *
 * It is `JSON.parse` with a reviver that reads the value's source text
 * (`context.source`, which Node 22's `JSON.parse` hands a reviver). An integer
 * that is not a safe integer comes back as its decimal digits, a string. Every
 * other value — a safe integer, a fraction, an exponent, a string — comes back
 * exactly as `JSON.parse` returns it. A reader that expects a number refuses
 * the string rather than sending a wrong id back. On a runtime that gives no
 * source, the value stays the rounded number, and a reader that holds ids as
 * digits (`app-hook.ts`) refuses it as not a safe integer.
 */
export function parseGitHubJson(text: string): unknown {
  return JSON.parse(text, (_key: string, value: unknown, context?: { source?: unknown }) => {
    if (typeof value !== 'number' || Number.isSafeInteger(value)) return value;
    const source = context?.source;
    return typeof source === 'string' && /^-?\d+$/.test(source) ? source : value;
  });
}
