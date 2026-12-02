/** Search the daily member snapshot across compatible periods of service. */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { memberCardSchema, memberHouseSchema } from '../../../services/members/member-types.js';
import { getMembersService } from '../../../services/members/members-service.js';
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
    'Find federal parliamentarians by name, party, seat, state, house, parliament, or current service. Each name word may match a different part of the name. Use a returned PHID with auparl_get_member for a full service history.',
  annotations,
  input: z.object({
    name: optionalField(z.string().trim()).describe(
      'One or more name fragments, including preferred names.',
    ),
    house: optionalField(memberHouseSchema).describe('House of Representatives or Senate service.'),
    party: optionalField(z.string().trim()).describe('Handbook party name or abbreviation.'),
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
    ...pageFields,
  }),
  output: z.object({
    rows: z.array(memberCardSchema).describe('Matching parliamentarians in family-name order.'),
    ...pageResultFields,
    attribution: creditSchema,
  }),
  errors: [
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
    const snapshot = await getMembersService().snapshot(ctx.signal);
    const all = snapshot.search(input);
    const end = input.offset + Math.min(input.limit, 100);
    const notices = [...snapshot.notices, ...pageNotices(input.limit, input.offset, all.length)];
    if (!all.length)
      notices.push(
        'No parliamentarians matched. Try fewer name fragments or inspect parties and electorates with auparl_list_reference.',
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
