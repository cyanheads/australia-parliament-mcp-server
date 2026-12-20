/** Normalizes one ordered OpenAustralia Hansard sitting document. */
import { renderSpeech } from './render-speech.js';
import {
  type BillTag,
  DateSchema,
  type Division,
  type Heading,
  type SittingDay,
  SittingDaySchema,
  type SittingKey,
  SittingKeySchema,
  type Speech,
  type Voter,
} from './types.js';
import { applyHouseVenue } from './venue.js';
import { type Element, elements, sourceFormat, sourceLink, xmlRoot, xmlText } from './xml.js';

/** Increment whenever parser, renderer, or House venue logic changes so existing mirrors re-parse. */
export const PARSER_VERSION = 1;

/** Accepts the qualified archive form or upstream's full namespace. */
export function normalizePositionId(input: string): (SittingKey & { id: string }) | null {
  const [, namespace, date, position] =
    /^(representatives|senate|uk\.org\.publicwhip\/(?:debate|lords))\/(\d{4}-\d{2}-\d{2})(\.\d+\.\d+)$/.exec(
      input,
    ) ?? [];
  if (!namespace || !date || !position || !DateSchema.safeParse(date).success) return null;
  const house =
    namespace === 'representatives' || namespace.endsWith('/debate') ? 'representatives' : 'senate';
  return { house, date, id: `${house}/${date}${position}` };
}

function title(node: Element): string {
  const value = xmlText(node.children).trim();
  if (!value) sourceFormat('A Hansard source title or name is empty.');
  return value;
}

/** Deletes upstream line breaks inside `<bill>` titles while keeping other whitespace intact. */
function billTitle(node: Element): string {
  const value = xmlText(node.children)
    .replace(/[\r\n]/gu, '')
    .trim();
  if (!value) sourceFormat('A Hansard source title or name is empty.');
  return value;
}

function count(value: string | undefined): number | null {
  if (value === undefined) return null;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    sourceFormat('A Hansard source count is invalid.');
  }
  return Number(value);
}

function time(value: string | undefined): string | null {
  if (!value) return null;
  const raw = value.trim();
  // Historical talker labels can include the electorate before the parenthesized clock time.
  const clock = /^\([^():]*\)\s*\(([^()]*)\):?$/.exec(raw)?.[1] ?? raw;
  return clock !== '00:00:00' && /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(clock)
    ? clock
    : null;
}

function bills(node: Element): BillTag[] {
  return elements(node.children).map((bill) => {
    if (bill.tag !== 'bill') sourceFormat('A Hansard bill tag is invalid.');
    const id = bill.attributes.id?.trim() || null;
    const link = id ? sourceLink(bill.attributes.url) : null;
    const url = link && !/\/billhome\/?(?:[?#]|$)/iu.test(link) ? link : null;
    return { id, title: billTitle(bill), url };
  });
}

function uniqueBills(tags: BillTag[]): BillTag[] {
  const seen = new Map<string, BillTag>();
  for (const tag of tags) {
    const key = tag.id === null ? `title:${tag.title.toLowerCase()}` : `id:${tag.id.toLowerCase()}`;
    if (!seen.has(key)) seen.set(key, tag);
  }
  return [...seen.values()];
}

function voter(node: Element): Voter {
  if (node.tag !== 'member') sourceFormat('A Hansard vote list contains a non-member entry.');
  return { name: title(node), term_id: node.attributes.id ?? null };
}

function divisionData(node: Element, key: SittingKey) {
  const { attributes, children } = node;
  const number = count(attributes.divnumber);
  const counts = elements(children, 'divisioncount');
  const reported = counts[0]?.attributes;
  const aye_count = count(reported?.ayes);
  const no_count = count(reported?.noes);
  if (
    !number ||
    counts.length !== 1 ||
    aye_count === null ||
    no_count === null ||
    attributes.divdate !== key.date
  ) {
    sourceFormat('A Hansard division is missing its date, number or reported vote counts.');
  }
  const votes = elements(children, 'memberlist');
  if (votes.some(({ attributes }) => attributes.vote !== 'aye' && attributes.vote !== 'no')) {
    sourceFormat('A Hansard vote list has an invalid side.');
  }
  function voters(side: 'aye' | 'no'): Voter[] {
    return votes
      .filter(({ attributes }) => attributes.vote === side)
      .flatMap(({ children }) => elements(children).map(voter));
  }
  const pairs = elements(children, 'pairs').flatMap(({ children }) =>
    elements(children).map((pair): [Voter, Voter] => {
      const [first, second, ...rest] = elements(pair.children);
      if (pair.tag !== 'pair' || !first || !second || rest.length)
        sourceFormat('A Hansard vote pair must contain two members.');
      return [voter(first), voter(second)];
    }),
  );
  return {
    number,
    aye_count,
    no_count,
    teller_aye_count: count(reported?.tellerayes),
    teller_no_count: count(reported?.tellernoes),
    pair_count: count(reported?.pairs),
    ayes: voters('aye'),
    noes: voters('no'),
    pairs,
    bills: uniqueBills(elements(children, 'bills').flatMap(bills)),
  };
}

/** Parses full day data independently of its mirror and member identity joins. */
export function parseSitting(key: SittingKey, parsedXml: string, origXml?: string): SittingDay {
  SittingKeySchema.parse(key);
  const root = xmlRoot(parsedXml, 'debates');
  const proof = root.attributes.proof;
  if (proof !== undefined && proof !== '1' && proof !== '0')
    sourceFormat('The Hansard proof flag is invalid.');
  if (root.attributes.date !== undefined && root.attributes.date !== key.date)
    sourceFormat('The Hansard root date does not match the requested date.');

  const headings: Heading[] = [];
  const speeches: Speech[] = [];
  const divisions: Division[] = [];
  const tags: BillTag[] = [];
  const positions = new Set<string>();
  let major: Heading | null = null;
  let minor: Heading | null = null;
  let activeBills: BillTag[] = [];
  let lastSpeech: Speech | null = null;
  let url = sourceLink(root.attributes.url);

  for (const [ordinal, node] of elements(root.children).entries()) {
    const { tag, attributes } = node;
    if (tag === 'bills') {
      const reported = bills(node);
      activeBills = uniqueBills([...activeBills, ...reported]);
      tags.push(...reported);
      if (major) major.bills = uniqueBills([...major.bills, ...reported]);
      if (minor) minor.bills = activeBills;
      continue;
    }

    const position = normalizePositionId(attributes.id ?? '');
    if (position?.house !== key.house || position.date !== key.date || positions.has(position.id)) {
      sourceFormat('A Hansard position is invalid, repeated or belongs to another sitting.');
    }
    const id = position.id;
    positions.add(id);
    url ??= sourceLink(attributes.url);

    if (tag === 'major-heading' || tag === 'minor-heading') {
      const level = tag === 'major-heading' ? 'major' : 'minor';
      activeBills = [];
      lastSpeech = null;
      const headingTitle = xmlText(node.children).trim();
      // An empty heading separates proceedings without supplying a display title.
      if (!headingTitle) {
        if (level === 'major') major = null;
        minor = null;
        continue;
      }
      const heading: Heading = {
        id,
        ordinal,
        title: headingTitle,
        level,
        major_heading_id: level === 'minor' ? (major?.id ?? null) : null,
        venue: null,
        bills: [],
      };
      headings.push(heading);
      if (level === 'major') {
        major = heading;
        minor = null;
      } else {
        minor = heading;
      }
      continue;
    }

    const proceedings = {
      id,
      ordinal,
      venue: null,
      time: time(attributes.time),
      major_heading: major?.title ?? null,
      minor_heading: minor?.title ?? null,
    };
    if (tag === 'speech') {
      const sourceSpeaker = attributes.speakerid;
      const speaker_kind =
        attributes.nospeaker === 'true' || !sourceSpeaker
          ? 'none'
          : sourceSpeaker === 'unknown'
            ? 'collective'
            : 'member';
      const speech: Speech = {
        ...proceedings,
        speaker_kind,
        speaker_name: attributes.speakername?.trim() || null,
        term_id: speaker_kind === 'member' ? (sourceSpeaker ?? null) : null,
        talk_type: attributes.talktype ?? null,
        word_count: count(attributes.approximate_wordcount),
        bills: activeBills,
        ...renderSpeech(node.children),
      };
      speeches.push(speech);
      lastSpeech = speech;
    } else if (tag === 'division') {
      const data = divisionData(node, key);
      tags.push(...data.bills);
      divisions.push({
        ...proceedings,
        ...data,
        preceding_speech_id: lastSpeech?.id ?? null,
        preceding_question: lastSpeech?.final_paragraph ?? null,
      });
      lastSpeech = null;
    } else {
      sourceFormat('The Hansard archive returned an unsupported proceedings element.');
    }
  }

  if (!url || positions.size === 0)
    sourceFormat('The Hansard sitting is missing its proceedings or source URL.');
  const day = SittingDaySchema.safeParse({
    ...key,
    url,
    proof: proof === undefined ? null : proof === '1',
    venue_known: false,
    headings,
    speeches,
    divisions,
    bills: uniqueBills(tags),
  });
  if (!day.success) sourceFormat('The Hansard archive returned invalid normalized sitting data.');
  return applyHouseVenue(day.data, origXml);
}
