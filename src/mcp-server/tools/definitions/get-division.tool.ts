/** Resolve a recorded vote and enrich every listed voter on the division date. */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { DateSchema, HouseSchema } from '../../../services/hansard/types.js';
import { getMembersService } from '../../../services/members/members-service.js';
import { divisionDetails, divisionDetailsSchema } from '../../../services/proceedings.js';
import { readSitting, sittingKey } from '../sitting-selector.js';
import {
  annotations,
  creditSchema,
  formatRecords,
  hansardCredit,
  optionalField,
} from '../tool-fields.js';

export const getDivisionTool = tool('auparl_get_division', {
  description:
    'Read a recorded House or Senate division by house, sitting date and division number, or by house-qualified division ID. Named voters and pairs include party, House electorate and state or territory on the sitting date where known. Set include_voters to false for counts, historical party tallies, bills and the closing paragraph of the preceding speech.',
  annotations,
  input: z.object({
    house: optionalField(HouseSchema).describe('House for a date-and-number lookup.'),
    date: optionalField(z.string().trim()).describe(
      'Sitting date in YYYY-MM-DD form (e.g. 2023-06-19).',
    ),
    number: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Number of the division on that sitting day.'),
    division_id: optionalField(z.string().trim()).describe(
      'House-qualified division ID (e.g. representatives/2026-11-26.13.1) or full OpenAustralia division ID (uk.org.publicwhip/...) from auparl_get_sitting or auparl_search_divisions. Omit house, date and number.',
    ),
    include_voters: z
      .boolean()
      .default(true)
      .describe(
        'Include named aye, no and pair lists. Set to false for counts, historical party tallies, bills and the preceding speech excerpt without individual voters.',
      ),
  }),
  output: z.object({
    found: z.boolean().describe('Whether the requested division was present in the sitting.'),
    house: HouseSchema,
    date: DateSchema,
    division: divisionDetailsSchema
      .nullable()
      .describe('The vote lists, historical party tallies and preceding source excerpt.'),
    division_numbers: z
      .array(z.number().int())
      .describe('Available numbers when the division is missing from this sitting.'),
    before: DateSchema.nullable().describe(
      'Nearest earlier sitting on a non-sitting date, if known.',
    ),
    after: DateSchema.nullable().describe('Nearest later sitting on a non-sitting date, if known.'),
    notices: z.array(z.string()).describe('Coverage, freshness or lookup details.'),
    attribution: creditSchema,
  }),
  errors: [
    {
      reason: 'invalid_id',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The division selector is incomplete, malformed, or mixes lookup forms.',
      recovery:
        'Use house, date and number together, or send only a division_id from the auparl_get_sitting outline.',
    },
    {
      reason: 'invalid_date',
      code: JsonRpcErrorCode.ValidationError,
      thrownBy: 'service',
      when: 'Date does not identify a calendar day.',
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
    if ((input.division_id === undefined) === (input.number === undefined))
      throw ctx.fail('invalid_id');
    const { id, key } = sittingKey(input.house, input.date, input.division_id);
    const { day, before, after, notices } = await readSitting(key, ctx.signal);
    const match = day?.divisions.find((d) =>
      id === null ? d.number === input.number : d.id === id,
    );
    const base = { ...key, before, after, notices, attribution: hansardCredit };
    if (!day || !match) {
      if (day)
        notices.push(
          'No division matched. Select one of the available division numbers for this day.',
        );
      return {
        ...base,
        found: false,
        division: null,
        division_numbers: day?.divisions.map((d) => d.number) ?? [],
      };
    }
    const members = await getMembersService().snapshot(ctx.signal);
    notices.push(...members.notices);
    if (!input.include_voters)
      notices.push(
        'Individual aye, no and pair voter lists were omitted because include_voters is false. Reported counts and party_tallies reflect all recorded voters.',
      );
    return {
      ...base,
      found: true,
      division: divisionDetails(day, match, members, { includeVoters: input.include_voters }),
      division_numbers: [],
    };
  },
  format: formatRecords,
});
