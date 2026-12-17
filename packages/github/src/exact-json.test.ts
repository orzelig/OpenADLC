import { describe, expect, it } from 'vitest';
import { parseGitHubJson } from './exact-json.js';

describe('reading GitHub’s JSON with its large integers exact', () => {
  it('keeps an integer past 2^53 as its digits, and everything else as JSON.parse reads it', () => {
    expect(parseGitHubJson('[{"id":3860046735346761733,"n":42,"f":1.5}]')).toEqual([{ id: '3860046735346761733', n: 42, f: 1.5 }]);
    // What JSON.parse alone gives: another delivery, and the reason for the 404s.
    expect(String((JSON.parse('{"id":3860046735346761733}') as { id: number }).id)).not.toBe('3860046735346761733');
  });

  it('leaves the largest safe integer a number', () => {
    expect((parseGitHubJson('{"id":9007199254740991}') as { id: unknown }).id).toBe(9007199254740991);
  });

  it('keeps the digits of a negative integer past 2^53', () => {
    expect((parseGitHubJson('{"n":-9007199254740993}') as { n: unknown }).n).toBe('-9007199254740993');
  });

  it('leaves a large exponent or fraction a number', () => {
    expect(parseGitHubJson('{"e":1e20,"g":12345678901234567890.5}')).toEqual({ e: 1e20, g: 12345678901234567890.5 });
  });

  it('leaves a string of digits, and the structure around it, as it was', () => {
    expect(parseGitHubJson('{"id":"3860046735346761733","nested":{"list":[1,true,null,"x"]}}')).toEqual({
      id: '3860046735346761733',
      nested: { list: [1, true, null, 'x'] },
    });
  });

  it('throws on text that is not JSON, as JSON.parse does', () => {
    expect(() => parseGitHubJson('<html>')).toThrow(SyntaxError);
  });
});
