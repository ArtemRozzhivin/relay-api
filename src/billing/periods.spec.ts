import { describe, expect, it } from 'vitest';
import { dayOf, monthOf, toMicros } from './periods.js';

describe('the periods an allowance and a budget are counted in', () => {
  it.each([
    ['2026-12-09T15:00:00Z', '2026-12', '2027-01-01T00:00:00.000Z'],
    ['2027-01-31T23:59:59Z', '2027-01', '2027-02-01T00:00:00.000Z'],
    ['2028-02-29T12:00:00Z', '2028-02', '2028-03-01T00:00:00.000Z'],
  ])('puts %s in %s, which resets at %s', (at, period, resetsAt) => {
    expect(monthOf(new Date(at))).toEqual({
      period,
      resetsAt: new Date(resetsAt),
    });
  });

  // In UTC whatever the server's timezone: 23:30 in New York on the 9th is
  // the 10th.
  it('takes the day in UTC', () => {
    expect(dayOf(new Date('2026-12-09T23:30:00-05:00'))).toEqual(
      new Date('2026-12-10T00:00:00Z'),
    );
  });

  it('counts dollars in whole millionths', () => {
    expect(toMicros(0.0128)).toBe(12_800n);
    expect(toMicros(0.0000064)).toBe(6n);
    expect(toMicros(2)).toBe(2_000_000n);
  });
});
