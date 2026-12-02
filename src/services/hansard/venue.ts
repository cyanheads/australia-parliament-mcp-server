/** Matches the House's second venue against the trailing parsed proceedings. */
import { isDeepStrictEqual } from 'node:util';
import type { SittingDay, Venue } from './types.js';
import { elements, xmlRoot, xmlText } from './xml.js';

const foldTitle = (title: string): string =>
  title.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();

/** Checks whether an unannotated parsed sitting still matches its last verified copy. */
export function matchesParsedSitting(parsed: SittingDay, verified: SittingDay): boolean {
  return isDeepStrictEqual(parsed, applyHouseVenue(verified));
}

/** Reapplies House venue information without reading the parsed transcript again. */
export function applyHouseVenue(day: SittingDay, origXml?: string): SittingDay {
  if (day.house !== 'representatives') return day;

  let boundary: number | null = null;
  if (origXml !== undefined) {
    const root = xmlRoot(origXml, 'hansard');
    const children = elements(root.children);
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
      date === day.date &&
      (house === 'REPS' || house === 'HOUSE OF REPS' || house === 'HOUSE OF REPRESENTATIVES') &&
      main.length === 1 &&
      second.length <= 1
    ) {
      if (second.length === 0) {
        boundary = Number.POSITIVE_INFINITY;
      } else {
        const debates = elements(
          second.flatMap(({ children }) => children),
          'debate',
        );
        const major = day.headings.filter(({ level }) => level === 'major');
        const trailing = major.slice(-debates.length);
        if (
          debates.length > 0 &&
          debates.length <= major.length &&
          debates.every((debate, index) => {
            const info = elements(debate.children, 'debateinfo');
            const primary = elements(
              info.flatMap(({ children }) => children),
              'title',
            );
            const cognates = info
              .flatMap(({ children }) => elements(children, 'cognate'))
              .flatMap(({ children }) => elements(children, 'cognateinfo'))
              .flatMap(({ children }) => elements(children, 'title'));
            const titles = [...primary, ...cognates].map(({ children }) =>
              foldTitle(xmlText(children)),
            );
            const candidate = trailing[index]?.title.split(';').map(foldTitle);
            return (
              primary.length === 1 &&
              titles.every(Boolean) &&
              candidate?.length === titles.length &&
              titles.every((title, titleIndex) => title === candidate[titleIndex])
            );
          })
        ) {
          const first = trailing[0];
          if (first && day.divisions.every(({ ordinal }) => ordinal < first.ordinal))
            boundary = first.ordinal;
        }
      }
    }
  }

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
