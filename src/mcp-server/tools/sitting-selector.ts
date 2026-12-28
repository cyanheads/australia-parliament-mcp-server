/** Resolve the two Hansard identifier forms and distinguish a missing day from a stale position. */
import { validationError } from '@cyanheads/mcp-ts-core/errors';
import { lookupSitting } from '../../services/hansard/hansard-service.js';
import { normalizePositionId } from '../../services/hansard/parse-sitting.js';
import {
  COVERAGE_START,
  DateSchema,
  type House,
  houseLabels,
} from '../../services/hansard/types.js';
import { getMirrorService } from '../../services/mirror/mirror-service.js';

/** Notice for dates that precede the supported Hansard archive. */
export const hansardCoverageNotice = `Hansard coverage begins on ${COVERAGE_START}.`;

/** Describe the publication boundary for the selected house. */
export function hansardLatestListedNotice(house: House, latest: string) {
  return `Latest listed Hansard for ${houseLabels[house]}: ${latest}. Later sittings may not be published yet.`;
}

function invalidSelector() {
  return validationError(
    'Use a house and date, or a house-qualified ID such as representatives/2026-11-26.3.3.',
    { reason: 'invalid_id' },
  );
}
function calendarDate(date: string) {
  if (!DateSchema.safeParse(date).success)
    throw validationError('Use a real calendar date in YYYY-MM-DD form.', {
      reason: 'invalid_date',
    });
  return date;
}
export function dateRange(from?: string, until?: string) {
  if (from) calendarDate(from);
  if (until) calendarDate(until);
  if (from && until && from > until)
    throw validationError('The start date must be on or before the end date.', {
      reason: 'invalid_date',
    });
}
export function sittingKey(
  house: House | undefined,
  date: string | undefined,
  id: string | undefined,
) {
  if (id !== undefined) {
    if (house || date) throw invalidSelector();
    const position = normalizePositionId(id);
    if (!position) throw invalidSelector();
    calendarDate(position.date);
    return { key: { house: position.house, date: position.date }, id: position.id };
  }
  if (!house || !date) throw invalidSelector();
  return { key: { house, date: calendarDate(date) }, id: null };
}
export async function readSitting(key: { house: House; date: string }, signal: AbortSignal) {
  if (key.date < COVERAGE_START)
    return {
      day: null,
      before: null,
      after: null,
      staleFetchedOn: null,
      notices: [hansardCoverageNotice],
    };
  const stored = await getMirrorService()?.lookup(key);
  const result = await lookupSitting(key, signal, stored);
  const notices: string[] = [];
  if (!result.day) {
    // The listing is nonempty, and the lookup rejects a listed date with a missing file.
    notices.push(
      result.before && !result.after
        ? hansardLatestListedNotice(key.house, result.before)
        : 'The archive has no sitting in this house on that date. Use the adjacent sitting dates or auparl_list_reference.',
    );
  }
  if (result.staleFetchedOn)
    notices.push(
      `The source could not refresh this sitting. This result uses the copy fetched on ${result.staleFetchedOn}.`,
    );
  return { ...result, notices };
}
