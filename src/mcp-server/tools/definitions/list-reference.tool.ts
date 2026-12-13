/** Reference data for constructing parliamentary searches and interpreting source coverage. */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { cachedSittingListing } from '../../../services/hansard/hansard-service.js';
import { COVERAGE_START, HouseSchema } from '../../../services/hansard/types.js';
import {
  memberReferencesSchema,
  presidingOffices,
} from '../../../services/members/member-types.js';
import { getMembersService } from '../../../services/members/members-service.js';
import { getMirrorService } from '../../../services/mirror/mirror-service.js';
import { hansardCoverageNotice, hansardLatestListedNotice } from '../sitting-selector.js';
import {
  annotations,
  creditSchema,
  formatRecords,
  hansardCredit,
  memberCredit,
  optionalField,
} from '../tool-fields.js';

const vocabulary = {
  houses: [
    {
      value: 'representatives',
      meaning:
        'House of Representatives, including chamber and federation_chamber (historically the Main Committee).',
    },
    { value: 'senate', meaning: 'Senate. A House venue selector does not apply.' },
  ],
  talk_types: [
    { value: 'speech', meaning: 'A speech in the proceedings.' },
    { value: 'continuation', meaning: 'Continuation of a speech.' },
    { value: 'interjection', meaning: 'An interjection. Request explicitly in speech search.' },
  ],
  search_syntax: [
    {
      value: 'climate policy',
      meaning: 'Both words must match. Unquoted words match related forms through stemming.',
    },
    {
      value: 'climate AND policy',
      meaning:
        'Explicit conjunction, identical to whitespace. Lowercase and or quoted "AND" match as words.',
    },
    {
      value: '"climate change"',
      meaning:
        'Match these unstemmed words adjacent and in order within one field. Case and diacritics are ignored.',
    },
    {
      value: 'housing NOT rent',
      meaning:
        'Exclude the following term (word, prefix*, or quoted literal; AND NOT is also accepted). NOT requires a positive term first and replaces -term; NEAR is not supported. Lowercase not or quoted "NOT" match as words.',
    },
    {
      value: 'budget OR treasury',
      meaning:
        'Match either clause. OR has the lowest precedence; whitespace, AND and binary NOT bind within each clause.',
    },
    {
      value: 'parliam*',
      meaning:
        'Match unstemmed words beginning with the stated prefix. Case and diacritics are ignored.',
    },
    {
      value: 'query_scope: "text"',
      meaning:
        'Restrict query matching (including NOT exclusions) to spoken speech text only, excluding debate headings and speaker names. Default "all" searches text, headings and speaker; heading and speaker filters remain independent.',
    },
  ],
  id_formats: [
    { value: '00AOU', meaning: 'Parliamentary Handbook PHID. All-digit bare IDs are also PHIDs.' },
    { value: 'person/10007', meaning: 'OpenAustralia person across all terms.' },
    { value: 'member/823', meaning: 'House seat term. Use lord/ for a Senate term.' },
    {
      value: 'representatives/2026-11-26.3.3',
      meaning:
        'House-qualified position for a speech or division. Full uk.org.publicwhip IDs also work.',
    },
    {
      value: 'r7554',
      meaning: 'ParlInfo bill ID. Case-insensitive, including Senate s-prefixed IDs.',
    },
  ],
};
const houseDates = z.object({
  representatives: z.iso
    .date()
    .nullable()
    .describe('Latest House of Representatives date in this dataset, if available.'),
  senate: z.iso.date().nullable().describe('Latest Senate date in this dataset, if available.'),
});
const coverage = z
  .object({
    start: z.iso.date().describe('Earliest supported Hansard date.'),
    scope: z.string().describe('Proceedings covered by the archive.'),
    latest_source: houseDates.describe('Latest dates listed in the upstream archive.'),
    latest_loaded: houseDates
      .nullable()
      .describe('Latest dates loaded for indexed search, or null when the mirror is disabled.'),
    mirror_state: z.string().describe('Current mirror status, including disabled.'),
    mirror_ready: z.boolean().describe('Whether indexed searches can run.'),
    last_sync: z
      .string()
      .nullable()
      .describe('Last completed mirror refresh timestamp, if available.'),
    unknown_venue_days: z
      .number()
      .int()
      .nullable()
      .describe(
        'Number of loaded House sittings whose venues could not be distinguished, or null when the mirror is disabled.',
      ),
    failed_days: z
      .array(
        z
          .object({
            house: HouseSchema,
            date: z.iso.date().describe('Date of the affected sitting.'),
            reason: z.string().describe('Latest sync problem for this sitting.'),
            loaded: z.boolean().describe('Whether parsed Hansard is available in the mirror.'),
            venue_known: z
              .boolean()
              .nullable()
              .describe(
                'Whether the split is known for loaded House Hansard, or null if inapplicable.',
              ),
          })
          .describe('One sitting with a reported sync problem.'),
      )
      .nullable()
      .describe('Latest per-sitting sync issues, or null when the mirror is disabled.'),
    handbook_fetched_at: z.string().describe('When the current Handbook snapshot was retrieved.'),
    handbook_cache_age_seconds: z
      .number()
      .int()
      .nonnegative()
      .describe('Elapsed seconds since this local Handbook snapshot was retrieved.'),
    handbook_refresh: z
      .array(
        z
          .object({
            entity: z.string().describe('Handbook dataset name.'),
            refreshed_at: z.string().describe('Last refresh timestamp reported by the Handbook.'),
          })
          .describe('One Handbook dataset refresh record.'),
      )
      .describe('Refresh timestamps by Handbook dataset.'),
  })
  .describe('Archive and Handbook coverage and freshness.');
const topic = z.enum([
  'houses',
  'parliaments',
  'parties',
  'electorates',
  'states',
  'sitting_days',
  'talk_types',
  'search_syntax',
  'id_formats',
  'coverage',
]);
export const listReferenceTool = tool('auparl_list_reference', {
  description:
    'Look up accepted house, party, electorate, state and parliament values, search syntax, identifier formats, sitting dates or source coverage. For sitting_days provide a house and year. Coverage reports the latest sittings, per-sitting sync issues, unknown venues and Handbook refresh.',
  annotations,
  input: z.object({
    topic: topic.describe('Reference table or lookup guide.'),
    house: optionalField(HouseSchema).describe('Required for sitting_days only.'),
    year: z
      .number()
      .int()
      .min(1)
      .max(9999)
      .optional()
      .describe('Four-digit calendar year for sitting_days only.'),
  }),
  output: z.object({
    topic: topic.describe('Reference topic requested.'),
    data: z
      .union([
        z
          .object({
            entries: z
              .array(
                z
                  .object({
                    value: z.string().describe('Accepted value or example expression.'),
                    meaning: z.string().describe('Meaning of the value or expression.'),
                  })
                  .describe('One vocabulary or syntax entry.'),
              )
              .describe('Accepted values or examples for the requested topic.'),
          })
          .describe('Guide to houses, talk types, query syntax or identifiers.'),
        memberReferencesSchema
          .pick({ parties: true })
          .extend({
            presiding_offices: z.array(z.string()).describe('Codes identifying presiding offices.'),
          })
          .describe('Party vocabulary and presiding office codes.'),
        memberReferencesSchema
          .pick({ electorates: true })
          .describe('Federal electorate vocabulary.'),
        memberReferencesSchema.pick({ states: true }).describe('State and territory vocabulary.'),
        memberReferencesSchema
          .pick({ parliaments: true })
          .describe('Federal parliament numbers and dates.'),
        z
          .object({
            house: HouseSchema,
            year: z.number().int().describe('Calendar year requested.'),
            dates: z
              .array(z.iso.date())
              .describe('Published Canberra sitting dates for this house and year.'),
          })
          .describe('Published sitting dates for a house and year.'),
        coverage,
      ])
      .describe('The selected table, guide or coverage record.'),
    notices: z.array(z.string()).describe('Source coverage or freshness details.'),
    attribution: creditSchema,
  }),
  errors: [
    {
      reason: 'invalid_reference_filter',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A sitting_days selector is missing, or another topic has a house or year selector.',
      recovery:
        'Supply missing selectors for sitting_days or remove unexpected selectors for other topics.',
    },
    {
      reason: 'upstream_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      when: 'The requested source could not be read.',
      recovery: 'Retry the reference lookup when its source is available.',
    },
    {
      reason: 'upstream_format',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      when: 'A listing or member record changed shape.',
      recovery: 'Report the changed source format to the server operator.',
    },
  ],
  async handler(input, ctx) {
    const base = { topic: input.topic, notices: [] as string[], attribution: memberCredit };
    if (input.topic === 'sitting_days') {
      if (!input.house || input.year === undefined) {
        const missing = [!input.house && 'house', input.year === undefined && 'year']
          .filter(Boolean)
          .join(' and ');
        throw ctx.fail('invalid_reference_filter', undefined, {
          recovery: { hint: `Supply ${missing} for topic sitting_days.` },
        });
      }
      const yearEnd = `${String(input.year).padStart(4, '0')}-12-31`;
      const beforeCoverage = yearEnd < COVERAGE_START;
      const listing = beforeCoverage ? [] : await cachedSittingListing(input.house, ctx.signal);
      if (beforeCoverage) base.notices.push(hansardCoverageNotice);
      const latest = listing.at(-1)?.date;
      if (latest && yearEnd > latest)
        base.notices.push(hansardLatestListedNotice(input.house, latest));
      const dates = listing
        .map((day) => day.date)
        .filter((date) => Number(date.slice(0, 4)) === input.year);
      return {
        ...base,
        attribution: hansardCredit,
        data: { house: input.house, year: input.year, dates },
      };
    }
    if (input.house || input.year !== undefined) {
      const unexpected = [input.house && 'house', input.year !== undefined && 'year']
        .filter(Boolean)
        .join(' and ');
      throw ctx.fail('invalid_reference_filter', undefined, {
        recovery: { hint: `Remove ${unexpected} for topic ${input.topic}.` },
      });
    }
    if (
      input.topic === 'houses' ||
      input.topic === 'talk_types' ||
      input.topic === 'search_syntax' ||
      input.topic === 'id_formats'
    )
      return { ...base, data: { entries: vocabulary[input.topic] } };
    const members = await getMembersService().snapshot(ctx.signal);
    base.notices.push(...members.notices);
    switch (input.topic) {
      case 'parties':
        return {
          ...base,
          data: { parties: members.references.parties, presiding_offices: [...presidingOffices] },
        };
      case 'electorates':
        return { ...base, data: { electorates: members.references.electorates } };
      case 'states':
        return { ...base, data: { states: members.references.states } };
      case 'parliaments':
        return { ...base, data: { parliaments: members.references.parliaments } };
      case 'coverage': {
        const [reps, senate, index] = await Promise.all([
          cachedSittingListing('representatives', ctx.signal),
          cachedSittingListing('senate', ctx.signal),
          getMirrorService()?.status(),
        ]);
        return {
          ...base,
          attribution: `${hansardCredit} ${memberCredit}`,
          data: {
            start: COVERAGE_START,
            scope:
              'Federal House and Senate proceedings. Excludes committees, Estimates, questions on notice, petitions text and bill progress.',
            latest_source: {
              representatives: reps.at(-1)?.date ?? null,
              senate: senate.at(-1)?.date ?? null,
            },
            latest_loaded: index?.latest_loaded ?? null,
            mirror_state: index?.status ?? 'disabled',
            mirror_ready: index?.ready ?? false,
            last_sync: index?.completedAt ?? null,
            unknown_venue_days: index?.unknown_venue_days ?? null,
            failed_days: index?.failed_days ?? null,
            handbook_fetched_at: members.fetched_at,
            handbook_cache_age_seconds: Math.max(
              0,
              Math.floor((Date.now() - Date.parse(members.fetched_at)) / 1000),
            ),
            handbook_refresh: members.upstream_refresh,
          },
        };
      }
    }
  },
  format: formatRecords,
});
