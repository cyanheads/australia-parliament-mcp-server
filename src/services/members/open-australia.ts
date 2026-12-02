/** @fileoverview Exact OpenAustralia person and seat-term joins. */
import { XMLParser } from 'fast-xml-parser';
import { SyntaxValidator } from 'fast-xml-validator';
import Papa from 'papaparse';
import { z } from 'zod';
import { historicalPhids } from './historical-crosswalk.js';
import { memberHouseSchema, presidingOffices, type SeatTerm } from './member-types.js';

const prefix = 'uk.org.publicwhip/';
const personId = z.string().regex(/^uk\.org\.publicwhip\/person\/[1-9]\d*$/);
const termId = z.string().regex(/^uk\.org\.publicwhip\/(?:member|lord)\/[1-9]\d*$/);
const phidSchema = z.string().regex(/^[A-Z0-9]+$/i);
const peopleSchema = z.object({
  people: z.object({
    person: z
      .array(
        z.object({
          id: personId,
          latestname: z.string().min(1),
          office: z.array(z.object({ id: z.string() })).optional(),
        }),
      )
      .min(1),
  }),
});
const membersSchema = z.object({
  members: z.object({
    member: z
      .array(
        z.object({
          id: termId,
          house: memberHouseSchema,
          division: z.string(),
          firstname: z.string(),
          lastname: z.string(),
          fromdate: z.iso.date(),
          todate: z.iso.date(),
          party: z.string(),
          fromwhy: z.string(),
          towhy: z.string(),
        }),
      )
      .min(1),
  }),
});

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '',
  maxNestedTags: 16,
  isArray: (_name, path) =>
    ['people.person', 'people.person.office', 'members.member'].includes(String(path)),
});

function parseXml(xml: string): unknown {
  if (xml.includes('<!DOCTYPE')) {
    throw new Error('Invalid OpenAustralia member XML');
  }
  SyntaxValidator.validate(xml);
  return parser.parse(xml);
}

/** Unprefixed IDs retain their person, member or lord namespace. */
export function shortOpenAustraliaId(id: string): string {
  return id.startsWith(prefix) ? id.slice(prefix.length) : id;
}

/** Reads the member files and verifies every seat term and crosswalk join. */
export function parseOpenAustralia(files: {
  people: string;
  representatives: string;
  senators: string;
  csv: string;
}) {
  const people = new Map<
    string,
    {
      name: string;
      phid: string | null;
      names: { given: string; family: string } | null;
      terms: SeatTerm[];
      offices: { id: string }[];
    }
  >();
  for (const person of peopleSchema.parse(parseXml(files.people)).people.person) {
    const id = shortOpenAustraliaId(person.id);
    if (people.has(id)) throw new Error('Duplicate OpenAustralia person ID');
    people.set(id, {
      name: person.latestname,
      phid: null,
      names: null,
      terms: [],
      offices: person.office ?? [],
    });
  }
  const byTerm = new Map<string, string>();
  for (const [id, person] of people) {
    for (const office of person.offices) {
      if (!termId.safeParse(office.id).success) continue;
      const term = shortOpenAustraliaId(office.id);
      if (byTerm.has(term)) throw new Error('Duplicate OpenAustralia seat-term identity');
      byTerm.set(term, id);
    }
  }
  const csv = Papa.parse<string[]>(files.csv, { comments: '#', skipEmptyLines: 'greedy' });
  const [header, ...rows] = csv.data;
  if (csv.errors.length || header?.[0] !== 'person count' || header[1] !== 'aph id') {
    throw new Error('Invalid OpenAustralia person crosswalk');
  }
  const observed = new Set<string>();
  for (const [count, rawPhid] of rows) {
    if (!count || !/^[1-9]\d*$/.test(count) || rawPhid === undefined) {
      throw new Error('Invalid OpenAustralia person crosswalk row');
    }
    const id = `person/${10000 + Number(count)}`;
    const person = people.get(id);
    if (!person || observed.has(id))
      throw new Error('OpenAustralia crosswalk does not match people.xml');
    observed.add(id);
    const phid = rawPhid.trim();
    if (phid && phid !== '0' && phid !== '14') person.phid = phidSchema.parse(phid);
  }
  if (observed.size !== people.size) throw new Error('OpenAustralia crosswalk is missing people');

  // The CSV assigns Dawkins's Fremantle terms to Brown. Correct only that published assignment.
  const dawkins = people.get('person/10698');
  if (dawkins?.phid?.toUpperCase() === '5A5') dawkins.phid = null;
  for (const [id, person] of people) person.phid ??= historicalPhids.get(id) ?? null;

  for (const xml of [files.representatives, files.senators]) {
    for (const row of membersSchema.parse(parseXml(xml)).members.member) {
      const id = shortOpenAustraliaId(row.id);
      const personId = byTerm.get(id);
      const person = personId && people.get(personId);
      if (!person || person.terms.some((term) => term.id === id)) {
        throw new Error('Invalid OpenAustralia seat-term join');
      }
      const office = presidingOffices.includes(row.party);
      if (!person.names) person.names = { given: row.firstname, family: row.lastname };
      person.terms.push({
        id,
        person_id: personId,
        house: row.house,
        electorate: row.house === 'representatives' ? row.division || null : null,
        state: row.house === 'senate' ? row.division || null : null,
        from: row.fromdate,
        until: row.todate === '9999-12-31' ? null : row.todate,
        party: office ? null : row.party || null,
        office_code: office ? row.party : null,
        start_reason: row.fromwhy || null,
        end_reason: row.towhy || null,
      });
    }
  }
  for (const person of people.values()) {
    person.terms.sort(
      (a, b) => (b.from ?? '').localeCompare(a.from ?? '') || a.id.localeCompare(b.id),
    );
  }
  return people;
}
