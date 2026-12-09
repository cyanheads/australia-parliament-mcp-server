/** Matches the House's second venue against the trailing parsed proceedings. */
import { isDeepStrictEqual } from 'node:util';
import type { SittingDay, Venue } from './types.js';
import { type Element, elements, xmlRoot, xmlText } from './xml.js';

/**
 * openaustralia-parser builds each heading with strip_tags, which deletes line breaks rather than
 * spacing them, so a break inside an origxml title (`N<inline>o</inline>⏎<inline>. 3)`) joins.
 */
const foldTitle = (title: string): string =>
  title
    .replace(/[\r\n]/gu, '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/gu, ' ')
    .trim();

// OpenAustralia's HansardRewriter runs on sittings from 2011-05-10 onward.
const REWRITER_START_DATE = '2011-05-10';
const SUBDEBATE_TAGS: ReadonlySet<string> = new Set([
  'subdebate.1',
  'subdebate.2',
  'subdebate.3',
  'subdebate.4',
]);
const REWRITTEN_EMITTING_TAGS: ReadonlySet<string> = new Set([
  'speech',
  'question',
  'answer',
  'division',
]);
const LEGACY_EMITTING_TAGS: ReadonlySet<string> = new Set([
  ...REWRITTEN_EMITTING_TAGS,
  'talk',
  'motionnospeech',
  'para',
  'motion',
  'interjection',
  'quote',
  'list',
  'interrupt',
  'amendments',
  'table',
  'separator',
  'continue',
]);

/** Checks whether an unannotated parsed sitting still matches its last verified copy. */
export function matchesParsedSitting(parsed: SittingDay, verified: SittingDay): boolean {
  return isDeepStrictEqual(parsed, applyHouseVenue(verified));
}

/**
 * Folds a debate's `[...primaries, ...cognates]` title tuple, or null if debateinfo is malformed.
 * Every direct `debateinfo > title` is a primary part in source order, as openaustralia-parser joins
 * them with `; ` before appending cognate titles. No primary title, or a part that folds empty, is
 * malformed.
 */
function debateTitles(debate: Element): string[] | null {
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
  return primary.length > 0 && titles.every(Boolean) ? titles : null;
}

function sameTuple(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

/** Whether a debate contains any tag openaustralia-parser emits, recursing only into subdebates. */
function hasEmittingContent(node: Element, emittingTags: ReadonlySet<string>): boolean {
  for (const child of elements(node.children)) {
    if (emittingTags.has(child.tag)) return true;
    if (SUBDEBATE_TAGS.has(child.tag) && hasEmittingContent(child, emittingTags)) return true;
  }
  return false;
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
  const [secondVenue] = second;
  if (!secondVenue) return Number.POSITIVE_INFINITY;

  const emittingTags =
    secondVenue.tag === 'maincomm.xscript' && day.date < REWRITER_START_DATE
      ? LEGACY_EMITTING_TAGS
      : REWRITTEN_EMITTING_TAGS;
  const debates = elements(secondVenue.children, 'debate');
  const titleTuples: string[][] = [];
  for (const debate of debates) {
    const titles = debateTitles(debate);
    if (!titles) return null;
    if (!hasEmittingContent(debate, emittingTags)) continue;
    const previous = titleTuples.at(-1);
    if (previous && sameTuple(previous, titles)) continue;
    titleTuples.push(titles);
  }
  const major = day.headings.filter(({ level }) => level === 'major');
  if (titleTuples.length === 0 || titleTuples.length > major.length) return null;
  const trailing = major.slice(-titleTuples.length);
  if (
    !titleTuples.every((titles, index) => {
      const candidate = trailing[index]?.title.split(';').map(foldTitle);
      return candidate !== undefined && sameTuple(titles, candidate);
    })
  )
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
