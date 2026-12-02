/** Matches the House's second venue against the trailing parsed proceedings. */
import { isDeepStrictEqual } from 'node:util';
import type { SittingDay, Venue } from './types.js';
import { type Element, elements, xmlRoot, xmlText } from './xml.js';

const foldTitle = (title: string): string =>
  title.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();

/** Checks whether an unannotated parsed sitting still matches its last verified copy. */
export function matchesParsedSitting(parsed: SittingDay, verified: SittingDay): boolean {
  return isDeepStrictEqual(parsed, applyHouseVenue(verified));
}

/** Whether an official debate's primary and cognate titles match a parsed major heading. */
function matchesHeading(debate: Element, heading: string | undefined): boolean {
  const info = elements(debate.children, 'debateinfo');
  const primary = elements(
    info.flatMap(({ children }) => children),
    'title',
  );
  const cognates = info
    .flatMap(({ children }) => elements(children, 'cognate'))
    .flatMap(({ children }) => elements(children, 'cognateinfo'))
    .flatMap(({ children }) => elements(children, 'title'));
  const titles = [...primary, ...cognates].map(({ children }) => foldTitle(xmlText(children)));
  const candidate = heading?.split(';').map(foldTitle);
  return (
    primary.length === 1 &&
    titles.every(Boolean) &&
    candidate?.length === titles.length &&
    titles.every((title, index) => title === candidate[index])
  );
}

/** First ordinal of the second venue, Infinity when none sat, or null when the split is unknown. */
function venueBoundary(day: SittingDay, origXml: string): number | null {
  const children = elements(xmlRoot(origXml, 'hansard').children);
  const header = children.find(({ tag }) => tag === 'session.header');
  const date = xmlText(elements(header?.children ?? [], 'date')).trim();
  const house = xmlText(elements(header?.children ?? [], 'chamber'))
    .trim()
    .toUpperCase();
  const main = children.filter(({ tag }) => tag === 'chamber.xscript');
  const second = children.filter(
    ({ tag }) => tag === 'fedchamb.xscript' || tag === 'maincomm.xscript',
  );
  if (
    date !== day.date ||
    (house !== 'REPS' && house !== 'HOUSE OF REPS' && house !== 'HOUSE OF REPRESENTATIVES') ||
    main.length !== 1 ||
    second.length > 1
  )
    return null;
  if (second.length === 0) return Number.POSITIVE_INFINITY;

  const debates = elements(
    second.flatMap(({ children }) => children),
    'debate',
  );
  const major = day.headings.filter(({ level }) => level === 'major');
  if (debates.length === 0 || debates.length > major.length) return null;
  const trailing = major.slice(-debates.length);
  if (!debates.every((debate, index) => matchesHeading(debate, trailing[index]?.title)))
    return null;
  const first = trailing[0];
  return first && day.divisions.every(({ ordinal }) => ordinal < first.ordinal)
    ? first.ordinal
    : null;
}

/** Reapplies House venue information without reading the parsed transcript again. */
export function applyHouseVenue(day: SittingDay, origXml?: string): SittingDay {
  if (day.house !== 'representatives') return day;
  const boundary = origXml === undefined ? null : venueBoundary(day, origXml);
  const venueAt = (ordinal: number): Venue =>
    boundary === null ? null : ordinal >= boundary ? 'federation_chamber' : 'chamber';
  return {
    ...day,
    venue_known: boundary !== null,
    headings: day.headings.map((heading) => ({ ...heading, venue: venueAt(heading.ordinal) })),
    speeches: day.speeches.map((speech) => ({ ...speech, venue: venueAt(speech.ordinal) })),
    divisions: day.divisions.map((division) => ({ ...division, venue: 'chamber' })),
  };
}
