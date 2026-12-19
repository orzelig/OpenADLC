import { describe, expect, it } from 'vitest';
import { failingRows, parseModelFallbacks, seatRoute } from './model-fallbacks.js';

const fable = { accountId: 'acc', family: 'fable' };
const failing = (...ids: string[]) => failingRows(ids.map((id) => ({ id, state: 'failing' })));

describe('seatRoute', () => {
  it('holds a seat whose family is held when no fallback is set', () => {
    expect(seatRoute(fable, failing('model-limit:acc:fable'), {})).toEqual({ run: 'held', row: 'model-limit:acc:fable' });
  });

  it('stands a seat in on its fallback while its family is held and the fallback is clear', () => {
    expect(seatRoute(fable, failing('model-limit:acc:fable'), { fable: 'opus' })).toEqual({ run: 'stand-in', family: 'fable', fallback: 'opus' });
  });

  it('holds on the family when the fallback is itself held, and never chains to a third family', () => {
    const route = seatRoute(fable, failing('model-limit:acc:fable', 'model-limit:acc:opus'), { fable: 'opus', opus: 'sonnet' });
    expect(route).toEqual({ run: 'held', row: 'model-limit:acc:fable' });
  });

  it('holds when the whole account is held, whatever the fallback', () => {
    expect(seatRoute(fable, failing('model-limit:acc'), { fable: 'opus' })).toEqual({ run: 'held', row: 'model-limit:acc' });
    expect(seatRoute(fable, failing('model-limit:acc', 'model-limit:acc:fable'), { fable: 'opus' })).toEqual({ run: 'held', row: 'model-limit:acc' });
  });

  it('runs the seat on its own model once its family is clear', () => {
    expect(seatRoute(fable, failing('model-limit:acc:opus'), { fable: 'opus' })).toEqual({ run: 'own' });
    expect(seatRoute(fable, failing(), { fable: 'opus' })).toEqual({ run: 'own' });
  });

  it('reads only the seat’s own account', () => {
    expect(seatRoute(fable, failing('model-limit:other:fable', 'model-limit:other'), {})).toEqual({ run: 'own' });
  });

  it('runs a seat with no account or no family on its own model unless the account is held', () => {
    expect(seatRoute({ accountId: null, family: 'fable' }, failing('model-limit:acc:fable'), {})).toEqual({ run: 'own' });
    expect(seatRoute({ accountId: 'acc', family: null }, failing('model-limit:acc:fable'), { fable: 'opus' })).toEqual({ run: 'own' });
  });

  it('ignores a row that is not failing', () => {
    expect(seatRoute(fable, failingRows([{ id: 'model-limit:acc:fable', state: 'ok' }]), {})).toEqual({ run: 'own' });
  });
});

describe('parseModelFallbacks', () => {
  it('reads a family → family map', () => {
    expect(parseModelFallbacks('{"fable":"opus","opus":"Sonnet"}')).toEqual({ fable: 'opus', opus: 'sonnet' });
  });

  it('reads bad JSON, or nothing, as no fallback and never throws', () => {
    expect(parseModelFallbacks('{fable')).toEqual({});
    expect(parseModelFallbacks(null)).toEqual({});
    expect(parseModelFallbacks('[]')).toEqual({});
    expect(parseModelFallbacks('"opus"')).toEqual({});
  });

  it('drops a non-string value and a family mapped to itself, entry by entry', () => {
    expect(parseModelFallbacks('{"fable":"fable","opus":3,"sonnet":"haiku"}')).toEqual({ sonnet: 'haiku' });
  });
});
