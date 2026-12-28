/** Join an as-published speech or vote with the official member record on its sitting date. */
import { z } from 'zod';
import {
  type Division,
  DivisionSchema,
  type SittingDay,
  SittingDaySchema,
  type Speech,
  SpeechSchema,
  type Voter,
} from './hansard/types.js';
import { coversSeatTermWindow, type MemberSnapshot } from './members/member-snapshot.js';
import { personIdentitySchema } from './members/member-types.js';

type Day = Pick<SittingDay, 'house' | 'date' | 'url' | 'proof'>;
const dayFields = SittingDaySchema.pick({ house: true, date: true, url: true, proof: true }).shape;
const personFields = personIdentitySchema.pick({
  phid: true,
  person_id: true,
  term_id: true,
}).shape;
const affiliation = {
  party: z.string().nullable().describe('Party on the sitting date, if known.'),
  office_code: z
    .string()
    .nullable()
    .describe('Presiding office code on the sitting date, if known.'),
};

/** Public fields of a Hansard search hit or sitting outline entry. */
export const speechSummarySchema = SpeechSchema.omit({
  markdown: true,
  text: true,
  spans: true,
  final_paragraph: true,
})
  .extend({ ...dayFields, ...personFields, ...affiliation })
  .describe('One Hansard speech.');

function participant(
  term: string | null,
  name: string | null,
  date: string,
  members: MemberSnapshot,
) {
  const identity = term ? members.identityForTerm(term, name) : undefined;
  const party = identity ? members.partyAtDate(identity, date) : undefined;
  return {
    phid: identity?.phid ?? null,
    person_id: identity?.person_id ?? null,
    term_id: identity?.term_id ?? null,
    party: party?.party ?? null,
    office_code: party?.office_code ?? null,
  };
}

export function speechSummary(day: Day, speech: Speech, members: MemberSnapshot) {
  return {
    house: day.house,
    date: day.date,
    url: day.url,
    proof: day.proof,
    id: speech.id,
    ordinal: speech.ordinal,
    venue: speech.venue,
    major_heading: speech.major_heading,
    minor_heading: speech.minor_heading,
    time: speech.time,
    bills: speech.bills,
    speaker_name: speech.speaker_name,
    speaker_kind: speech.speaker_kind,
    talk_type: speech.talk_type,
    word_count: speech.word_count,
    ...participant(speech.term_id, speech.speaker_name, day.date, members),
  };
}

const tallySchema = z
  .object({
    party: z
      .string()
      .nullable()
      .describe('Party on the division date, or null for unresolved affiliations.'),
    ayes: z.number().int().describe('Named aye voters in this group.'),
    noes: z.number().int().describe('Named no voters in this group.'),
  })
  .describe('Named votes attributed to one party or to unknown parties.');
export const divisionSummarySchema = DivisionSchema.omit({
  ayes: true,
  noes: true,
  pairs: true,
  preceding_question: true,
  preceding_speech_id: true,
})
  .extend({
    ...dayFields,
    party_tallies: z
      .array(tallySchema)
      .describe('Votes by historical party affiliation. Pairs are excluded.'),
  })
  .describe('One recorded division and its vote counts.');
const namedVoter = z
  .object({
    name: z.string().describe('Voter name as published.'),
    ...personFields,
    ...affiliation,
    electorate: z
      .string()
      .nullable()
      .describe('House electorate on the sitting date, or null for senators and unknown seats.'),
    state: z
      .string()
      .nullable()
      .describe('State or territory represented on the sitting date, if known.'),
  })
  .describe('Named voter with identity and historical affiliation where available.');
export const divisionDetailsSchema = divisionSummarySchema.extend({
  voters_included: z
    .literal(false)
    .optional()
    .describe(
      'Present as false when include_voters is false and the ayes, noes and pairs lists are omitted.',
    ),
  ayes: z
    .array(namedVoter)
    .describe('All named aye voters, or empty when include_voters is false.'),
  noes: z.array(namedVoter).describe('All named no voters, or empty when include_voters is false.'),
  pairs: z
    .array(z.tuple([namedVoter, namedVoter]))
    .describe('All recorded pairs of members, or empty when include_voters is false.'),
  preceding_speech_id: DivisionSchema.shape.preceding_speech_id,
  preceding_question: DivisionSchema.shape.preceding_question.describe(
    'Verbatim excerpt of the preceding speech, cut to its closing paragraph.',
  ),
  preceding_question_is_excerpt: z
    .boolean()
    .describe('True when the preceding question is reproduced as an excerpt.'),
});

function enrichVoter(voter: Voter, day: Day, members: MemberSnapshot) {
  const identity = participant(voter.term_id, voter.name, day.date, members);
  const history = identity.term_id ? members.history(identity.term_id) : undefined;
  // Hansard can still carry a former term ID after a transfer or party change.
  const seats = history?.seat_terms.filter((term) => {
    if (term.house !== day.house) return false;
    const scope = members.seatTermScope(term.id);
    return scope && coversSeatTermWindow(scope.window, day.date);
  });
  const seat = seats?.length === 1 ? seats[0] : undefined;
  return {
    name: voter.name,
    ...identity,
    electorate: day.house === 'representatives' ? (seat?.electorate ?? null) : null,
    state: seat?.state ?? null,
  };
}

function divisionVotes(
  day: Day,
  division: Division,
  members: MemberSnapshot,
  includeVoters: boolean,
) {
  const tallies = new Map<string | null, z.infer<typeof tallySchema>>();
  const ayes: ReturnType<typeof enrichVoter>[] = [];
  const noes: ReturnType<typeof enrichVoter>[] = [];
  for (const [side, votes] of [
    ['ayes', ayes],
    ['noes', noes],
  ] as const) {
    for (const voter of division[side]) {
      const named = includeVoters ? enrichVoter(voter, day, members) : undefined;
      if (named) votes.push(named);
      const { party } = named ?? participant(voter.term_id, voter.name, day.date, members);
      const tally = tallies.get(party) ?? { party, ayes: 0, noes: 0 };
      tally[side]++;
      tallies.set(party, tally);
    }
  }
  return { ayes, noes, party_tallies: [...tallies.values()] };
}

export function divisionDetails(
  day: Day,
  division: Division,
  members: MemberSnapshot,
  { includeVoters = true } = {},
) {
  const { ayes, noes, party_tallies } = divisionVotes(day, division, members, includeVoters);
  return {
    ...division,
    preceding_question_is_excerpt: division.preceding_question !== null,
    house: day.house,
    date: day.date,
    url: day.url,
    proof: day.proof,
    ...(includeVoters ? {} : { voters_included: false as const }),
    ayes,
    noes,
    pairs: includeVoters
      ? division.pairs.map(
          ([one, two]): [ReturnType<typeof enrichVoter>, ReturnType<typeof enrichVoter>] => [
            enrichVoter(one, day, members),
            enrichVoter(two, day, members),
          ],
        )
      : [],
    party_tallies,
  };
}

export function divisionSummary(day: Day, division: Division, members: MemberSnapshot) {
  const {
    ayes: _ayes,
    noes: _noes,
    pairs: _pairs,
    preceding_speech_id: _id,
    preceding_question: _text,
    ...summary
  } = division;
  const { party_tallies } = divisionVotes(day, division, members, false);
  return {
    ...summary,
    house: day.house,
    date: day.date,
    url: day.url,
    proof: day.proof,
    party_tallies,
  };
}
