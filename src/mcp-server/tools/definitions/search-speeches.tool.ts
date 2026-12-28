/** Search indexed speeches across federal sittings. */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { COVERAGE_START, HouseSchema } from '../../../services/hansard/types.js';
import { getMembersService } from '../../../services/members/members-service.js';
import { indexedThrough } from '../../../services/mirror/mirror-page.js';
import { speechSearchRowSchema } from '../../../services/mirror/mirror-reader.js';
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

export const searchSpeechesTool = tool('auparl_search_speeches', {
  description:
    'Search House and Senate Hansard speeches since 2006 using words, quoted phrases, uppercase AND, binary NOT and OR, and trailing prefix wildcards. Filter by speaker, venue, bill, heading, party or date. Returns verbatim excerpts or full speeches and house-qualified IDs for auparl_get_sitting. Requires an initialized mirror.',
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
    query: optionalField(z.string().trim()).describe(
      'Stemmed words, literal quoted words or phrases, unstemmed trailing-* prefixes, uppercase AND, binary NOT and OR. Searches text, headings and speaker unless query_scope is text. Omit to browse.',
    ),
    query_scope: z
      .enum(['all', 'text'])
      .default('all')
      .describe(
        'Fields searched by query: all (speech text, headings and speaker name) or text (speech body only). Requires query when set to text.',
      ),
    speaker: optionalField(z.string().trim()).describe(
      `Speaker name, PHID or prefixed OpenAustralia ID. Names exclude service known to have ended before ${COVERAGE_START}. On a miss, tries joined name parts, then retries without common titles such as Senator or MP. Use an ID if a fallback would replace a closer historical match.`,
    ),
    venue: optionalField(z.enum(['chamber', 'federation_chamber'])).describe(
      'House venue, excluding days whose venue could not be established.',
    ),
    party: optionalField(z.string().trim()).describe(
      'Party of the speaker on the sitting date. Use a name, abbreviation or alias from auparl_list_reference.',
    ),
    talk_type: optionalField(z.enum(['speech', 'continuation', 'interjection'])).describe(
      'Speech kind. Omit to include speeches and continuations.',
    ),
    order: z
      .enum(['newest', 'relevance'])
      .default('newest')
      .describe('Newest first, or relevance to a nonempty query.'),
    include_full_text: z
      .boolean()
      .default(false)
      .describe('Return complete speech text instead of a verbatim excerpt.'),
    ...pageFields,
  }),
  output: z.object({
    rows: z
      .array(speechSearchRowSchema)
      .describe('Matching speeches with source attribution and historical member data.'),
    ...pageResultFields,
    indexed_through: indexedThrough,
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
      reason: 'mirror_busy',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      retryable: true,
      when: 'Both readers are occupied and the queue is full or its wait expired, or SQLite is locked.',
      recovery: 'Wait briefly, then retry the same search.',
    },
    {
      reason: 'mirror_timeout',
      code: JsonRpcErrorCode.Timeout,
      thrownBy: 'service',
      retryable: true,
      when: 'The Hansard search exceeds its execution deadline.',
      recovery:
        'For date-bounded research, narrow the date window or add the house. Try a more selective text query for searches across the archive.',
    },
    {
      reason: 'mirror_disabled',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Indexed searches are unavailable because the Hansard mirror is disabled.',
      recovery:
        'Use auparl_list_reference with topic sitting_days, then retrieve a date with auparl_get_sitting.',
    },
    {
      reason: 'mirror_initializing',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      when: 'Initial loading has not finished.',
      recovery:
        'Inspect coverage with auparl_list_reference or retrieve a known date with auparl_get_sitting.',
    },
    {
      reason: 'ambiguous_member',
      code: JsonRpcErrorCode.ValidationError,
      thrownBy: 'service',
      when: 'Several members match within the archive period or a fallback would replace a closer historical match.',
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
      reason: 'invalid_query',
      code: JsonRpcErrorCode.ValidationError,
      thrownBy: 'service',
      when: 'The text expression is malformed, or relevance or query_scope text is requested without a query.',
      recovery: 'Inspect auparl_list_reference topic search_syntax and revise the query.',
    },
    {
      reason: 'invalid_venue',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A House venue was supplied with the Senate.',
      recovery: 'Use representatives or omit the house for a venue search.',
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
    if (input.venue && input.house === 'senate') throw ctx.fail('invalid_venue');
    const mirror = getMirrorService();
    if (!mirror) throw ctx.fail('mirror_disabled');
    const snapshot = await getMembersService().snapshot(ctx.signal);
    const page = await mirror.searchSpeeches(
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
