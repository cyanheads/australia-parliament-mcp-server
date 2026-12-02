/** Search the daily member snapshot across compatible periods of service. */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  memberHouseSchema,
  memberSearchRowSchema,
} from '../../../services/members/member-types.js';
import { getMembersService } from '../../../services/members/members-service.js';
import { dateRange } from '../sitting-selector.js';
import {
  annotations,
  creditSchema,
  formatRecords,
  memberCredit,
  optionalField,
  pageFields,
  pageNotices,
  pageResultFields,
} from '../tool-fields.js';

export const searchMembersTool = tool('auparl_search_members', {
  description:
    'Find federal parliamentarians by name, party, seat, house, parliament, current service or ministerial and shadow appointment. Use a returned PHID with auparl_get_member for a full service history.',
  annotations,
  input: z.object({
    name: optionalField(z.string().trim()).describe(
      'One or more complete name words in any order, including preferred names.',
    ),
    house: optionalField(memberHouseSchema).describe('House of Representatives or Senate service.'),
    party: optionalField(z.string().trim()).describe(
      'Party name, abbreviation or alias from auparl_list_reference. Matches dated affiliation with service filters, otherwise the latest party.',
    ),
    state: optionalField(z.string().trim()).describe(
      'State or territory name or abbreviation, e.g. Queensland or Qld.',
    ),
    electorate: optionalField(z.string().trim()).describe('House electorate name.'),
    parliament: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Federal parliament number, available in auparl_list_reference.'),
    sitting_now: z.boolean().optional().describe('Filter by current parliamentary membership.'),
    office: optionalField(z.string().trim()).describe(
      'Complete words describing one ministerial or shadow appointment, matched against its role and portfolio.',
    ),
    office_date: optionalField(z.string().trim()).describe(
      'Canberra date (YYYY-MM-DD) covered by the appointment. Requires office.',
    ),
    ...pageFields,
  }),
  output: z.object({
    rows: z
      .array(memberSearchRowSchema)
      .describe('Matching parliamentarians in family-name order.'),
    ...pageResultFields,
    attribution: creditSchema,
  }),
  errors: [
    {
      reason: 'unknown_party',
      code: JsonRpcErrorCode.ValidationError,
      thrownBy: 'service',
      when: 'The party selector does not match a supported name or abbreviation.',
      recovery: 'Use auparl_list_reference with topic parties to find a supported party.',
    },
    {
      reason: 'ambiguous_party',
      code: JsonRpcErrorCode.ValidationError,
      thrownBy: 'service',
      when: 'Country Liberal Party affiliation cannot be isolated from federal party-room records.',
      recovery: 'Use a specific federal party listed in auparl_list_reference topic parties.',
    },
    {
      reason: 'invalid_office',
      code: JsonRpcErrorCode.ValidationError,
      thrownBy: 'service',
      when: 'The office selector contains no words.',
      recovery: 'Supply complete words from an appointment title or portfolio.',
    },
    {
      reason: 'office_date_without_office',
      code: JsonRpcErrorCode.ValidationError,
      when: 'An office date is supplied without an office selector.',
      recovery: 'Supply office words along with the office date.',
    },
    {
      reason: 'invalid_date',
      code: JsonRpcErrorCode.ValidationError,
      thrownBy: 'service',
      when: 'The office date is not a real calendar date.',
      recovery: 'Use a real calendar date in YYYY-MM-DD format.',
    },
    {
      reason: 'upstream_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      when: 'No usable member snapshot is available and a source failed.',
      recovery: 'Retry later or inspect coverage with auparl_list_reference.',
    },
    {
      reason: 'upstream_format',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      when: 'Member records could not be parsed and no prior snapshot exists.',
      recovery: 'Report the changed source format to the server operator.',
    },
  ],
  async handler(input, ctx) {
    if (input.office_date && !input.office) throw ctx.fail('office_date_without_office');
    dateRange(input.office_date);
    const snapshot = await getMembersService().snapshot(ctx.signal);
    const all = snapshot.search(input);
    const end = input.offset + Math.min(input.limit, 100);
    const notices = [...snapshot.notices, ...pageNotices(input.limit, input.offset, all.length)];
    if (!all.length)
      notices.push(
        'No parliamentarians matched. Use complete name words, try fewer filters, or inspect parties and electorates with auparl_list_reference.',
      );
    return {
      rows: all.slice(input.offset, end),
      total: all.length,
      next_offset: end < all.length ? end : null,
      notices,
      attribution: memberCredit,
    };
  },
  format: formatRecords,
});
