import { AUTH_THROTTLE } from '@auth/auth-throttle';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/**
 * Per IP (the form is public, there is no user yet). They override the `ip` throttler of
 * `authThrottleOptions`; the `login` one is skipped on the controller. Approved exception to
 * the «throttle only on auth routes» rule, 2026-12-01 (docs/store-registration/PLAN.md).
 */
/** Sending an application: a person does it once or twice */
export const APPLICATION_CREATE_THROTTLE = {
  [AUTH_THROTTLE.IP]: { limit: 5, ttl: HOUR_MS },
};

/** Fixing a rejected application */
export const APPLICATION_UPDATE_THROTTLE = {
  [AUTH_THROTTLE.IP]: { limit: 10, ttl: HOUR_MS },
};

/** The status screen polls every ~30 s */
export const APPLICATION_STATUS_THROTTLE = {
  [AUTH_THROTTLE.IP]: { limit: 60, ttl: MINUTE_MS },
};
