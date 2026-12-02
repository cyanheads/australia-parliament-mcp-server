/** Read a complete sitting outline and an optional page of verbatim speeches. */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { normalizePositionId } from '../../../services/hansard/parse-sitting.js';
import {
  BillTagSchema,
  HeadingSchema,
  HouseSchema,
  SittingDaySchema,
  VenueSchema,
} from '../../../services/hansard/types.js';
import { getMembersService } from '../../../services/members/members-service.js';
import {
  divisionSummary,
  divisionSummarySchema,
  speechSummary,
  speechSummarySchema,
} from '../../../services/proceedings.js';
import { readSitting, sittingKey } from '../sitting-selector.js';
import {
  annotations,
  creditSchema,
  formatRecords,
  hansardCredit,
  optionalField,
} from '../tool-fields.js';

const inherited = { house: true, date: true, proof: true, url: true } as const;
const outlineSchema = z.object({
  proof: SittingDaySchema.shape.proof,
  url: SittingDaySchema.shape.url,
  bills: z.array(BillTagSchema).describe('Distinct bills tagged in the sitting.'),
  headings: z
    .array(
      z
        .object({
          venue: VenueSchema,
          headings: z.array(HeadingSchema).describe('Headings for this group, in document order.'),
        })
        .describe('Headings grouped by venue or together if the venue is unknown.'),
    )
    .describe('All sitting headings.'),
  speeches: z
    .array(speechSummarySchema.omit(inherited).describe('One speech in the outline.'))
    .describe('All speeches in document order, independent of text pagination.'),
  divisions: z
    .array(divisionSummarySchema.omit(inherited).describe('One recorded division in the outline.'))
    .describe('All recorded divisions in document order.'),
});
export const getSittingTool = tool('auparl_get_sitting', {
  description:
    'Read the full outline, bill tags and divisions for a House or Senate sitting since February 2006. Supply house and date, or a house-qualified speech ID. Add include_text to read the surrounding speeches. Proof Hansard and positional IDs can change after a reparse.',
  annotations,
  input: z.object({
    house: optionalField(HouseSchema).describe('House for a date lookup. Omit with speech_id.'),
    date: optionalField(z.string().trim()).describe('Sitting date in Canberra (YYYY-MM-DD).'),
    speech_id: optionalField(z.string().trim()).describe(
      'House-qualified speech ID from auparl_search_speeches or a full OpenAustralia speech ID. Omit house and date.',
    ),
    include_text: z
      .boolean()
      .default(false)
      .describe('Include a page of complete speeches alongside the full outline.'),
    start: z
      .union([
        z.number().int().nonnegative().describe('Zero-based speech position in the outline.'),
        z
          .string()
          .trim()
          .transform((value) => value || undefined)
          .describe('House-qualified ID of a speech in this sitting.'),
      ])
      .optional()
      .describe(
        'Zero-based position or speech ID from this sitting. Requires include_text. Defaults to the selected speech or the beginning of the sitting.',
      ),
    limit: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        'Complete speeches per text page. Requires include_text. Default 10. Larger requests than 100 return at most 100 and a notice.',
      ),
  }),
  output: z.object({
    found: z
      .boolean()
      .describe('Whether the requested sitting and any supplied speech ID were present.'),
    house: HouseSchema,
    date: SittingDaySchema.shape.date,
    outline: outlineSchema
      .nullable()
      .describe('Complete sitting outline, including when a requested speech ID is stale.'),
    texts: z
      .array(
        z
          .object({
            id: z.string().describe('House-qualified speech ID from the outline.'),
            markdown: z.string().describe('Complete speech text rendered as Markdown.'),
          })
          .describe('One complete speech.'),
      )
      .describe('Verbatim speeches converted from source XML to Markdown.'),
    next_start: z
      .number()
      .int()
      .nullable()
      .describe(
        'Next zero-based speech position to pass as start with include_text enabled, or null when there is no continuation.',
      ),
    totalCount: z
      .number()
      .int()
      .nonnegative()
      .nullable()
      .describe(
        'Total number of speeches in the sitting outline, or null when the sitting is unavailable.',
      ),
    before: z.iso.date().nullable().describe('Nearest earlier sitting on a non-sitting date.'),
    after: z.iso.date().nullable().describe('Nearest later sitting on a non-sitting date.'),
    notices: z.array(z.string()).describe('Coverage, freshness, selector or pagination details.'),
    attribution: creditSchema,
  }),
  errors: [
    {
      reason: 'invalid_id',
      code: JsonRpcErrorCode.ValidationError,
      thrownBy: 'service',
      when: 'Selectors conflict, or an ID is malformed.',
      recovery: 'See auparl_list_reference topic id_formats and provide one selector.',
    },
    {
      reason: 'invalid_start',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The text cursor is malformed or belongs to another sitting.',
      recovery:
        'Enable include_text to use start or limit, and use a speech ID from this sitting or a zero-based position.',
    },
    {
      reason: 'invalid_date',
      code: JsonRpcErrorCode.ValidationError,
      thrownBy: 'service',
      when: 'The date is not a valid calendar date.',
      recovery: 'Use a real date in YYYY-MM-DD form.',
    },
    {
      reason: 'upstream_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      when: 'A required source is unavailable.',
      recovery: 'Retry later or inspect coverage with auparl_list_reference.',
    },
    {
      reason: 'upstream_format',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      when: 'A required source changed format.',
      recovery: 'Report the changed source format to the server operator.',
    },
  ],
  async handler(input, ctx) {
    const { key, id } = sittingKey(input.house, input.date, input.speech_id);
    let cursorId: string | null = null;
    if (typeof input.start === 'string') {
      const cursor = normalizePositionId(input.start);
      if (!cursor || cursor.house !== key.house || cursor.date !== key.date)
        throw ctx.fail('invalid_start');
      cursorId = cursor.id;
    }
    if (!input.include_text && (input.start !== undefined || input.limit !== undefined))
      throw ctx.fail('invalid_start', 'Set include_text to use start or limit.');
    const { day, before, after, notices } = await readSitting(key, ctx.signal);
    const base = { ...key, before, after, notices, attribution: hansardCredit };
    if (!day)
      return {
        ...base,
        found: false,
        outline: null,
        texts: [],
        next_start: null,
        totalCount: null,
      };
    const members = await getMembersService().snapshot(ctx.signal);
    notices.push(...members.notices);
    const groups = Map.groupBy(day.headings, (h) => h.venue);
    const outline = {
      proof: day.proof,
      url: day.url,
      bills: day.bills,
      headings: [...groups].map(([venue, headings]) => ({ venue, headings })),
      speeches: day.speeches.map((s) => speechSummary(day, s, members)),
      divisions: day.divisions.map((d) => divisionSummary(day, d, members)),
    };
    const selected = id === null ? 0 : day.speeches.findIndex((s) => s.id === id);
    const start =
      typeof input.start === 'number'
        ? input.start
        : cursorId === null
          ? selected
          : day.speeches.findIndex((s) => s.id === cursorId);
    if (selected < 0 || start < 0) {
      notices.push(
        'The speech ID is absent from the current file. Select a speech from the returned outline.',
      );
      return {
        ...base,
        found: false,
        outline,
        texts: [],
        next_start: null,
        totalCount: day.speeches.length,
      };
    }
    const limit = input.limit ?? 10;
    if (limit > 100)
      notices.push('Text pages are limited to 100 complete speeches. Continue at next_start.');
    const end = start + Math.min(100, limit);
    const texts = input.include_text
      ? day.speeches.slice(start, end).map((s) => ({ id: s.id, markdown: s.markdown }))
      : [];
    return {
      ...base,
      found: true,
      outline,
      texts,
      totalCount: day.speeches.length,
      next_start: input.include_text && end < day.speeches.length ? end : null,
    };
  },
  format: formatRecords,
});
