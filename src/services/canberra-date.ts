/** @fileoverview Calendar days for parliamentary service and source timestamps.
 * @module services/canberra-date
 */

/** Format a UTC instant as the ISO date in force at Parliament House. */
export const canberraDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Australia/Canberra',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
