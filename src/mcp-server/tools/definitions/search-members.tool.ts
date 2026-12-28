/** Search the daily member snapshot across compatible periods of service. */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { ministryGapNotices } from '../../../services/members/member-snapshot.js';
import {
  memberHouseSchema,
  memberSearchRowSchema,
} from '../../../services/members/member-types.js';
import { getMembersService } from '../../../services/members/members-service.js';
import { postcodeSeats } from '../../../services/members/postcodes.js';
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
  postcodeCredit,
} from '../tool-fields.js';

export const searchMembersTool = tool('auparl_search_members', {
  description:
    'Find federal parliamentarians by name, party, seat, postcode, house, parliament, service date, current service or ministerial and shadow appointment. Use a returned PHID with auparl_get_member for a full service history.',
  annotations,
  input: z.object({
    name: optionalField(z.string().trim()).describe(
      'One or more complete name words in any order, including preferred names. On a miss, tries joined name parts (e.g. HansonYoung), then retries without common titles such as Senator or MP.',
    ),
    house: optionalField(memberHouseSchema).describe('House of Representatives or Senate service.'),
    party: optionalField(z.string().trim()).describe(
      'Party name, abbreviation or alias from auparl_list_reference. Matches dated affiliation with service_date or service filters, otherwise the latest party.',
    ),
    state: optionalField(z.string().trim()).describe(
      'State or territory name or abbreviation, e.g. Queensland or Qld.',
    ),
    electorate: optionalField(z.string().trim()).describe('House electorate name.'),
    postcode: optionalField(z.string().trim()).describe(
      'Four-digit Australian postcode, e.g. 0800. Finds sitting House members for all matching current electorates. Incompatible with service_date, parliament, house: "senate" and sitting_now: false.',
    ),
    parliament: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Federal parliament number, available in auparl_list_reference.'),
    service_date: optionalField(z.string().trim()).describe(
      'Canberra date (YYYY-MM-DD, e.g. 2023-05-31) covered by parliamentary service. Filters seat, house, parliament and party affiliation on that day. See on_date for the matching seat and party.',
    ),
    sitting_now: z.boolean().optional().describe('Filter by current parliamentary membership.'),
    office: optionalField(z.string().trim()).describe(
      'Complete words from the role and portfolio of one ministerial or shadow appointment, optionally joined by its published connector (e.g. Minister for Health).',
    ),
    office_date: optionalField(z.string().trim()).describe(
      'Canberra date (YYYY-MM-DD, e.g. 2023-06-19) covered by the appointment. Requires office. Returns ministries covering that day, with a notice if only a fallback association is available.',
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
      reason: 'invalid_postcode',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A postcode does not contain exactly four digits.',
      recovery: 'Send a four-digit postcode as text, keeping any leading zero, e.g. 0800.',
    },
    {
      reason: 'postcode_conflict',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A postcode is combined with a service date, parliament, Senate search or sitting_now: false.',
      recovery: 'Omit postcode for historical, Senate or former member searches.',
    },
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
      reason: 'unknown_state',
      code: JsonRpcErrorCode.ValidationError,
      thrownBy: 'service',
      when: 'The state selector does not identify a supported state or territory.',
      recovery: 'Use auparl_list_reference with topic states to find a supported state.',
    },
    {
      reason: 'unknown_electorate',
      code: JsonRpcErrorCode.ValidationError,
      thrownBy: 'service',
      when: 'The electorate selector does not identify a supported electorate.',
      recovery: 'Use auparl_list_reference with topic electorates to find a supported electorate.',
    },
    {
      reason: 'unknown_parliament',
      code: JsonRpcErrorCode.ValidationError,
      thrownBy: 'service',
      when: 'The parliament selector does not identify a supported parliament.',
      recovery: 'Use auparl_list_reference with topic parliaments to find a supported parliament.',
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
      when: 'The office date or service date is not a real calendar date.',
      recovery: 'Use a real calendar date in YYYY-MM-DD format.',
    },
    {
      reason: 'upstream_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      when: 'A member source or a requested postcode map is unavailable without a usable copy.',
      recovery: 'Retry later or inspect coverage with auparl_list_reference.',
    },
    {
      reason: 'upstream_format',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      when: 'Member records or a requested postcode map could not be parsed and no prior copy exists.',
      recovery: 'Report the changed source format to the server operator.',
    },
  ],
  async handler(input, ctx) {
    if (input.office_date && !input.office) throw ctx.fail('office_date_without_office');
    dateRange(input.office_date);
    dateRange(input.service_date);
    const { postcode } = input;
    if (postcode && !/^[0-9]{4}$/u.test(postcode)) throw ctx.fail('invalid_postcode');
    if (
      postcode &&
      (input.service_date ||
        input.parliament ||
        input.house === 'senate' ||
        input.sitting_now === false)
    )
      throw ctx.fail('postcode_conflict');
    const members = getMembersService();
    const snapshot = await members.snapshot(ctx.signal);
    const matches = snapshot.search(
      postcode ? { ...input, house: 'representatives', sitting_now: true } : input,
    );
    const area = postcode
      ? postcodeSeats(postcode, await members.postcodes.snapshot(ctx.signal), snapshot)
      : undefined;
    const all = area
      ? matches.filter((row) => row.electorate !== null && area.seats.has(row.electorate))
      : matches;
    const end = input.offset + Math.min(input.limit, 100);
    const rows = all.slice(input.offset, end);
    const notices = [
      ...snapshot.notices,
      ...(area?.notices ?? []),
      ...pageNotices(input.limit, input.offset, all.length),
    ];
    if (input.office_date) notices.push(...ministryGapNotices(rows, input.office_date));
    if (!all.length && (!area || area.occupied))
      notices.push(
        'No parliamentarians matched. Use complete name words, try fewer filters, or inspect parties and electorates with auparl_list_reference.',
      );
    return {
      rows,
      total: all.length,
      next_offset: end < all.length ? end : null,
      notices,
      attribution: postcode ? postcodeCredit : memberCredit,
    };
  },
  format: formatRecords,
});
