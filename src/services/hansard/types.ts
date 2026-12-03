/** Hansard records shared by the XML parser, live lookup and mirror. */
import { z } from 'zod';

/** Federal houses represented in the archive. */
export const HouseSchema = z
  .enum(['representatives', 'senate'])
  .describe('House of the federal Parliament.');
export type House = z.infer<typeof HouseSchema>;

/** Display names for per-house archive coverage. */
export const houseLabels = {
  representatives: 'House of Representatives',
  senate: 'Senate',
} satisfies Record<House, string>;

/** A real calendar date in Canberra. */
export const DateSchema = z.iso.date().describe('Canberra calendar date, YYYY-MM-DD.');
export const SittingKeySchema = z.object({ house: HouseSchema, date: DateSchema });
export type SittingKey = z.infer<typeof SittingKeySchema>;
export const VenueSchema = z
  .enum(['chamber', 'federation_chamber'])
  .nullable()
  .describe('House venue. Null for the Senate or an unresolved House split.');
export type Venue = z.infer<typeof VenueSchema>;

/** A parsed archive position, qualified by house. */
const PositionIdSchema = z
  .string()
  .regex(/^(representatives|senate)\/\d{4}-\d{2}-\d{2}\.\d+\.\d+$/)
  .describe('House-qualified position in the published day file.');
const sourceUrl = z
  .string()
  .refine((value) => /^https?:\/\//i.test(value) && URL.canParse(value))
  .describe('ParlInfo source URL.');
export const BillTagSchema = z
  .object({
    id: z.string().min(1).nullable().describe('ParlInfo bill identifier, when supplied.'),
    title: z.string().min(1).describe('Bill title as published.'),
    url: sourceUrl.nullable().describe('Specific ParlInfo bill URL, when supplied.'),
  })
  .describe('A bill tagged in the proceedings.');
export type BillTag = z.infer<typeof BillTagSchema>;
const count = z.number().int().nonnegative();
const position = {
  id: PositionIdSchema,
  ordinal: count.describe('Position in document order.'),
  venue: VenueSchema,
  bills: z.array(BillTagSchema).describe('Bill tags attached to this item.'),
};

export const HeadingSchema = z
  .object({
    ...position,
    title: z.string().min(1).describe('Heading text as published.'),
    level: z.enum(['major', 'minor']).describe('Heading level.'),
    major_heading_id: PositionIdSchema.nullable().describe(
      'Parent major heading for a minor heading.',
    ),
  })
  .describe('A heading in document order.');
export type Heading = z.infer<typeof HeadingSchema>;
const proceedings = {
  ...position,
  major_heading: z.string().nullable().describe('Enclosing major heading.'),
  minor_heading: z.string().nullable().describe('Enclosing minor heading.'),
  time: z.string().nullable().describe('Source time of day, null when unknown.'),
};

/** Maps a verbatim interval of the index projection to a Markdown interval. */
const TextSpanSchema = z.object({
  text_start: count,
  text_end: count,
  markdown_start: count,
  markdown_end: count,
});
export type TextSpan = z.infer<typeof TextSpanSchema>;
export const SpeechSchema = z.object({
  ...proceedings,
  speaker_name: z.string().nullable().describe('Speaker name as printed.'),
  speaker_kind: z
    .enum(['member', 'collective', 'none'])
    .describe('Named member, collective intervention or unattributed proceedings.'),
  term_id: z.string().nullable().describe('OpenAustralia seat-term identifier.'),
  talk_type: z.string().nullable().describe('Speech classification in the source file.'),
  word_count: count.nullable().describe('Approximate source word count.'),
  markdown: z.string(),
  text: z.string(),
  spans: z.array(TextSpanSchema),
  final_paragraph: z.string().nullable(),
});
export type Speech = z.infer<typeof SpeechSchema>;
const VoterSchema = z.object({ name: z.string().min(1), term_id: z.string().nullable() });
export type Voter = z.infer<typeof VoterSchema>;
export const DivisionSchema = z.object({
  ...proceedings,
  number: count.positive().describe('Division number within this sitting.'),
  aye_count: count.describe('Reported ayes.'),
  no_count: count.describe('Reported noes.'),
  teller_aye_count: count.nullable().describe('Reported tellers for the ayes.'),
  teller_no_count: count.nullable().describe('Reported tellers for the noes.'),
  pair_count: count.nullable().describe('Reported pairs, if specified.'),
  ayes: z.array(VoterSchema),
  noes: z.array(VoterSchema),
  pairs: z.array(z.tuple([VoterSchema, VoterSchema])),
  preceding_speech_id: PositionIdSchema.nullable().describe(
    'Speech immediately preceding the division.',
  ),
  preceding_question: z.string().nullable(),
});
export type Division = z.infer<typeof DivisionSchema>;
export const SittingDaySchema = SittingKeySchema.extend({
  url: sourceUrl,
  proof: z
    .boolean()
    .nullable()
    .describe('True for proof Hansard, null where the source omits the flag.'),
  venue_known: z.boolean(),
  headings: z.array(HeadingSchema),
  speeches: z.array(SpeechSchema),
  divisions: z.array(DivisionSchema),
  bills: z.array(BillTagSchema),
});
export type SittingDay = z.infer<typeof SittingDaySchema>;

/** The archive's first supported date across both houses. */
export const COVERAGE_START = '2006-02-07';
