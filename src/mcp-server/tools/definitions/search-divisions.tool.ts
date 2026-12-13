/** Search indexed divisions across federal sittings. */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { HouseSchema } from '../../../services/hansard/types.js';
import { getMembersService } from '../../../services/members/members-service.js';
import { divisionSearchRowSchema } from '../../../services/mirror/mirror-reader.js';
import { getMirrorService } from '../../../services/mirror/mirror-service.js';
import { dateRange } from '../sitting-selector.js';
import {
  annotations,
  creditSchema,
  formatRecords,
  hansardCredit,
  optionalField,
  pageFields,
  pageNotices,
  pageResultFields,
} from '../tool-fields.js';

export const searchDivisionsTool = tool('auparl_search_divisions', {
  description:
    'Search recorded parliamentary divisions by date, house, bill or debate heading. Add a member name or ID to learn whether they voted aye, no, paired, did not vote or were outside their service. Follow a division ID to auparl_get_division. Requires an initialized mirror.',
  annotations,
  input: z.object({
    house: optionalField(HouseSchema).describe('Restrict the search to one house.'),
    from: optionalField(z.string().trim()).describe(
      'Inclusive first sitting date (YYYY-MM-DD, e.g. 2023-06-19; use auparl_list_reference topic sitting_days to find sitting dates).',
    ),
    until: optionalField(z.string().trim()).describe(
      'Inclusive last sitting date (YYYY-MM-DD, e.g. 2023-06-19; use auparl_list_reference topic sitting_days to find sitting dates).',
    ),
    bill: optionalField(z.string().trim()).describe(
      'ParlInfo bill ID, ignoring case, or whole words (with optional trailing * prefix) in one bill title.',
    ),
    heading: optionalField(z.string().trim()).describe(
      'Whole words (with optional trailing * prefix) in the debate headings.',
    ),
    member: optionalField(z.string().trim()).describe(
      'Member name, PHID or prefixed OpenAustralia ID for a vote status per division.',
    ),
    vote: z
      .array(z.enum(['aye', 'no', 'paired']).describe('Recorded vote side.'))
      .min(1)
      .optional()
      .describe(
        'Return only divisions recording the selected member on any of these sides. A seat-term ID restricts the vote to that term.',
      ),
    ...pageFields,
  }),
  output: z.object({
    rows: z
      .array(divisionSearchRowSchema)
      .describe('Matching divisions with source attribution and historical member data.'),
    ...pageResultFields,
    attribution: creditSchema,
  }),
  errors: [
    {
      reason: 'vote_requires_member',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A vote filter is supplied without a member.',
      recovery: 'Add a member name, PHID, person ID or seat-term ID, or omit vote.',
    },
    {
      reason: 'mirror_busy',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      retryable: true,
      when: 'The Hansard mirror is handling other reads or an update holds a SQLite lock.',
      recovery: 'Wait briefly, then retry the same search.',
    },
    {
      reason: 'mirror_timeout',
      code: JsonRpcErrorCode.Timeout,
      thrownBy: 'service',
      retryable: true,
      when: 'The Hansard search exceeds its execution deadline.',
      recovery: 'Try a narrower date range or retry after current reads finish.',
    },
    {
      reason: 'mirror_disabled',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Indexed searches are unavailable because the Hansard mirror is disabled.',
      recovery:
        'List dates with auparl_list_reference topic sitting_days, then use auparl_get_sitting to find division IDs.',
    },
    {
      reason: 'mirror_initializing',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      when: 'Initial loading has not finished.',
      recovery:
        'Inspect coverage with auparl_list_reference or find division IDs by date with auparl_get_sitting.',
    },
    {
      reason: 'ambiguous_member',
      code: JsonRpcErrorCode.ValidationError,
      thrownBy: 'service',
      when: 'A name matches multiple parliamentarians.',
      recovery: 'Select one candidate PHID or prefixed OpenAustralia person ID.',
    },
    {
      reason: 'invalid_date',
      code: JsonRpcErrorCode.ValidationError,
      thrownBy: 'service',
      when: 'A calendar date is invalid or the date range is reversed.',
      recovery: 'Use YYYY-MM-DD dates with from on or before until.',
    },

    {
      reason: 'upstream_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      when: 'A required member source is unavailable without a valid snapshot.',
      recovery: 'Retry later or inspect coverage with auparl_list_reference.',
    },
    {
      reason: 'upstream_format',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      when: 'The member source could not be interpreted.',
      recovery: 'Report the changed source format to the server operator.',
    },
  ],
  async handler(input, ctx) {
    dateRange(input.from, input.until);
    if (input.vote && !input.member) throw ctx.fail('vote_requires_member');

    const mirror = getMirrorService();
    if (!mirror) throw ctx.fail('mirror_disabled');
    const snapshot = await getMembersService().snapshot(ctx.signal);
    const page = await mirror.searchDivisions(
      { ...input, limit: Math.min(input.limit, 100) },
      snapshot,
      ctx.signal,
    );
    return {
      ...page,
      notices: [
        ...page.notices,
        ...snapshot.notices,
        ...pageNotices(input.limit, input.offset, page.total),
      ],
      attribution: hansardCredit,
    };
  },
  format: formatRecords,
});
