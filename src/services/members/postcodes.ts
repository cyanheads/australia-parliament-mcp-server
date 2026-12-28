/**
 * @fileoverview Current AEC postcode crosswalk from OpenAustralia.
 * @module services/members/postcodes
 */
import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import Papa from 'papaparse';
import { z } from 'zod';
import { readSource } from '../source-http.js';
import { DailySnapshot } from './daily-snapshot.js';
import type { MemberSnapshot } from './member-snapshot.js';

const url =
  'https://raw.githubusercontent.com/openaustralia/openaustralia-parser/main/data/postcodes.csv';
const mapSchema = z.object({
  fetched_at: z.iso.datetime(),
  refresh_day: z.iso.date(),
  pairs: z.array(z.tuple([z.string().regex(/^[0-9]{4}$/u), z.string().trim().min(1)])).min(1),
});

function index(data: z.infer<typeof mapSchema>, notices: string[]) {
  const seats = new Map<string, Set<string>>();
  for (const [code, seat] of data.pairs) {
    const group = seats.get(code) ?? new Set<string>();
    group.add(seat);
    seats.set(code, group);
  }
  return { seats, notices };
}

/** Fetch only for postcode calls. Discard the whole update if any row is malformed. */
export function postcodeCache(path: string) {
  return new DailySnapshot({
    name: 'postcodes',
    path,
    timeoutMs: 10_000,
    schema: mapSchema,
    current: () => true,
    async load(day, signal) {
      const response = await readSource(url, signal);
      if (response.status !== 200)
        throw serviceUnavailable('The postcode map is unavailable.', {
          reason: 'upstream_unavailable',
        });
      const {
        data: [header, ...pairs],
        errors,
      } = Papa.parse<string[]>(response.text, { skipEmptyLines: true });
      if (
        errors.length ||
        header?.length !== 2 ||
        header[0] !== 'postcode' ||
        header[1] !== 'electorate'
      ) {
        throw serviceUnavailable('The postcode map is not a valid postcode and electorate CSV.', {
          reason: 'upstream_format',
          retryable: false,
        });
      }
      return mapSchema.parse({ pairs, refresh_day: day, fetched_at: new Date().toISOString() });
    },
    project: index,
  });
}

const list = new Intl.ListFormat('en-AU');

/** Check seat coverage before applying user filters so they cannot imply a vacancy. */
export function postcodeSeats(
  code: string,
  map: ReturnType<typeof index>,
  snapshot: MemberSnapshot,
) {
  const notices = [...map.notices];
  const seats = map.seats.get(code) ?? new Set<string>();
  if (!seats.size) {
    notices.push(`Postcode ${code} is not listed. The map may omit post office box postcodes.`);
    return { seats, notices, occupied: false };
  }
  if (seats.size > 1)
    notices.push(
      `Postcode ${code} covers parts of ${list.format(seats)}. The street address decides which.`,
    );
  let occupied = false;
  for (const seat of seats) {
    if (snapshot.hasSittingMember(seat)) occupied = true;
    else if (
      snapshot.references.electorates.some((row) => row.name === seat && row.ceased === null)
    )
      notices.push(`No sitting House member is recorded for ${seat}.`);
    else
      notices.push(
        `${seat} is not listed as a current electorate in the member snapshot. The postcode map may use different boundaries.`,
      );
  }
  return { seats, notices, occupied };
}
