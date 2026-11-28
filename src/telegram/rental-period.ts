import { BadRequestException } from '@nestjs/common';
import {
  addLocalDays,
  plannedDays,
  rentalBoundary,
  todayLocalDate,
} from '../rental/rental-days';
import { INVALID_RENTAL_PERIOD, RENTAL_SHOP } from './telegram.constants';

/** A booking period a customer asked for, already checked against the shop limits. */
export interface RentalPeriod {
  /** Local dates `YYYY-MM-DD` */
  startDate: string;
  endDate: string;
  /** Days priced, by the rental rules (end date = return before noon) */
  days: number;
  /** Busy-window of the booking: noon to noon, as `Rental` stores it */
  range: { from: Date; to: Date };
}

export const invalidPeriod = (message: string): BadRequestException =>
  new BadRequestException({ code: INVALID_RENTAL_PERIOD, message });

/** Noon of a local date; a date that does not exist (2026-02-31) is a 400. */
export function boundaryOrThrow(date: string): Date {
  try {
    return rentalBoundary(date);
  } catch {
    throw invalidPeriod('Invalid date');
  }
}

/**
 * Checks the dates against the shop limits (docs/telegram-shop/RENTAL-PLAN.md, decision 7):
 * start not in the past (salon time zone), end after start, at most `MAX_DAYS` long,
 * start at most `MAX_START_AHEAD_DAYS` ahead. No dates → `null` (a catalog without a period).
 */
export function resolveRentalPeriod(
  startDate: string | undefined,
  endDate: string | undefined,
  now: Date = new Date(),
): RentalPeriod | null {
  if (!startDate && !endDate) return null;
  if (!startDate || !endDate) {
    throw invalidPeriod('Both startDate and endDate are required');
  }
  const from = boundaryOrThrow(startDate);
  const to = boundaryOrThrow(endDate);
  const today = todayLocalDate(now);

  if (startDate < today) throw invalidPeriod('Start date is in the past');
  if (endDate <= startDate) {
    throw invalidPeriod('End date must be after the start date');
  }
  if (startDate > addLocalDays(today, RENTAL_SHOP.MAX_START_AHEAD_DAYS)) {
    throw invalidPeriod(
      `Start date is more than ${RENTAL_SHOP.MAX_START_AHEAD_DAYS} days ahead`,
    );
  }
  const days = plannedDays(from, to);
  if (days > RENTAL_SHOP.MAX_DAYS) {
    throw invalidPeriod(`A booking is at most ${RENTAL_SHOP.MAX_DAYS} days`);
  }

  return { startDate, endDate, days, range: { from, to } };
}
