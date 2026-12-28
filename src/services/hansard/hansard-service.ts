/** Fetches archive files and serves cached live sitting lookups. */
import { McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { canberraDate } from '../canberra-date.js';
import { readSource } from '../source-http.js';
import { parseSitting } from './parse-sitting.js';
import {
  COVERAGE_START,
  DateSchema,
  type House,
  type SittingDay,
  type SittingKey,
} from './types.js';
import { applyHouseVenue, matchesParsedSitting } from './venue.js';
import { sourceFormat } from './xml.js';

type ArchiveSource = 'parsed' | 'original';
export type ListedSitting = { date: string; modified: string };
type Nearest = { before: string | null; after: string | null };
export type SittingLookup = Nearest & { day: SittingDay | null; staleFetchedOn: string | null };
type CacheEntry<T> = { expiresAtMs: number; value: T };
type Flight<T> = { promise: Promise<T>; controller: AbortController; callers: number };

const hourMs = 3_600_000;
const dayMs = 24 * hourMs;
const cachedDays = new Map<string, CacheEntry<SittingDay> & { fetchedOn: string }>();
const dayFlights = new Map<string, Flight<SittingLookup>>();
const listings = new Map<House, CacheEntry<ListedSitting[]>>();
const listingFlights = new Map<House, Flight<ListedSitting[]>>();

function directory(house: House, source: ArchiveSource): string {
  return `https://data.openaustralia.org.au/${source === 'parsed' ? 'scrapedxml' : 'origxml'}/${house}_debates/`;
}

/** Reads a parsed or official file with caller-supplied conditional validators. */
export function fetchSittingFile(
  key: SittingKey,
  signal: AbortSignal,
  headers?: Parameters<typeof readSource>[2],
  source: ArchiveSource = 'parsed',
) {
  return readSource(
    `${directory(key.house, source)}${encodeURIComponent(key.date)}.xml`,
    signal,
    headers,
  );
}

/** Parses the archive's Apache directory rows and retains their modification marker. */
function parseSittingListing(html: string): ListedSitting[] {
  const listed = new Map<string, string>();
  const links = html.matchAll(
    /<a\b[^>]*\bhref=["'](\d{4}-\d{2}-\d{2})\.xml["'][^>]*>[^<]*<\/a>([^\r\n]*?)(?=<\/tr\s*>|\r?\n|$)/gi,
  );
  for (const [, date, columns] of links) {
    if (!date || !columns || !DateSchema.safeParse(date).success)
      sourceFormat('A Hansard listing has an invalid sitting date.');
    const modified = /(?:\d{4}-\d{2}-\d{2}|\d{2}-[a-z]{3}-\d{4})\s+\d{2}:\d{2}(?::\d{2})?/i.exec(
      columns.replace(/<[^>]*>/g, ' '),
    )?.[0];
    if (!modified || listed.has(date))
      sourceFormat('A Hansard listing has a missing modification date or repeated sitting.');
    listed.set(date, modified);
  }
  if (listed.size === 0)
    sourceFormat('The Hansard archive returned an unrecognized or empty directory listing.');
  return [...listed]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, modified]) => ({ date, modified }));
}

/** Reads a fresh listing for mirror synchronization. */
export async function listSittings(
  house: House,
  signal: AbortSignal,
  source: ArchiveSource = 'parsed',
): Promise<ListedSitting[]> {
  const response = await readSource(directory(house, source), signal);
  if (response.status !== 200)
    throw serviceUnavailable('The Hansard directory listing is unavailable.', {
      reason: 'upstream_unavailable',
    });
  return parseSittingListing(response.text);
}

/** Returns the closest listed date strictly before and after the requested date. */
function nearestSittings(list: ListedSitting[], date: string): Nearest {
  let before: string | null = null;
  let after: string | null = null;
  for (const { date: candidate } of list) {
    if (candidate < date && (!before || candidate > before)) before = candidate;
    if (candidate > date && (!after || candidate < after)) after = candidate;
  }
  return { before, after };
}

/** Lists parsed dates for reference and nearest-date recovery with shared refreshes. */
export async function cachedSittingListing(
  house: House,
  signal: AbortSignal,
): Promise<ListedSitting[]> {
  signal.throwIfAborted();
  const previous = listings.get(house);
  if (previous && previous.expiresAtMs > Date.now()) return previous.value;
  return await coalesce(listingFlights, house, signal, async (sharedSignal) => {
    const value = await listSittings(house, sharedSignal);
    listings.set(house, { value, expiresAtMs: Date.now() + hourMs });
    return value;
  });
}

/** An indexed day wins; otherwise fetch the day or report verified neighboring dates. */
export async function lookupSitting(
  key: SittingKey,
  signal: AbortSignal,
  indexed?: SittingDay | null,
): Promise<SittingLookup> {
  signal.throwIfAborted();
  const found = (day: SittingDay, staleFetchedOn: string | null = null): SittingLookup => ({
    day,
    before: null,
    after: null,
    staleFetchedOn,
  });
  if (indexed) return found(indexed);
  if (key.date < COVERAGE_START)
    return { day: null, before: null, after: null, staleFetchedOn: null };

  const id = `${key.house}/${key.date}`;
  const cached = cachedDays.get(id);
  if (cached && cached.expiresAtMs > Date.now()) return found(cached.value);
  return await coalesce(dayFlights, id, signal, async (sharedSignal) => {
    try {
      const parsed = await fetchSittingFile(key, sharedSignal);
      if (parsed.status === 404) {
        const listing = await cachedSittingListing(key.house, sharedSignal);
        if (listing.some(({ date }) => date === key.date)) {
          throw serviceUnavailable(
            'The Hansard listing contains this sitting but its file is temporarily unavailable.',
            { reason: 'upstream_unavailable' },
          );
        }
        cachedDays.delete(id);
        return { day: null, staleFetchedOn: null, ...nearestSittings(listing, key.date) };
      }
      if (parsed.status !== 200)
        throw serviceUnavailable('The Hansard archive returned no sitting document.', {
          reason: 'upstream_unavailable',
        });

      const fetchedOn = canberraDate.format(Date.now());
      let day = parseSitting(key, parsed.text);
      if (key.house === 'representatives') {
        try {
          const original = await fetchSittingFile(key, sharedSignal, undefined, 'original');
          if (original.status === 200) day = applyHouseVenue(day, original.text);
        } catch (error) {
          sharedSignal.throwIfAborted();
          if (!(error instanceof McpError)) throw error;
        }
        if (
          !day.venue_known &&
          cached?.value.venue_known &&
          matchesParsedSitting(day, cached.value)
        )
          return found(cached.value, cached.fetchedOn);
      }
      const ageMs = Date.parse(fetchedOn) - Date.parse(key.date);
      const expiresAtMs = Date.now() + (ageMs <= 30 * dayMs ? hourMs : dayMs);
      // Retain at most 32 validated snapshots, including expired entries for error recovery.
      cachedDays.delete(id);
      cachedDays.set(id, { expiresAtMs, value: day, fetchedOn });
      if (cachedDays.size > 32) {
        const oldest = cachedDays.keys().next().value;
        if (oldest) cachedDays.delete(oldest);
      }
      return found(day);
    } catch (error) {
      sharedSignal.throwIfAborted();
      if (cached && error instanceof McpError) return found(cached.value, cached.fetchedOn);
      throw error;
    }
  });
}

function coalesce<K, T>(
  flights: Map<K, Flight<T>>,
  key: K,
  signal: AbortSignal,
  load: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  let flight = flights.get(key);
  if (!flight) {
    const controller = new AbortController();
    const promise = load(
      AbortSignal.any([controller.signal, AbortSignal.timeout(180_000)]),
    ).finally(() => {
      if (flights.get(key)?.controller === controller) flights.delete(key);
    });
    flight = { controller, promise, callers: 0 };
    flights.set(key, flight);
  }

  const shared = flight;
  shared.callers++;
  let abort: (() => void) | undefined;
  return new Promise<T>((resolve, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    shared.promise.then(resolve, reject);
  }).finally(() => {
    if (abort) signal.removeEventListener('abort', abort);
    shared.callers--;
    if (signal.aborted && shared.callers === 0 && flights.get(key) === shared) {
      flights.delete(key);
      shared.controller.abort(signal.reason);
    }
  });
}
