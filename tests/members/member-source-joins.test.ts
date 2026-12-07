/** @fileoverview Raw Parliamentary Handbook and OpenAustralia identity joins. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it } from 'vitest';
import { getMemberTool } from '@/mcp-server/tools/definitions/get-member.tool.js';
import { searchMembersTool } from '@/mcp-server/tools/definitions/search-members.tool.js';
import { handbookEntities, normalizeHandbook } from '@/services/members/handbook.js';
import { MemberSnapshot } from '@/services/members/member-snapshot.js';
import { memberNormalizationRevision } from '@/services/members/member-types.js';
import { initMembersService } from '@/services/members/members-service.js';
import { parseOpenAustralia } from '@/services/members/open-australia.js';

const prefix = 'uk.org.publicwhip/';
const people = [
  [10301, 'John Hewson', 'member/251'],
  [10303, 'Heather Hill', 'lord/100104'],
  [10074, 'Robert Brown', 'member/63'],
  [10698, 'John Dawkins', 'member/136'],
  [11064, 'Chris Gatenby', 'lord/100973'],
  [11065, 'Vanessa Bleyer', 'lord/100974'],
  [10650, 'Amanda Vanstone', 'lord/100228'],
] as const;
const published =
  'person count,aph id\n301,\n303,\n74,\n698,5A5\n1064,324140\n1065,25813\n650,70000\n';

function term(id: string, house: string, division: string, from: string, until: string) {
  return `<member id="${prefix}${id}" house="${house}" division="${division}" firstname="" lastname="" fromdate="${from}" todate="${until}" party="" fromwhy="" towhy=""/>`;
}

function openAustralia(csv = published) {
  return parseOpenAustralia({
    people: `<people>${people.map(([id, name, office]) => `<person id="${prefix}person/${id}" latestname="${name}"><office id="${prefix}${office}"/></person>`).join('')}</people>`,
    representatives: `<members>${term('member/251', 'representatives', 'Wentworth', '1987-07-11', '1995-02-28')}${term('member/63', 'representatives', 'Hunter', '1980-10-18', '1984-12-01')}${term('member/136', 'representatives', 'Fremantle', '1977-12-10', '1994-02-04')}</members>`,
    senators: `<members>${term('lord/100104', 'senate', 'Qld', '1998-11-18', '1999-09-23')}${term('lord/100973', 'senate', 'Tas', '2026-08-10', '9999-12-31')}${term('lord/100974', 'senate', 'Tas', '2026-08-20', '9999-12-31')}${term('lord/100228', 'senate', 'SA', '1984-12-01', '2007-04-26')}</members>`,
    csv,
  });
}

function memberData(raw: object[], source = openAustralia()) {
  return {
    ...normalizeHandbook(
      {
        individuals: raw.map((row) => handbookEntities.individuals.parse(row)),
        ministryrecords: [],
        shadowministryrecords: [],
        parties: [],
        electorates: [],
        states: [
          { Name: 'Tasmania', Abbrev: 'Tas' },
          { Name: 'Queensland', Abbrev: 'Qld' },
        ],
        parliaments: [],
      },
      source,
    ),
    version: 1 as const,
    normalization_revision: memberNormalizationRevision,
    fetched_at: '2026-12-02T11:00:00Z',
    refresh_day: '2099-01-01',
    upstream_refresh: [],
  };
}

const senator = (PHID: string, DisplayName: string, DateStart: string) => ({
  PHID,
  DisplayName,
  SenateState: '',
  State: 'Tasmania',
  RepresentedStates: ['Tas'],
  MPorSenator: ['Senator'],
  InCurrentParliament: 'True',
  PartyParliamentaryService: [{ DateStart }],
});

describe('member source joins', () => {
  it('joins a verified invalid or missing source PHID without guessing from names', () => {
    const records = [
      { PHID: '7E4', DisplayName: 'Amanda Vanstone', InCurrentParliament: 'False' },
      { PHID: 'LOOKALIKE', DisplayName: 'Amanda Vanstone', InCurrentParliament: 'False' },
    ];
    const identity = { phid: '7E4', person_id: 'person/10650' };
    for (const bad of ['70000', '']) {
      const snapshot = new MemberSnapshot(
        memberData(records, openAustralia(published.replace('650,70000', `650,${bad}`))),
      );
      for (const id of ['7E4', 'person/10650', 'lord/100228']) {
        expect(snapshot.history(id)).toMatchObject(identity);
      }
      expect(snapshot.identityForTerm('lord/100228')).toMatchObject(identity);
      expect(snapshot.search({ name: 'Amanda Vanstone' })).toHaveLength(2);
      expect(snapshot.history('LOOKALIKE')?.person_id).toBeNull();
    }
    const trusted = new MemberSnapshot(
      memberData([
        ...records,
        { PHID: '70000', DisplayName: 'Current Source Record', InCurrentParliament: 'False' },
      ]),
    );
    expect(trusted.history('person/10650')?.phid).toBe('70000');
    expect(new MemberSnapshot(memberData([])).history('person/10650')?.phid).toBe('70000');
  });
  it('preserves an exact upstream link, its term, and an unlinked source identity', () => {
    const source = openAustralia();
    expect(source.get('person/11064')).toMatchObject({
      phid: '324140',
      terms: [{ id: 'lord/100973', person_id: 'person/11064' }],
    });
    expect(source.get('person/10303')).toMatchObject({
      phid: null,
      terms: [{ id: 'lord/100104' }],
    });
  });

  it('adds the reviewed historical links and repairs the specific swapped assignment', () => {
    const source = openAustralia();
    expect(source.get('person/10301')).toMatchObject({
      phid: '9H4',
      terms: [{ id: 'member/251' }],
    });
    expect(source.get('person/10074')).toMatchObject({
      phid: '5A5',
      terms: [{ id: 'member/63' }],
    });
    expect(source.get('person/10698')).toMatchObject({
      phid: '9E4',
      terms: [{ id: 'member/136' }],
    });
  });

  it('gives the two new senators canonical states from their overlapping terms', () => {
    const snapshot = new MemberSnapshot(
      memberData([
        senator('25813', 'Vanessa Bleyer', '2026-08-20'),
        { ...senator('324140', 'Chris Gatenby', '2026-08-13'), State: '' },
      ]),
    );
    expect(
      snapshot.search({ state: 'Tasmania', house: 'senate', sitting_now: true }),
    ).toMatchObject([
      { phid: '25813', state: 'Tasmania' },
      { phid: '324140', state: 'Tasmania' },
    ]);
    expect(snapshot.history('324140')?.service).toMatchObject([
      { state: 'Tasmania', from: '2026-08-13' },
    ]);
  });

  it('uses current corroboration only when dated seat states do not disagree', () => {
    const source = openAustralia();
    const bleyer = source.get('person/11065');
    const term = bleyer?.terms[0];
    if (!term) throw new Error('Missing fixture Senate term');
    bleyer.terms.push({ ...term, id: 'lord/123456', state: 'Queensland' });
    const snapshot = new MemberSnapshot(
      memberData(
        [
          senator('25813', 'Vanessa Bleyer', '2026-08-20'),
          { ...senator('324140', 'Chris Gatenby', '2026-08-13'), SenateState: 'Qld' },
          senator('NOOA', 'No Source Term', '2026-08-13'),
          { ...senator('BADSTATE', 'Unchecked State', '2026-08-13'), RepresentedStates: ['Qld'] },
          {
            ...senator('9H4', 'Former Senator', '1988-01-01'),
            InCurrentParliament: 'False',
            PartyParliamentaryService: [{ DateStart: '1988-01-01', DateEnd: '1989-01-01' }],
          },
          {
            ...senator('HOUSE', 'Current Representative', '1988-01-01'),
            MPorSenator: ['MP', 'Senator'],
            ElectorateService: [
              { Electorate: 'Franklin', State: 'Tasmania', ServiceStart: '2026-01-01' },
            ],
          },
        ],
        source,
      ),
    );
    expect(snapshot.history('25813')?.service).toMatchObject([{ state: null }]);
    expect(snapshot.history('324140')?.service).toMatchObject([{ state: 'Queensland' }]);
    expect(snapshot.history('NOOA')?.service).toMatchObject([{ state: 'Tasmania' }]);
    expect(snapshot.history('BADSTATE')?.service).toMatchObject([{ state: null }]);
    expect(snapshot.history('9H4')?.service).toMatchObject([{ state: null }]);
    expect(snapshot.history('HOUSE')?.service).toMatchObject([
      { house: 'representatives', state: 'Tasmania' },
      { house: 'senate', state: null },
    ]);
  });

  it('gives corrected upstream links precedence and rejects conflicting assignments', () => {
    const updated = published.replace('301,\n', '301,UPSTREAM\n').replace('698,5A5', '698,9E4');
    const source = openAustralia(updated);
    expect(source.get('person/10301')?.phid).toBe('UPSTREAM');
    expect(source.get('person/10698')?.phid).toBe('9E4');
    const conflict = openAustralia(published.replace('303,\n', '303,9h4\n'));
    expect(() => memberData([], conflict)).toThrow('Duplicate PHID in OpenAustralia crosswalk');
  });

  it('matches sitting_now with parliament across all service rows while keeping single-row and undated open-row invariants', () => {
    const data = {
      ...normalizeHandbook(
        {
          individuals: [
            {
              PHID: 'R36',
              GivenName: 'Anthony',
              FamilyName: 'Albanese',
              DisplayName: 'Anthony Albanese',
              InCurrentParliament: 'True',
              Party: 'Australian Labor Party',
              PartyAbbrev: 'ALP',
              MPorSenator: ['MP'],
              ServiceHistory_Start: '1996-03-02',
              ServiceHistory_End: '9999-12-31',
              RepresentedParliaments: [47, 48],
              ElectorateService: [
                {
                  Electorate: 'Grayndler',
                  State: 'New South Wales',
                  ServiceStart: '2022-05-21',
                  ServiceEnd: '2025-05-03',
                },
                {
                  Electorate: 'Grayndler',
                  State: 'New South Wales',
                  ServiceStart: '2025-05-03',
                  ServiceEnd: '9999-12-31',
                },
              ],
              PartyParliamentaryService: [
                {
                  DateStart: '2022-05-21',
                  DateEnd: '2025-05-03',
                  SecondaryService: [
                    { ValueID: 1, DateStart: '2022-05-21', DateEnd: '2025-05-03' },
                  ],
                },
                {
                  DateStart: '2025-05-03',
                  DateEnd: '9999-12-31',
                  SecondaryService: [
                    { ValueID: 1, DateStart: '2025-05-03', DateEnd: '9999-12-31' },
                  ],
                },
              ],
            },
            {
              PHID: '290544',
              GivenName: 'Michelle',
              FamilyName: 'Ananda-Rajah',
              DisplayName: 'Michelle Ananda-Rajah',
              InCurrentParliament: 'True',
              Party: 'Australian Labor Party',
              PartyAbbrev: 'ALP',
              MPorSenator: ['MP', 'Senator'],
              SenateState: 'Victoria',
              ServiceHistory_Start: '2022-05-21',
              ServiceHistory_End: '9999-12-31',
              RepresentedParliaments: [47, 48],
              ElectorateService: [
                {
                  Electorate: 'Higgins',
                  State: 'Victoria',
                  ServiceStart: '2022-05-21',
                  ServiceEnd: '2025-05-03',
                },
              ],
              PartyParliamentaryService: [
                {
                  DateStart: '2022-05-21',
                  DateEnd: '2025-05-03',
                  SecondaryService: [
                    { ValueID: 1, DateStart: '2022-05-21', DateEnd: '2025-05-03' },
                  ],
                },
                {
                  DateStart: '2025-07-01',
                  DateEnd: '9999-12-31',
                  SecondaryService: [
                    { ValueID: 1, DateStart: '2025-07-01', DateEnd: '9999-12-31' },
                  ],
                },
              ],
            },
            {
              PHID: '286042',
              GivenName: 'Allegra',
              FamilyName: 'Spender',
              DisplayName: 'Allegra Spender',
              InCurrentParliament: 'True',
              Party: 'Liberal Party of Australia',
              PartyAbbrev: 'LIB',
              MPorSenator: ['MP'],
              ServiceHistory_Start: '2022-05-21',
              ServiceHistory_End: '9999-12-31',
              RepresentedParliaments: [47, 48],
              ElectorateService: [
                {
                  Electorate: 'Wentworth',
                  State: 'New South Wales',
                  ServiceStart: '2022-05-21',
                  ServiceEnd: '2025-05-03',
                },
                {
                  Electorate: 'Wentworth',
                  State: 'New South Wales',
                  ServiceStart: '2025-05-03',
                  ServiceEnd: '9999-12-31',
                },
              ],
              PartyParliamentaryService: [
                {
                  DateStart: '2022-05-21',
                  DateEnd: '2025-05-03',
                  SecondaryService: [
                    { ValueID: 19, DateStart: '2022-05-21', DateEnd: '2025-05-03' },
                  ],
                },
                {
                  DateStart: '2025-05-03',
                  DateEnd: '9999-12-31',
                  SecondaryService: [
                    { ValueID: 4, DateStart: '2025-05-03', DateEnd: '9999-12-31' },
                  ],
                },
              ],
            },
            {
              PHID: 'FORMER47',
              GivenName: 'Former',
              FamilyName: 'Member',
              DisplayName: 'Former Member',
              InCurrentParliament: 'False',
              Party: 'Liberal Party of Australia',
              PartyAbbrev: 'LIB',
              MPorSenator: ['MP'],
              ServiceHistory_Start: '2022-05-21',
              ServiceHistory_End: '2025-05-03',
              RepresentedParliaments: [47],
              ElectorateService: [
                {
                  Electorate: 'Higgins',
                  State: 'Victoria',
                  ServiceStart: '2022-05-21',
                  ServiceEnd: '2025-05-03',
                },
              ],
              PartyParliamentaryService: [
                {
                  DateStart: '2022-05-21',
                  DateEnd: '2025-05-03',
                  SecondaryService: [
                    { ValueID: 4, DateStart: '2022-05-21', DateEnd: '2025-05-03' },
                  ],
                },
              ],
            },
          ].map((row) => handbookEntities.individuals.parse(row)),
          ministryrecords: [],
          shadowministryrecords: [],
          parties: [
            { pID: 1, Name: 'Australian Labor Party', Abbrev: 'ALP' },
            { pID: 4, Name: 'Liberal Party of Australia', Abbrev: 'LIB' },
            { pID: 19, Name: 'Independent', Abbrev: 'IND' },
          ],
          electorates: [
            {
              Electorate: 'Grayndler',
              State: 'New South Wales',
              Established: '1949',
              Ceased: null,
            },
            { Electorate: 'Higgins', State: 'Victoria', Established: '1949', Ceased: '2025' },
            {
              Electorate: 'Wentworth',
              State: 'New South Wales',
              Established: '1901',
              Ceased: null,
            },
          ],
          states: [
            { Name: 'New South Wales', Abbrev: 'NSW' },
            { Name: 'Victoria', Abbrev: 'Vic' },
          ],
          parliaments: [
            { PID: 47, DateElection: '2022-05-21' },
            { PID: 48, DateElection: '2025-05-03' },
          ],
        },
        new Map(),
      ),
      version: 1 as const,
      normalization_revision: memberNormalizationRevision,
      fetched_at: '2026-12-07T04:00:00Z',
      refresh_day: '2099-01-01',
      upstream_refresh: [],
    };
    const snapshot = new MemberSnapshot(data);

    // Re-elected sitting members whose open row begins in P48 are included for P47.
    expect(snapshot.search({ sitting_now: true, parliament: 47 }).map((row) => row.phid)).toEqual([
      'R36',
      '290544',
      '286042',
    ]);
    expect(
      snapshot
        .search({ name: 'Albanese', sitting_now: true, parliament: 47 })
        .map((row) => row.phid),
    ).toEqual(['R36']);

    // House change between P47 and P48: house + electorate + parliament match the same P47 row.
    expect(
      snapshot
        .search({
          sitting_now: true,
          parliament: 47,
          house: 'representatives',
          electorate: 'Higgins',
        })
        .map((row) => row.phid),
    ).toEqual(['290544']);
    expect(snapshot.search({ sitting_now: true, parliament: 47, house: 'senate' })).toEqual([]);
    expect(
      snapshot
        .search({ sitting_now: true, parliament: 48, house: 'senate' })
        .map((row) => row.phid),
    ).toEqual(['290544']);

    // Party change between P47 and P48: dated party respects parliamentBounds on the P47 row.
    expect(
      snapshot.search({ sitting_now: true, parliament: 47, party: 'IND' }).map((row) => row.phid),
    ).toEqual(['286042']);
    expect(snapshot.search({ sitting_now: true, parliament: 47, party: 'LIB' })).toEqual([]);
    expect(
      snapshot.search({ sitting_now: true, parliament: 48, party: 'LIB' }).map((row) => row.phid),
    ).toEqual(['286042']);

    // Regression: sitting_now without parliament still narrows to the open row and Canberra today.
    expect(
      snapshot.search({ sitting_now: true, house: 'representatives', electorate: 'Higgins' }),
    ).toEqual([]);
    expect(snapshot.search({ sitting_now: true, party: 'LIB' }).map((row) => row.phid)).toEqual([
      '286042',
    ]);
    expect(snapshot.search({ sitting_now: true, party: 'IND' })).toEqual([]);

    // Regression: sitting_now: false with parliament remains unchanged.
    expect(
      snapshot
        .search({ sitting_now: false, parliament: 47, house: 'representatives', party: 'LIB' })
        .map((row) => row.phid),
    ).toEqual(['FORMER47']);
  });

  it('returns joined search rows and lookup aliases on both response surfaces', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'auparl-member-joins-'));
    try {
      const cache = join(directory, 'members.json');
      await writeFile(
        cache,
        JSON.stringify(
          memberData([
            { PHID: '9H4', DisplayName: 'John Hewson', InCurrentParliament: 'False' },
            { PHID: '7E4', DisplayName: 'Amanda Vanstone', InCurrentParliament: 'False' },
            senator('25813', 'Vanessa Bleyer', '2026-08-20'),
            senator('324140', 'Chris Gatenby', '2026-08-13'),
          ]),
        ),
      );
      initMembersService(cache);
      const calls = [
        await runToolContract(searchMembersTool, { name: 'John Hewson', limit: 1 }),
        await runToolContract(searchMembersTool, { name: 'John Hewson', offset: 1 }),
        await runToolContract(searchMembersTool, {
          state: 'Tas',
          house: 'senate',
          sitting_now: true,
        }),
        await runToolContract(getMemberTool, { ids: ['9H4', 'person/10301', 'member/251'] }),
        await runToolContract(searchMembersTool, { name: 'Amanda Vanstone', offset: 1 }),
        await runToolContract(getMemberTool, { ids: ['7E4', 'person/10650', 'lord/100228'] }),
      ] as const;
      expect(calls[0].structuredContent).toMatchObject({
        total: 1,
        rows: [{ phid: '9H4', person_id: 'person/10301' }],
        next_offset: null,
      });
      expect(calls[1].structuredContent).toMatchObject({ total: 1, rows: [], next_offset: null });
      expect(calls[2].structuredContent).toMatchObject({
        total: 2,
        rows: [
          { phid: '25813', state: 'Tasmania' },
          { phid: '324140', state: 'Tasmania' },
        ],
      });
      expect(calls[3].structuredContent).toMatchObject({
        results: ['9H4', 'person/10301', 'member/251'].map((id) => ({
          id,
          found: true,
          member: { phid: '9H4', person_id: 'person/10301' },
        })),
      });
      expect(calls[4].structuredContent).toMatchObject({ total: 1, rows: [], next_offset: null });
      expect(calls[5].structuredContent).toMatchObject({
        results: ['7E4', 'person/10650', 'lord/100228'].map((id) => ({
          id,
          found: true,
          member: { phid: '7E4', person_id: 'person/10650', seat_terms: [{ id: 'lord/100228' }] },
        })),
      });
      for (const { content, structuredContent } of calls) {
        const block = content[0];
        const json = block?.type === 'text' && /^```json\n([\s\S]+?)\n```/u.exec(block.text)?.[1];
        if (!json) throw new Error('Expected a lossless JSON response');
        expect(JSON.parse(json)).toEqual(structuredContent);
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
