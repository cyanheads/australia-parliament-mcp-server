/** Retrieve official histories for a caller-ordered batch of parliamentary identifiers. */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { memberHistorySchema, memberIdSchema } from '../../../services/members/member-types.js';
import { getMembersService } from '../../../services/members/members-service.js';
import {
  type MemberActivityResult,
  memberStatsSchema,
} from '../../../services/mirror/member-activity.js';
import { getMirrorService } from '../../../services/mirror/mirror-service.js';
import { annotations, creditSchema, formatRecords, memberCredit } from '../tool-fields.js';

const missingSeatLinkNotice =
  'Indexed activity is unavailable for a member whose Parliamentary Handbook record has no linked OpenAustralia seat terms yet (seat_terms is empty).';

const activityUnavailableNotice: Record<
  Exclude<MemberActivityResult['status'], 'ready'>,
  string
> = {
  initializing: 'Activity counts are unavailable during mirror initialization.',
  busy: 'Activity counts are unavailable because the mirror is busy. Retry later for counts.',
  timeout: 'The activity read timed out. Retry with fewer IDs for counts.',
};

export const getMemberTool = tool('auparl_get_member', {
  description:
    'Read the service, party, parliamentary positions, ministries and seat history of up to 25 federal parliamentarians. Supply Handbook PHIDs or prefixed OpenAustralia IDs. Extra IDs are returned for the next call. An initialized mirror adds speech and recorded vote counts.',
  annotations,
  input: z.object({
    ids: z
      .array(
        z.string().trim().describe('PHID or OpenAustralia person/, member/ or lord/ identifier.'),
      )
      .min(1)
      .describe(
        'Member IDs from auparl_search_members in the order to return, e.g. ["00AOU","person/10007"]. The first 25 are answered.',
      ),
  }),
  output: z.object({
    results: z
      .array(
        z
          .discriminatedUnion('found', [
            z
              .object({
                id: z.string().describe('Member identifier supplied for this lookup.'),
                found: z.literal(true).describe('The member was found.'),
                member: memberHistorySchema,
                activity: memberStatsSchema
                  .nullable()
                  .describe(
                    'Indexed activity, or null when the mirror is disabled or unavailable, or when an unlinked member has service overlapping loaded Hansard coverage.',
                  ),
              })
              .describe('A found member and any indexed activity.'),
            z
              .object({
                id: z.string().describe('Member identifier supplied for this lookup.'),
                found: z.literal(false).describe('No member matched this identifier.'),
              })
              .describe('An unresolved member identifier.'),
          ])
          .describe('One result for an input member identifier.'),
      )
      .describe('One result for each processed input, retaining duplicates.'),
    deferred_ids: z
      .array(z.string())
      .describe('Unprocessed identifiers to submit on the next call.'),
    notices: z.array(z.string()).describe('Lookup, freshness and index availability details.'),
    attribution: creditSchema,
  }),
  errors: [
    {
      reason: 'invalid_id',
      code: JsonRpcErrorCode.ValidationError,
      when: 'An input is neither a PHID nor a prefixed OpenAustralia identifier.',
      recovery: 'Inspect topic id_formats in auparl_list_reference and retry.',
    },
    {
      reason: 'upstream_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      when: 'No usable member snapshot could be loaded.',
      recovery: 'Retry later or inspect coverage with auparl_list_reference.',
    },
    {
      reason: 'upstream_format',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      when: 'The official source changed its record format.',
      recovery: 'Report the changed source format to the server operator.',
    },
  ],
  async handler({ ids }, ctx) {
    const invalidPositions = ids.flatMap((id, index) =>
      memberIdSchema.safeParse(id).success ? [] : [index],
    );
    if (invalidPositions.length) {
      throw ctx.fail(
        'invalid_id',
        `Expected a PHID or a prefixed OpenAustralia identifier at zero-based positions ${invalidPositions.join(', ')} in ids.`,
      );
    }
    const snapshot = await getMembersService().snapshot(ctx.signal);
    const mirror = getMirrorService();
    const notices = [...snapshot.notices];
    const requested = ids.slice(0, 25).map((id) => ({ id, member: snapshot.history(id) }));
    const members = [...new Set(requested.flatMap(({ member }) => (member ? [member] : [])))];
    const activity =
      mirror && members.length ? await mirror.memberActivity(members, ctx.signal) : undefined;
    const stats = activity?.status === 'ready' ? activity.stats : undefined;
    const results = requested.map(({ id, member }) =>
      member
        ? { id, found: true as const, member, activity: stats?.get(member) ?? null }
        : { id, found: false as const },
    );
    if (activity && activity.status !== 'ready') {
      notices.push(activityUnavailableNotice[activity.status]);
    } else if (activity?.status === 'ready' && activity.missingSeatLink) {
      notices.push(missingSeatLinkNotice);
    }
    if (results.some((row) => !row.found))
      notices.push('An identifier was not found. Use auparl_search_members to resolve a name.');
    const deferred_ids = ids.slice(25);
    if (deferred_ids.length)
      notices.push('Submit deferred_ids in the next auparl_get_member call.');
    return { results, deferred_ids, notices, attribution: memberCredit };
  },
  format: formatRecords,
});
