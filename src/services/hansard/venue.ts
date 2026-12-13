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
 * Folds a debate or subdebate's `[...primaries, ...cognates]` title tuple, or null if malformed.
 * Every direct `<infoTag> > title` is a primary part in source order, as openaustralia-parser joins
 * them with `; ` before appending cognate titles. No primary title, or a part that folds empty, is
 * malformed.
 */
function headingTitles(node: Element, infoTag: 'debateinfo' | 'subdebateinfo'): string[] | null {
  const info = elements(node.children, infoTag);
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

/**
 * Collects the ordered minor-heading tuple stream (`null` for a direct emission outside any
 * subdebate) for one debate or subdebate, or null if any emitting subdebate has malformed
 * `<subdebateinfo>`.
 */
function minorStream(
  node: Element,
  emittingTags: ReadonlySet<string>,
): (readonly string[] | null)[] | null {
  const stream: (readonly string[] | null)[] = [];
  for (const child of elements(node.children)) {
    if (emittingTags.has(child.tag)) {
      stream.push(null);
    } else if (SUBDEBATE_TAGS.has(child.tag)) {
      const nested = minorStream(child, emittingTags);
      if (!nested) return null;
      if (nested.length === 0) continue;
      const subTitles = headingTitles(child, 'subdebateinfo');
      if (!subTitles) return null;
      for (const tuple of nested) {
        stream.push(tuple === null ? subTitles : [...subTitles, ...tuple]);
      }
    }
  }
  return stream;
}

/** Collapses adjacent equal minor-heading tuples while retaining `null` direct-emission breaks. */
function collapseMinorStream(
  stream: readonly (readonly string[] | null)[],
): (readonly string[] | null)[] {
  const collapsed: (readonly string[] | null)[] = [];
  for (const item of stream) {
    const previous = collapsed.at(-1);
    const same =
      previous !== undefined &&
      (previous === null ? item === null : item !== null && sameTuple(previous, item));
    if (!same) collapsed.push(item);
  }
  return collapsed;
}

/** Resolves a boundary inside a merged major heading, or null when ambiguous or malformed. */
function mergedMajorBoundary(
  day: SittingDay,
  first: SittingDay['headings'][number],
  nextMajorOrdinal: number,
  lastChamberDebate: Element,
  openingSecondDebates: readonly Element[],
  emittingTags: ReadonlySet<string>,
): number | null {
  const chamberStream = minorStream(lastChamberDebate, emittingTags);
  if (!chamberStream || chamberStream.length === 0) return null;
  const secondStream: (readonly string[] | null)[] = [];
  for (const debate of openingSecondDebates) {
    const stream = minorStream(debate, emittingTags);
    if (!stream) return null;
    secondStream.push(...stream);
  }
  const secondFirst = secondStream[0];
  if (!secondFirst) return null;
  const chamberLast = chamberStream.at(-1);
  if (chamberLast && sameTuple(chamberLast, secondFirst)) return null;

  const secondMinors = collapseMinorStream(secondStream).filter((tuple) => tuple !== null);
  if (secondMinors.length === 0) return null;

  const sectionHeadings = day.headings.filter(
    ({ ordinal }) => ordinal > first.ordinal && ordinal < nextMajorOrdinal,
  );
  if (
    sectionHeadings.some(
      ({ level, major_heading_id }) => level !== 'minor' || major_heading_id !== first.id,
    ) ||
    day.speeches.some(
      ({ ordinal, major_heading }) =>
        ordinal > first.ordinal && ordinal < nextMajorOrdinal && major_heading !== first.title,
    ) ||
    day.divisions.some(
      ({ ordinal, major_heading }) =>
        ordinal > first.ordinal && ordinal < nextMajorOrdinal && major_heading !== first.title,
    )
  ) {
    return null;
  }

  if (secondMinors.length > sectionHeadings.length) return null;
  const trailingMinors = sectionHeadings.slice(-secondMinors.length);
  if (
    !secondMinors.every((titles, index) => {
      const candidate = trailingMinors[index]?.title.split(';').map(foldTitle);
      return candidate !== undefined && sameTuple(titles, candidate);
    })
  ) {
    return null;
  }

  const boundary = trailingMinors[0]?.ordinal;
  if (boundary === undefined) return null;
  const hasChamberProceeding =
    day.headings.some(({ ordinal }) => ordinal > first.ordinal && ordinal < boundary) ||
    day.speeches.some(({ ordinal }) => ordinal > first.ordinal && ordinal < boundary) ||
    day.divisions.some(({ ordinal }) => ordinal > first.ordinal && ordinal < boundary);
  return hasChamberProceeding ? boundary : null;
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
  const [mainVenue] = main;
  const [secondVenue] = second;
  if (!mainVenue) return null;
  if (!secondVenue) return Number.POSITIVE_INFINITY;

  const emittingTags =
    secondVenue.tag === 'maincomm.xscript' && day.date < REWRITER_START_DATE
      ? LEGACY_EMITTING_TAGS
      : REWRITTEN_EMITTING_TAGS;
  const groups: { titles: string[]; debates: Element[] }[] = [];
  for (const debate of elements(secondVenue.children, 'debate')) {
    const titles = headingTitles(debate, 'debateinfo');
    if (!titles) return null;
    if (!hasEmittingContent(debate, emittingTags)) continue;
    const previous = groups.at(-1);
    if (previous && sameTuple(previous.titles, titles)) {
      previous.debates.push(debate);
    } else {
      groups.push({ titles, debates: [debate] });
    }
  }
  const major = day.headings.filter(({ level }) => level === 'major');
  const firstGroup = groups[0];
  if (!firstGroup || groups.length > major.length) return null;
  const trailing = major.slice(-groups.length);
  if (
    !groups.every(({ titles }, index) => {
      const candidate = trailing[index]?.title.split(';').map(foldTitle);
      return candidate !== undefined && sameTuple(titles, candidate);
    })
  )
    return null;
  const first = trailing[0];
  if (!first) return null;

  const lastChamberDebate = elements(mainVenue.children, 'debate').findLast((debate) =>
    hasEmittingContent(debate, emittingTags),
  );

  let boundary: number | null = first.ordinal;
  if (lastChamberDebate) {
    const chamberTitles = headingTitles(lastChamberDebate, 'debateinfo');
    if (!chamberTitles) return null;
    if (sameTuple(chamberTitles, firstGroup.titles)) {
      boundary = mergedMajorBoundary(
        day,
        first,
        trailing[1]?.ordinal ?? Number.POSITIVE_INFINITY,
        lastChamberDebate,
        firstGroup.debates,
        emittingTags,
      );
    }
  }
  return boundary !== null && day.divisions.every(({ ordinal }) => ordinal < boundary)
    ? boundary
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
