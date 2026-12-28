/** @fileoverview Member identities, histories and reference data. */
import { z } from 'zod';

/** House identifiers shared by membership and proceedings. */
export const memberHouseSchema = z
  .enum(['representatives', 'senate'])
  .describe('House of parliamentary service.');
export type MemberHouse = z.infer<typeof memberHouseSchema>;

/** A bare PHID or namespaced OpenAustralia identifier. */
export const memberIdSchema = z
  .string()
  .trim()
  .regex(/^(?:[a-z0-9]+|(?:uk\.org\.publicwhip\/)?(?:person|member|lord)\/[1-9]\d*)$/i);

/** Source identifiers are independently nullable. */
export const personIdentitySchema = z.object({
  phid: z.string().nullable().describe('Official Handbook identifier, including numeric PHIDs.'),
  person_id: z.string().nullable().describe('OpenAustralia person ID across terms.'),
  term_id: z.string().nullable().describe('OpenAustralia ID for a single seat term.'),
  name: z.string().nullable().describe('Parliamentarian’s display name.'),
});
export type PersonIdentity = z.infer<typeof personIdentitySchema>;

const dates = {
  from: z.iso.date().nullable().describe('Start of service.'),
  until: z.iso.date().nullable().describe('End of service, null for an open term.'),
};
const seat = {
  house: memberHouseSchema,
  electorate: z.string().nullable().describe('House electorate, if recorded.'),
  state: z.string().nullable().describe('State or territory of service.'),
};
const party = {
  party: z.string().nullable().describe('Canonical party name.'),
  abbreviation: z.string().nullable().describe('Handbook party abbreviation.'),
};

/** Dated affiliation with presiding offices reported separately. */
const partyAtDateSchema = z.object({
  ...party,
  office_code: z.string().nullable().describe('Presiding office code, if present.'),
});
export type PartyAtDate = z.infer<typeof partyAtDateSchema>;

/** A single seat term from OpenAustralia, including party changes. */
const seatTermSchema = z
  .object({
    id: z.string().describe('OpenAustralia seat-term ID.'),
    person_id: z.string().describe('OpenAustralia person ID across terms.'),
    ...seat,
    ...dates,
    party: z.string().nullable().describe('Canonical party name, if known.'),
    office_code: z.string().nullable().describe('OpenAustralia presiding office code, if present.'),
    start_reason: z.string().nullable().describe('Source reason the term began.'),
    end_reason: z.string().nullable().describe('Source reason the term ended.'),
  })
  .describe('OpenAustralia term of service.');
export type SeatTerm = z.infer<typeof seatTermSchema>;

const serviceSchema = z
  .object({
    ...seat,
    ...dates,
    parliaments: z.array(z.number().int()).describe('Parliaments represented during this service.'),
  })
  .describe('House and seat service interval.');
const partyServiceSchema = z
  .object({ ...party, ...dates })
  .describe('Party affiliation over a date interval.');
const ministrySchema = z
  .object({
    role: z.string().describe('Published office or appointment.'),
    from: z.string().nullable().describe('First date of the service interval.'),
    until: z.string().nullable().describe('End date as recorded, null when open or unavailable.'),
    portfolio: z.string().nullable().describe('Portfolio associated with the appointment.'),
    ministry: z.string().nullable().describe('Ministry name as published.'),
    ministry_id: z.number().int().nullable().describe('Handbook ministry identifier.'),
    preposition: z.string().nullable().describe('Published connector between role and portfolio.'),
    ministry_from: z.string().nullable().describe('Start of the ministry as recorded.'),
    ministry_until: z.string().nullable().describe('End of the ministry as recorded.'),
  })
  .describe('A ministerial appointment, including its ministry term.');

const appointments = {
  ministries: z.array(ministrySchema).describe('Ministerial appointments.'),
  shadow_ministries: z.array(ministrySchema).describe('Shadow ministerial appointments.'),
};

/** Search result with canonical party and service summary. */
export const memberCardSchema = z
  .object({
    phid: z.string().nullable().describe('Official Handbook identifier, including numeric PHIDs.'),
    person_id: z.string().nullable().describe('OpenAustralia person ID across terms.'),
    name: z.string().describe('Parliamentarian’s display name.'),
    party: party.party.describe('Latest party name, if known.'),
    abbreviation: party.abbreviation.describe('Latest party abbreviation, if known.'),
    houses: z.array(memberHouseSchema).describe('Houses in which the member has served.'),
    electorate: seat.electorate.describe(
      'Electorate of the current or latest service record, null for Senate service or if unknown.',
    ),
    state: seat.state.describe('State or territory of the current or latest service record.'),
    ...dates,
    sitting_now: z.boolean().describe('Current parliamentary membership.'),
  })
  .describe('A parliamentarian matching the search.');
/** Search cards include appointment records only when filtering by office. */
export const memberSearchRowSchema = memberCardSchema
  .extend({
    on_date: z
      .object({ ...seat, ...party, ...dates })
      .optional()
      .describe(
        'Seat, service dates and affiliation on service_date. The later qualifying service wins on a transition day. Party fields are null when unknown.',
      ),
    ministries: appointments.ministries.optional().describe('Matching ministerial appointments.'),
    shadow_ministries: appointments.shadow_ministries
      .optional()
      .describe('Matching shadow ministerial appointments.'),
  })
  .describe('A matching parliamentarian, with appointments when filtering by office.');
export type MemberSearchRow = z.infer<typeof memberSearchRowSchema>;

/** Member history with explicit Handbook availability. */
export const memberHistorySchema = memberCardSchema
  .extend({
    handbook_available: z.boolean().describe('Whether an official Handbook record is available.'),
    given_name: z.string().nullable().describe('Given name in the official record.'),
    family_name: z.string().nullable().describe('Family name in the official record.'),
    preferred_name: z.string().nullable().describe('Preferred name where recorded.'),
    middle_names: z.string().nullable().describe('Middle names where recorded.'),
    birth: z.string().nullable().describe('Birth date at published precision.'),
    death: z.string().nullable().describe('Death date at published precision.'),
    parliaments: z.array(z.number().int()).describe('Federal parliaments represented, by number.'),
    service: z.array(serviceSchema).describe('Dated seat or state service.'),
    party_service: z.array(partyServiceSchema).describe('Dated party affiliations.'),
    positions: z.array(z.string()).describe('Parliamentary positions as recorded.'),
    ...appointments,
    occupations: z.array(z.string()).describe('Occupations recorded by the Handbook.'),
    qualifications: z.array(z.string()).describe('Qualifications recorded by the Handbook.'),
    seat_terms: z
      .array(seatTermSchema)
      .describe('OpenAustralia seat terms across houses and party changes.'),
  })
  .describe('Official history and OpenAustralia terms for one person.');
export type MemberHistory = z.infer<typeof memberHistorySchema>;

/** Handbook party with source spellings mapped to it. */
const partyReferenceSchema = z
  .object({
    id: z.number().int().describe('Official party identifier.'),
    name: z.string().describe('Party name.'),
    abbreviation: z.string().nullable().describe('Abbreviation used by the Handbook.'),
    aliases: z.array(z.string()).describe('Alternate names accepted in party searches.'),
  })
  .describe('A political party recognized by the Handbook.');
const electorateReferenceSchema = z
  .object({
    name: z.string().describe('Electorate name.'),
    state: z.string().nullable().describe('State or territory of service.'),
    established: z.string().nullable().describe('Establishment date at published precision.'),
    ceased: z.string().nullable().describe('Abolition date at published precision.'),
  })
  .describe('A federal electorate and its dates.');
const stateReferenceSchema = z
  .object({
    name: z.string().describe('State or territory name.'),
    abbreviation: z.string().describe('Common abbreviation.'),
  })
  .describe('An Australian state or territory.');
const parliamentReferenceSchema = z
  .object({
    number: z.number().int().describe('Federal parliament number.'),
    election: z.iso.date().nullable().describe('Election date.'),
    opening: z.iso.date().nullable().describe('Opening date.'),
    dissolution: z.iso.date().nullable().describe('Dissolution date, if recorded.'),
  })
  .describe('One federal parliament and its key dates.');
export const memberReferencesSchema = z.object({
  parties: z.array(partyReferenceSchema).describe('Handbook political parties.'),
  electorates: z
    .array(electorateReferenceSchema)
    .describe('Historical and current federal electorates.'),
  states: z.array(stateReferenceSchema).describe('Australian states and territories.'),
  parliaments: z
    .array(parliamentReferenceSchema)
    .describe('Federal parliaments represented, by number.'),
});

/** Increment when normalization changes without changing the stored shape. */
export const memberNormalizationRevision = 1;

/** Serializable normalized cache shared by the live server and mirror. */
export const memberDataSchema = z.object({
  version: z.literal(1),
  normalization_revision: z.number().int().positive().optional(),
  fetched_at: z.iso.datetime().describe('Local snapshot retrieval time.'),
  refresh_day: z.iso.date().describe('Snapshot refresh day beginning at 03:00 UTC.'),
  upstream_refresh: z.array(z.object({ entity: z.string(), refreshed_at: z.string() })),
  members: z.array(memberHistorySchema).describe('Normalized parliamentarian records.'),
  references: memberReferencesSchema,
});
export type MemberData = z.infer<typeof memberDataSchema>;

/** Search filters applied together against compatible service. */
export interface MemberSearch {
  electorate?: string | undefined;
  house?: MemberHouse | undefined;
  name?: string | undefined;
  office?: string | undefined;
  office_date?: string | undefined;
  parliament?: number | undefined;
  party?: string | undefined;
  service_date?: string | undefined;
  sitting_now?: boolean | undefined;
  state?: string | undefined;
}

/** OpenAustralia codes describing the presiding office. */
export const presidingOffices = ['SPK', 'PRES', 'DPRES', 'CWM'];
