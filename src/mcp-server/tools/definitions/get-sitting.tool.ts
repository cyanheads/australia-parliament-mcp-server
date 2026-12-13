/** Read a sitting outline and optional pages of speech summaries and verbatim speeches. */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { normalizePositionId } from '../../../services/hansard/parse-sitting.js';
import {
  BillTagSchema,
  HeadingSchema,
  HouseSchema,
  SittingDaySchema,
  SpeechSchema,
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
    .describe('Requested speech summaries in document order, independent of text pagination.'),
  divisions: z
    .array(divisionSummarySchema.omit(inherited).describe('One recorded division in the outline.'))
    .describe('All recorded divisions in document order.'),
});
export const getSittingTool = tool('auparl_get_sitting', {
  description:
    'Read a House or Senate sitting since February 2006. Supply house and date, or a house-qualified speech ID. Choose outline page or full to include speech summaries, or none to omit the outline. Add include_text to read complete speeches around a position. Proof Hansard and positional IDs can change after a reparse.',
  annotations,
  input: z.object({
    house: optionalField(HouseSchema).describe('House for a date lookup. Omit with speech_id.'),
    date: optionalField(z.string().trim()).describe(
      'Sitting date in Canberra (YYYY-MM-DD, e.g. 2023-06-19).',
    ),
    speech_id: optionalField(z.string().trim()).describe(
      'House-qualified speech ID (e.g. representatives/2026-11-26.3.3) or full OpenAustralia speech ID (uk.org.publicwhip/...) from auparl_search_speeches or auparl_get_sitting outline. Omit house and date.',
    ),
    outline: z
      .enum(['headings', 'page', 'full', 'none'])
      .default('headings')
      .describe(
        'Return headings, bills and divisions alone (headings), with a page of speech summaries (page), or with all summaries (full). Use none to omit the outline.',
      ),
    outline_offset: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe('Zero-based speech summary offset with outline set to page. Defaults to 0.'),
    outline_limit: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        'Speech summaries per page with outline set to page. Defaults to 25. Requests over 100 return at most 100 and a notice.',
      ),
    include_text: z
      .boolean()
      .default(false)
      .describe('Include a page of complete speeches, independently of outline mode.'),
    start: z
      .union([
        z.number().int().nonnegative().describe('Zero-based speech position in the sitting.'),
        z
          .string()
          .trim()
          .transform((value) => value || undefined)
          .describe(
            'House-qualified speech ID (e.g. representatives/2026-11-26.3.3) or full OpenAustralia speech ID (uk.org.publicwhip/...) from auparl_get_sitting outline or auparl_search_speeches.',
          ),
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
      .describe('Requested sitting outline, or null when omitted or the sitting is unavailable.'),
    url: SittingDaySchema.shape.url
      .optional()
      .describe('Hansard day URL when the sitting is available and the outline is omitted.'),
    proof: SittingDaySchema.shape.proof
      .optional()
      .describe(
        'Proof-edition flag, or null if unknown, when the sitting is available without an outline.',
      ),
    texts: z
      .array(
        z
          .object({
            id: z.string().describe('House-qualified speech ID.'),
            speaker_name: SpeechSchema.shape.speaker_name,
            speaker_kind: SpeechSchema.shape.speaker_kind,
            talk_type: SpeechSchema.shape.talk_type,
            time: SpeechSchema.shape.time,
            major_heading: SpeechSchema.shape.major_heading,
            minor_heading: SpeechSchema.shape.minor_heading,
            markdown: z.string().describe('Complete speech text rendered as Markdown.'),
          })
          .describe('One complete speech with speaker and heading metadata.'),
      )
      .describe(
        'Verbatim speeches with speaker and heading metadata, converted from source XML to Markdown.',
      ),
    next_start: z
      .number()
      .int()
      .nullable()
      .describe(
        'Next zero-based speech position to pass as start with include_text enabled, or null when there is no continuation.',
      ),
    next_outline_offset: z
      .number()
      .int()
      .nonnegative()
      .nullable()
      .describe('Next outline_offset for speech summaries, or null when there is no continuation.'),
    totalCount: z
      .number()
      .int()
      .nonnegative()
      .nullable()
      .describe(
        'Total number of speeches in the sitting, or null when the sitting is unavailable.',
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
      reason: 'invalid_outline_paging',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A speech summary offset or limit is supplied without outline page mode.',
      recovery: 'Set outline to page to use outline_offset or outline_limit.',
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
    if (
      input.outline !== 'page' &&
      (input.outline_offset !== undefined || input.outline_limit !== undefined)
    )
      throw ctx.fail('invalid_outline_paging');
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
        next_outline_offset: null,
        totalCount: null,
      };
    const totalCount = day.speeches.length;
    const provenance = input.outline === 'none' ? { url: day.url, proof: day.proof } : {};
    let outline: z.infer<typeof outlineSchema> | null = null;
    let nextOutlineOffset: number | null = null;
    if (input.outline !== 'none') {
      const members = await getMembersService().snapshot(ctx.signal);
      notices.push(...members.notices);
      let speechRows = input.outline === 'full' ? day.speeches : [];
      if (input.outline === 'page') {
        const outlineOffset = input.outline_offset ?? 0;
        const outlineLimit = input.outline_limit ?? 25;
        const outlineEnd = outlineOffset + Math.min(outlineLimit, 100);
        speechRows = day.speeches.slice(outlineOffset, outlineEnd);
        if (outlineEnd < totalCount) nextOutlineOffset = outlineEnd;
        if (outlineLimit > 100)
          notices.push(
            nextOutlineOffset === null
              ? 'Outline pages are limited to 100 speech summaries.'
              : 'Outline pages are limited to 100 speech summaries. Continue at next_outline_offset.',
          );
        if (outlineOffset > 0 && outlineOffset >= totalCount)
          notices.push(
            `Outline offset ${outlineOffset} is at or past the end of the sitting (${totalCount} speeches).`,
          );
      }
      const groups = Map.groupBy(day.headings, (h) => h.venue);
      outline = {
        proof: day.proof,
        url: day.url,
        bills: day.bills,
        headings: [...groups].map(([venue, headings]) => ({ venue, headings })),
        speeches: speechRows.map((s) => speechSummary(day, s, members)),
        divisions: day.divisions.map((d) => divisionSummary(day, d, members)),
      };
    }
    const selected = id === null ? 0 : day.speeches.findIndex((s) => s.id === id);
    const start =
      typeof input.start === 'number'
        ? input.start
        : cursorId === null
          ? selected
          : day.speeches.findIndex((s) => s.id === cursorId);
    if (selected < 0 || start < 0) {
      notices.push(
        input.outline === 'full'
          ? 'The speech ID is absent from the current file. Select a speech from the returned outline.'
          : 'The speech ID is absent from the current file. Use house and date with outline set to page to browse current speech IDs.',
      );
      return {
        ...base,
        found: false,
        outline,
        ...provenance,
        texts: [],
        next_start: null,
        next_outline_offset: nextOutlineOffset,
        totalCount,
      };
    }
    const limit = input.limit ?? 10;
    const end = start + Math.min(100, limit);
    const nextStart = input.include_text && end < totalCount ? end : null;
    if (limit > 100)
      notices.push(
        nextStart === null
          ? 'Text pages are limited to 100 complete speeches.'
          : 'Text pages are limited to 100 complete speeches. Continue at next_start.',
      );
    const texts = input.include_text
      ? day.speeches.slice(start, end).map((s) => ({
          id: s.id,
          speaker_name: s.speaker_name,
          speaker_kind: s.speaker_kind,
          talk_type: s.talk_type,
          time: s.time,
          major_heading: s.major_heading,
          minor_heading: s.minor_heading,
          markdown: s.markdown,
        }))
      : [];
    return {
      ...base,
      found: true,
      outline,
      ...provenance,
      texts,
      totalCount,
      next_start: nextStart,
      next_outline_offset: nextOutlineOffset,
    };
  },
  format: (result) => formatRecords(result, { compact: true }),
});
