import { BadRequestException } from '@nestjs/common';
import { resolveRentalPeriod } from './rental-period';
import { INVALID_RENTAL_PERIOD } from './telegram.constants';

// 2026-11-28 13:00 in Tashkent
const NOW = new Date('2026-11-28T08:00:00Z');

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    if (error instanceof BadRequestException) {
      return (error.getResponse() as { code?: string }).code;
    }
    throw error;
  }

  return undefined;
}

describe('resolveRentalPeriod', () => {
  it('no dates → null (a catalog without a period)', () => {
    expect(resolveRentalPeriod(undefined, undefined, NOW)).toBeNull();
  });

  it('prices the period by the rental rules: 1 → 3 December is 2 days, noon to noon', () => {
    const period = resolveRentalPeriod('2026-12-01', '2026-12-03', NOW);

    expect(period).toMatchObject({
      startDate: '2026-12-01',
      endDate: '2026-12-03',
      days: 2,
    });
    // noon in Asia/Tashkent (UTC+5) = 07:00 UTC
    expect(period?.range.from.toISOString()).toBe('2026-12-01T07:00:00.000Z');
    expect(period?.range.to.toISOString()).toBe('2026-12-03T07:00:00.000Z');
  });

  it('allows starting today and the longest and farthest booking', () => {
    expect(resolveRentalPeriod('2026-11-28', '2026-11-29', NOW)?.days).toBe(1);
    expect(resolveRentalPeriod('2026-12-01', '2026-12-31', NOW)?.days).toBe(30);
    // 28 Nov + 180 days
    expect(resolveRentalPeriod('2027-05-27', '2027-05-28', NOW)).not.toBeNull();
  });

  it.each([
    ['only the start', '2026-12-01', undefined],
    ['only the end', undefined, '2026-12-03'],
    ['a start in the past', '2026-11-27', '2026-11-29'],
    ['an end equal to the start', '2026-12-01', '2026-12-01'],
    ['an end before the start', '2026-12-05', '2026-12-01'],
    ['more than 30 days', '2026-12-01', '2027-01-01'],
    ['a start more than 180 days ahead', '2027-05-28', '2027-05-30'],
    ['a date that does not exist', '2026-02-31', '2026-03-03'],
  ])('refuses %s with INVALID_RENTAL_PERIOD', (_name, start, end) => {
    expect(codeOf(() => resolveRentalPeriod(start, end, NOW))).toBe(
      INVALID_RENTAL_PERIOD,
    );
  });
});
