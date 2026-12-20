/** @fileoverview Handbook source schemas and normalized parliamentary service. */
import { z } from 'zod';
import { invalidSourcePhids } from './historical-crosswalk.js';
import type { MemberData, MemberHistory, SeatTerm } from './member-types.js';
import type { parseOpenAustralia } from './open-australia.js';
import { parliamentBounds } from './parliament-bounds.js';

const text = z.string().nullish();
const day = z.union([z.iso.date(), z.literal('')]).nullish();
const strings = z.array(z.string()).nullish();
const segment = z.object({
  Value: text,
  ValueID: z.number().int().nullish(),
  DateStart: day,
  DateEnd: day,
});
const individual = z.object({
  PHID: z.string().regex(/^[A-Z0-9]+$/i),
  GivenName: text,
  MiddleNames: text,
  FamilyName: text,
  PreferredName: text,
  DisplayName: z.string().min(1),
  DateOfBirth: text,
  DateOfDeath: text,
  Party: text,
  PartyAbbrev: text,
  Electorate: text,
  SenateState: text,
  State: text,
  RepresentedStates: strings,
  MPorSenator: strings,
  InCurrentParliament: z.enum(['True', 'False']),
  ServiceHistory_Start: day,
  ServiceHistory_End: day,
  RepresentedParliaments: z.array(z.number().int()).nullish(),
  ElectorateService: z
    .array(z.object({ Electorate: text, State: text, ServiceStart: day, ServiceEnd: day }))
    .nullish(),
  PartyParliamentaryService: z
    .array(segment.extend({ SecondaryService: z.array(segment).nullish() }))
    .nullish(),
  ParliamentaryPositions: strings,
  Occupations: strings,
  Qualifications: strings,
});
const role = z.object({
  PHID: z.string(),
  MID: z.number().int().nullish(),
  SMID: z.number().int().nullish(),
  Role: z.string(),
  Prep: text,
  Entity: text,
  Ministry: text,
  RDateStart: text,
  RDateEnd: text,
  MDateStart: text,
  MDateEnd: text,
});

/** Entity schemas for the fixed Handbook collections. */
export const handbookEntities = {
  individuals: individual,
  ministryrecords: role,
  shadowministryrecords: role,
  parties: z.object({ pID: z.number().int(), Name: z.string().min(1), Abbrev: text }),
  electorates: z.object({
    Electorate: z.string().min(1),
    State: text,
    Established: text,
    Ceased: text,
  }),
  states: z.object({ Name: z.string(), Abbrev: z.string() }),
  parliaments: z.object({
    PID: z.number().int(),
    DateElection: day,
    DateOpening: day,
    DateDissolution: day,
  }),
};

const endpointServiceRows = z.array(z.object({ Name: z.string(), DateEnd: z.string() })).min(1);

/** Handbook endpointservice accepts either an OData value envelope or a bare array. */
export const endpointServiceSchema = z.union([
  endpointServiceRows,
  z.object({ value: endpointServiceRows }).transform(({ value }) => value),
]);

type Handbook = { [K in keyof typeof handbookEntities]: z.infer<(typeof handbookEntities)[K]>[] };
type References = MemberData['references'];
type Affiliation = MemberHistory['party_service'][number];
type Service = MemberHistory['service'][number];
type Ministry = MemberHistory['ministries'][number];
const tidy = (value: string | null | undefined) => value?.trim() || null;
const endDate = (value: string | null | undefined) =>
  value === '1900-01-01' || value === '9999-12-31' ? null : tidy(value);

/** Map typographic apostrophes, quotes, Unicode dashes and repeated whitespace to ASCII while preserving case and diacritics. */
export function normalizePunctuation(value: string): string {
  return value
    .replace(/[’‘ʼ]/gu, "'")
    .replace(/[“”]/gu, '"')
    .replace(/\p{Pd}/gu, '-')
    .replace(/\s+/gu, ' ');
}

/** Unicode case-folding for names, parties, electorates and states. */
export function fold(value: string | null | undefined): string {
  return normalizePunctuation((value ?? '').normalize('NFKD').replace(/\p{M}/gu, ''))
    .trim()
    .toLowerCase();
}

function partyReferences(raw: Handbook['parties']): References['parties'] {
  const aliases = new Map<number, string[]>([
    [17, ['ANTI-SOC']],
    [4, ['Liberal Party', 'Country Liberal Party']],
    [9, ['Family First Party']],
    [45, ['National Party', 'Country Liberal Party']],
    [60, ['National Party', 'Country Liberal Party']],
    [54, ['Unite Australia Party']],
    [11, ["Pauline Hanson's One Nation Party"]],
    [74, ['United Australia Party']],
  ]);
  return raw.map((entry) => ({
    id: entry.pID,
    name: entry.Name.trim(),
    abbreviation: tidy(entry.Abbrev),
    aliases: aliases.get(entry.pID) ?? [],
  }));
}

/** Match source-specific spellings before Handbook names, leaving ambiguous affiliates unknown. */
export function openAustraliaParty(
  query: string | null | undefined,
  parties: References['parties'],
) {
  const key = fold(query);
  if (!key) return;
  const aliases = parties.filter((entry) => entry.aliases.some((alias) => fold(alias) === key));
  if (aliases.length) return aliases.length === 1 ? aliases[0] : undefined;
  return parties.find((entry) => fold(entry.name) === key);
}

function indexRoles(rows: Handbook['ministryrecords']): Map<string, Ministry[]> {
  const byPhid = new Map<string, Ministry[]>();
  for (const row of rows) {
    const entry = {
      role: row.Role,
      portfolio: tidy(row.Entity),
      ministry: tidy(row.Ministry),
      ministry_id: row.MID ?? row.SMID ?? null,
      preposition: tidy(row.Prep),
      from: tidy(row.RDateStart),
      until: endDate(row.RDateEnd),
      ministry_from: tidy(row.MDateStart),
      ministry_until: endDate(row.MDateEnd),
    };
    const bucket = byPhid.get(row.PHID);
    if (bucket) bucket.push(entry);
    else byPhid.set(row.PHID, [entry]);
  }
  return byPhid;
}

function parliamentNumbers(
  period: Pick<Service, 'from' | 'until'>,
  parliaments: References['parliaments'],
  represented?: number[],
) {
  return parliaments
    .filter((p, index) => {
      const { start, endExclusive: end } = parliamentBounds(p, parliaments[index + 1]);
      return (
        (!represented || represented.includes(p.number)) &&
        (!period.from || !end || period.from < end) &&
        (!period.until || !start || period.until > start || period.from === start)
      );
    })
    .map((p) => p.number);
}

function senateState(
  raw: Handbook['individuals'][number],
  period: Pick<Service, 'from' | 'until'>,
  terms: readonly SeatTerm[],
  stateNames: ReadonlyMap<string, string>,
  currentSenate: boolean,
): string | null {
  const official = tidy(raw.SenateState);
  if (official) return stateNames.get(fold(official)) ?? official;
  let dated: string | undefined;
  for (const term of terms) {
    if (
      term.house !== 'senate' ||
      !term.from ||
      !period.from ||
      (period.until && term.from > period.until) ||
      (term.until && period.from > term.until)
    )
      continue;
    const state = stateNames.get(fold(term.state));
    if (!state) continue;
    if (dated && dated !== state) return null;
    dated = state;
  }
  if (dated) return dated;
  if (!currentSenate || period.until !== null) return null;
  const current = stateNames.get(fold(raw.State));
  return current && raw.RepresentedStates?.some((state) => stateNames.get(fold(state)) === current)
    ? current
    : null;
}

function officialService(
  raw: Handbook['individuals'][number],
  parliaments: References['parliaments'],
  terms: readonly SeatTerm[],
  stateNames: ReadonlyMap<string, string>,
): Service[] {
  const represented = raw.RepresentedParliaments ?? [];
  const house = (raw.ElectorateService ?? []).map((row): Service => {
    const period = { from: tidy(row.ServiceStart), until: endDate(row.ServiceEnd) };
    return {
      ...period,
      house: 'representatives',
      electorate: tidy(row.Electorate),
      state: tidy(row.State),
      parliaments: parliamentNumbers(period, parliaments, represented),
    };
  });
  const senate: Service[] = [];
  const currentSenate =
    raw.InCurrentParliament === 'True' && house.every((entry) => entry.until !== null);
  if (raw.MPorSenator?.includes('Senator')) {
    for (const row of raw.PartyParliamentaryService ?? []) {
      const period = {
        from: tidy(row.DateStart),
        until:
          raw.InCurrentParliament === 'True' && row.DateEnd === raw.ServiceHistory_End
            ? null
            : endDate(row.DateEnd),
      };
      const belongsToHouse = house.some(
        (entry) =>
          entry.from === period.from ||
          (entry.from &&
            period.from &&
            entry.from <= period.from &&
            (!entry.until || entry.until > period.from)),
      );
      if (belongsToHouse) continue;
      senate.push({
        ...period,
        house: 'senate',
        electorate: null,
        state: senateState(raw, period, terms, stateNames, currentSenate),
        parliaments: parliamentNumbers(period, parliaments, represented),
      });
    }
  }
  return [...house, ...senate].sort((a, b) => (b.from ?? '').localeCompare(a.from ?? ''));
}

function officialParties(
  raw: Handbook['individuals'][number],
  byId: Map<number, References['parties'][number]>,
): Affiliation[] {
  const unique = new Map<string, Affiliation>();
  for (const row of raw.PartyParliamentaryService ?? []) {
    for (const child of row.SecondaryService ?? []) {
      const canon = byId.get(child.ValueID ?? -1);
      const entry = {
        party: canon?.name ?? tidy(child.Value),
        abbreviation: canon?.abbreviation ?? null,
        from: tidy(child.DateStart),
        until:
          raw.InCurrentParliament === 'True' && child.DateEnd === raw.ServiceHistory_End
            ? null
            : endDate(child.DateEnd),
      };
      unique.set(JSON.stringify(entry), entry);
    }
  }
  return [...unique.values()].sort((a, b) => (b.from ?? '').localeCompare(a.from ?? ''));
}

/** Join all ministry rows, official histories, and exact OA crosswalk identities. */
export function normalizeHandbook(
  raw: Handbook,
  people: ReturnType<typeof parseOpenAustralia>,
): Pick<MemberData, 'members' | 'references'> {
  const references = {
    parties: partyReferences(raw.parties),
    electorates: raw.electorates.map((r) => ({
      name: r.Electorate,
      state: tidy(r.State),
      established: tidy(r.Established),
      ceased: endDate(r.Ceased),
    })),
    states: raw.states
      .filter((r) => r.Name && r.Abbrev)
      .map((r) => ({ name: r.Name, abbreviation: r.Abbrev })),
    parliaments: raw.parliaments
      .map((r) => ({
        number: r.PID,
        election: tidy(r.DateElection),
        opening: tidy(r.DateOpening),
        dissolution: endDate(r.DateDissolution),
      }))
      .sort((a, b) => a.number - b.number),
  };
  const ministries = indexRoles(raw.ministryrecords);
  const shadow = indexRoles(raw.shadowministryrecords);
  const handbookPhids = new Set(raw.individuals.map(({ PHID }) => fold(PHID)));
  const byPhid = new Map<string, string>();
  for (const [id, person] of people) {
    if (!person.phid) continue;
    const key = fold(person.phid);
    if (byPhid.has(key)) throw new Error('Duplicate PHID in OpenAustralia crosswalk');
    byPhid.set(key, id);
  }
  for (const [id, replacement] of invalidSourcePhids) {
    const person = people.get(id);
    if (!person || handbookPhids.has(fold(person.phid))) continue;
    const key = fold(replacement);
    if (handbookPhids.has(key) && !byPhid.has(key)) byPhid.set(key, id);
  }
  const partiesById = new Map(references.parties.map((entry) => [entry.id, entry]));
  const stateNames = new Map(
    references.states.flatMap(
      (entry) =>
        [
          [fold(entry.name), entry.name],
          [fold(entry.abbreviation), entry.name],
        ] as const,
    ),
  );
  const electorateStates = new Map<string, Set<string>>();
  for (const entry of references.electorates) {
    if (!entry.state) continue;
    const key = fold(entry.name);
    const states = electorateStates.get(key) ?? new Set();
    states.add(entry.state);
    electorateStates.set(key, states);
  }
  const addState = (term: SeatTerm, service: Service[]): SeatTerm => {
    const dated = service.find(
      (entry) =>
        entry.house === term.house &&
        entry.electorate === term.electorate &&
        (!entry.until || !term.from || entry.until > term.from) &&
        (!entry.from || !term.until || entry.from < term.until),
    );
    const candidates = electorateStates.get(fold(term.electorate));
    const inferred = candidates?.size === 1 ? [...candidates][0] : null;
    return {
      ...term,
      state: stateNames.get(fold(term.state)) ?? term.state ?? dated?.state ?? inferred ?? null,
    };
  };
  const members = raw.individuals.map((row): MemberHistory => {
    const personId = byPhid.get(fold(row.PHID));
    const oa = personId ? people.get(personId) : undefined;
    const terms = oa?.terms ?? [];
    const service = officialService(row, references.parliaments, terms, stateNames);
    const seatTerms = terms.map((term) => addState(term, service));
    const current = row.InCurrentParliament === 'True';
    const summary = current
      ? (service.find((entry) => entry.until === null) ?? service[0])
      : service[0];
    return {
      phid: row.PHID,
      person_id: personId ?? null,
      name: row.DisplayName,
      given_name: tidy(row.GivenName),
      middle_names: tidy(row.MiddleNames),
      family_name: tidy(row.FamilyName),
      preferred_name: tidy(row.PreferredName),
      birth: tidy(row.DateOfBirth),
      death: tidy(row.DateOfDeath),
      party: tidy(row.Party),
      abbreviation: tidy(row.PartyAbbrev),
      electorate: summary?.electorate ?? null,
      state: summary?.state ?? null,
      houses: [...new Set(service.map((entry) => entry.house))],
      from: tidy(row.ServiceHistory_Start),
      until: current ? null : endDate(row.ServiceHistory_End),
      sitting_now: current,
      handbook_available: true,
      parliaments: row.RepresentedParliaments ?? [],
      service,
      party_service: officialParties(row, partiesById),
      positions: row.ParliamentaryPositions ?? [],
      ministries: ministries.get(row.PHID) ?? [],
      shadow_ministries: shadow.get(row.PHID) ?? [],
      occupations: row.Occupations ?? [],
      qualifications: row.Qualifications ?? [],
      seat_terms: seatTerms,
    };
  });
  const joined = new Set(members.map((member) => member.person_id));
  for (const [id, oa] of people) {
    if (joined.has(id)) continue;
    const seatTerms = oa.terms.map((term) => addState(term, []));
    const latest = seatTerms[0];
    const party = openAustraliaParty(latest?.party, references.parties);
    const service = seatTerms.map((term) => ({
      house: term.house,
      electorate: term.electorate,
      state: term.state,
      from: term.from,
      until: term.until,
      parliaments: parliamentNumbers(term, references.parliaments),
    }));
    members.push({
      phid: oa.phid,
      person_id: id,
      name: oa.name,
      given_name: oa.names?.given ?? null,
      middle_names: null,
      family_name: oa.names?.family ?? null,
      preferred_name: null,
      birth: null,
      death: null,
      party: party?.name ?? null,
      abbreviation: party?.abbreviation ?? null,
      houses: [...new Set(seatTerms.map((term) => term.house))],
      electorate: latest?.electorate ?? null,
      state: latest?.state ?? null,
      from: seatTerms.at(-1)?.from ?? null,
      until: latest?.until ?? null,
      sitting_now: seatTerms.some((term) => term.until === null),
      handbook_available: false,
      parliaments: [...new Set(service.flatMap((entry) => entry.parliaments))].sort(
        (a, b) => a - b,
      ),
      service,
      party_service: [],
      positions: [],
      ministries: [],
      shadow_ministries: [],
      occupations: [],
      qualifications: [],
      seat_terms: seatTerms,
    });
  }
  return { members, references };
}
