/** @fileoverview Member and reference tool contracts through the real source and format pipeline. */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { createWorkerHandler } from '@cyanheads/mcp-ts-core/worker';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getMemberTool } from '@/mcp-server/tools/definitions/get-member.tool.js';
import { listReferenceTool } from '@/mcp-server/tools/definitions/list-reference.tool.js';
import { searchMembersTool } from '@/mcp-server/tools/definitions/search-members.tool.js';
import { type MemberData, memberDataSchema } from '@/services/members/member-types.js';
import { getMembersService, initMembersService } from '@/services/members/members-service.js';
import {
  createParliamentSources,
  handbookUrl,
  parliamentFetch,
} from '../fixtures/parliament-sources.js';

const archive = 'https://data.openaustralia.org.au/scrapedxml/';
const house = `${archive}representatives_debates/`;
const senate = `${archive}senate_debates/`;

function listing(...dates: string[]) {
  return new Response(
    dates
      .map(
        (date) => `<tr><td><a href="${date}.xml">${date}.xml</a></td><td>${date} 14:00</td></tr>`,
      )
      .join('\n'),
  );
}

type ToolResult = Awaited<ReturnType<typeof runToolContract>>;

function expectData(result: ToolResult, expected: object) {
  expect(result.isError).not.toBe(true);
  expect(result.structuredContent).toMatchObject(expected);
  const [block] = result.content;
  expect(block?.type).toBe('text');
  const json = block?.type === 'text' && /^```json\n([\s\S]+?)\n```/u.exec(block.text)?.[1];
  if (!json) throw new Error('Expected a lossless JSON block');
  expect(JSON.parse(json)).toEqual(result.structuredContent);
}

function expectError(result: ToolResult, code: number, reason?: string, hint?: string) {
  expect(result.isError).toBe(true);
  const [block] = result.content;
  expect(block?.type).toBe('text');
  if (reason && hint) {
    expect(result.structuredContent).toMatchObject({
      error: { code, data: { reason, recovery: { hint } } },
    });
    expect(block?.type === 'text' && block.text).toContain(reason);
    expect(block?.type === 'text' && block.text).toContain(hint);
  } else {
    expect(result.structuredContent).toMatchObject({ error: { code } });
  }
}

describe('member and reference tool contracts', () => {
  let directory: string;
  let routes: ReturnType<typeof createParliamentSources>;
  const initialRoutes = createParliamentSources();

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'auparl-member-tools-'));
    initMembersService(join(directory, 'members.json'));
    const secondPage = `${handbookUrl}individuals?page=2`;
    const reply = initialRoutes.get(secondPage);
    if (!reply) throw new Error('Missing fixture route for individuals page 2');
    const page: unknown = await reply().json();
    if (!page || typeof page !== 'object' || !('value' in page) || !Array.isArray(page.value)) {
      throw new Error('Invalid fixture page for individuals');
    }
    const { value } = page;
    const records = Array.from({ length: 100 }, (_, index) => ({
      PHID: `X${index + 1}`,
      GivenName: 'Extra',
      FamilyName: 'Testcase',
      DisplayName: `Extra Testcase ${index + 1}`,
      InCurrentParliament: 'False',
    }));
    initialRoutes.set(secondPage, () => Response.json({ value: [...value, ...records] }));
    vi.stubGlobal('fetch', parliamentFetch(initialRoutes));
    await getMembersService().snapshot(new AbortController().signal);
  });

  beforeEach(() => {
    initMembersService(join(directory, 'members.json'));
    routes = new Map(initialRoutes);
    vi.stubGlobal('fetch', parliamentFetch(routes));
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    await rm(directory, { recursive: true, force: true });
  });

  it('returns matching text and structured member data over a registered MCP call', async () => {
    const { fetch } = createWorkerHandler({
      name: 'member-contract-test',
      tools: [searchMembersTool, getMemberTool, listReferenceTool],
    });
    const protocol = '2026-07-28';
    const name = 'auparl_search_members';
    const request = new Request('https://member-contract.test/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': protocol,
        'Mcp-Method': 'tools/call',
        'Mcp-Name': name,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name,
          arguments: { name: 'mckay', limit: 1 },
          _meta: {
            'io.modelcontextprotocol/protocolVersion': protocol,
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      }),
    });
    const response = await fetch(
      request,
      {},
      { waitUntil() {}, passThroughOnException() {}, props: {} },
    );
    expect(response.status).toBe(200);
    const body = await response.text();
    const payload = /^data: (.+)$/m.exec(body)?.[1] ?? body;
    const envelope = z
      .object({
        result: z.object({
          content: z.array(z.object({ type: z.literal('text'), text: z.string() })),
          structuredContent: searchMembersTool.output,
        }),
      })
      .parse(JSON.parse(payload));
    expectData(envelope.result, { rows: [{ phid: 'A1' }], total: 2, next_offset: 1 });
  });

  it('filters by compatible historical service, party aliases, name tokens and the current role', async () => {
    expectData(
      await runToolContract(searchMembersTool, {
        name: 'mckay adie',
        house: 'senate',
        state: 'qld',
        parliament: 46,
        party: 'LIB',
      }),
      {
        rows: [{ phid: 'A1', name: 'Ada McKay', sitting_now: true }],
        total: 1,
        next_offset: null,
      },
    );
    expectData(
      await runToolContract(searchMembersTool, {
        party: 'Liberal Party',
        house: 'senate',
        sitting_now: true,
      }),
      {
        rows: [{ phid: 'B2', name: 'Ben McKay' }],
        total: 1,
      },
    );
    for (const filters of [
      { name: 'Ada', house: 'senate', electorate: 'Bay' },
      { name: 'Ada', house: 'senate', sitting_now: true },
      { name: 'Missing Name' },
    ]) {
      expectData(await runToolContract(searchMembersTool, filters), {
        rows: [],
        total: 0,
        next_offset: null,
        notices: [expect.stringContaining('No parliamentarians matched')],
      });
    }
  });

  it('documents complete name words and concrete office_date example without adding schema pattern', () => {
    expect(searchMembersTool.input.shape.name.description).toContain('complete name words');
    const officeDateDesc = searchMembersTool.input.shape.office_date.description ?? '';
    expect(officeDateDesc).toContain('2023-06-19');
    expect(officeDateDesc).toContain('Canberra date (YYYY-MM-DD');
    expect(officeDateDesc).toContain('Requires office.');
    expect(
      searchMembersTool.input.safeParse({ office: 'Minister', office_date: 'not-a-date' }).success,
    ).toBe(true);
  });

  it('keeps latest-party cards and party-only filtering without extra appointment fields', async () => {
    const result = await runToolContract(searchMembersTool, { name: 'Ada', party: 'IND' });
    expectData(result, { rows: [{ phid: 'A1', party: 'Independent' }], total: 1 });
    const [card] = searchMembersTool.output.parse(result.structuredContent).rows;
    expect(card).not.toHaveProperty('ministries');
    expect(card).not.toHaveProperty('shadow_ministries');
  });

  it('resolves the Liberal alias in the persisted cache and reports unknown or ambiguous parties', async () => {
    expectData(await runToolContract(searchMembersTool, { party: ' Liberal ', name: 'Ben' }), {
      rows: [{ phid: 'B2' }],
      total: 1,
    });
    expectData(await runToolContract(searchMembersTool, { party: 'LIB', name: 'Missing' }), {
      rows: [],
      total: 0,
    });
    for (const [party, reason, hint] of [
      [
        'ZZZ-unlisted',
        'unknown_party',
        'Use auparl_list_reference with topic parties to find a supported party.',
      ],
      [
        'Country Liberal Party',
        'ambiguous_party',
        'Use a specific federal party listed in auparl_list_reference topic parties.',
      ],
    ]) {
      expectError(
        await runToolContract(searchMembersTool, { party }),
        JsonRpcErrorCode.ValidationError,
        reason,
        hint,
      );
    }
  });

  it('matches party on the selected service and parliament without replacing the latest card party', async () => {
    const input = { name: 'Ada', parliament: 46, house: 'senate' };
    expectData(await runToolContract(searchMembersTool, { ...input, party: 'LIB' }), {
      rows: [{ phid: 'A1', party: 'Independent' }],
      total: 1,
    });
    expectData(await runToolContract(searchMembersTool, { ...input, party: 'IND' }), {
      rows: [],
      total: 0,
    });
    expectData(
      await runToolContract(searchMembersTool, {
        name: 'Cara',
        parliament: 46,
        house: 'representatives',
        party: 'LIB',
      }),
      {
        rows: [{ person_id: 'person/10003' }],
        total: 1,
      },
    );
  });

  it('matches sitting_now with parliament across historical service rows on both response surfaces', async () => {
    expectData(
      await runToolContract(searchMembersTool, {
        name: 'Ada',
        sitting_now: true,
        parliament: 46,
      }),
      {
        rows: [{ phid: 'A1', name: 'Ada McKay', sitting_now: true, party: 'Independent' }],
        total: 1,
        next_offset: null,
      },
    );
    expectData(
      await runToolContract(searchMembersTool, {
        name: 'Ada',
        sitting_now: true,
        parliament: 46,
        house: 'senate',
        state: 'qld',
        party: 'LIB',
      }),
      {
        rows: [{ phid: 'A1', sitting_now: true, party: 'Independent' }],
        total: 1,
        next_offset: null,
      },
    );
    expectData(
      await runToolContract(searchMembersTool, {
        name: 'Ada',
        sitting_now: true,
        parliament: 46,
        offset: 1,
      }),
      {
        rows: [],
        total: 1,
        next_offset: null,
        notices: [expect.stringContaining('Offset 1')],
      },
    );
    for (const filters of [
      { name: 'Ada', sitting_now: true, parliament: 46, house: 'representatives' },
      { name: 'Ada', sitting_now: true, parliament: 46, electorate: 'Bay' },
      { name: 'Ada', sitting_now: true, parliament: 46, party: 'IND' },
      { name: 'Ada', sitting_now: true, party: 'LIB' },
      { name: 'Ada', sitting_now: false, parliament: 46 },
    ] as const) {
      expectData(await runToolContract(searchMembersTool, filters), {
        rows: [],
        total: 0,
        next_offset: null,
      });
    }
    expectData(
      await runToolContract(searchMembersTool, {
        name: 'Ada',
        sitting_now: true,
        party: 'IND',
      }),
      { rows: [{ phid: 'A1' }], total: 1 },
    );
    expectData(
      await runToolContract(searchMembersTool, {
        sitting_now: false,
        parliament: 46,
        house: 'representatives',
        party: 'LIB',
      }),
      { rows: [{ person_id: 'person/10003' }], total: 1 },
    );
  });

  it('returns matching portfolio records on both surfaces and preserves page totals', async () => {
    const input = { office: 'Minister Education', office_date: '2023-01-01', limit: 101 };
    expectData(await runToolContract(searchMembersTool, input), {
      rows: [
        {
          phid: 'A1',
          ministries: [
            { role: 'Minister', portfolio: 'Education', from: '2022-05-21', until: '2023-01-01' },
          ],
          shadow_ministries: [],
        },
      ],
      total: 1,
      next_offset: null,
      notices: [
        expect.stringContaining('limited to 100'),
        expect.stringContaining('Ada McKay (Minister for Education)'),
      ],
    });
    expectData(await runToolContract(searchMembersTool, { ...input, offset: 1, limit: 1 }), {
      rows: [],
      total: 1,
      next_offset: null,
      notices: [expect.stringContaining('Offset 1')],
    });
    for (const filters of [
      { ...input, office_date: '2023-01-02' },
      { office: 'Shadow Education' },
      { office: 'Educ' },
    ]) {
      expectData(await runToolContract(searchMembersTool, filters), { rows: [], total: 0 });
    }
    expectError(
      await runToolContract(searchMembersTool, { office_date: '2022-05-21' }),
      JsonRpcErrorCode.ValidationError,
      'office_date_without_office',
      'Supply office words along with the office date.',
    );
    expectError(
      await runToolContract(searchMembersTool, { office: 'Minister', office_date: '2023-02-29' }),
      JsonRpcErrorCode.ValidationError,
      'invalid_date',
      'Use a real calendar date in YYYY-MM-DD format.',
    );
    expectError(
      await runToolContract(searchMembersTool, { office: '???' }),
      JsonRpcErrorCode.ValidationError,
      'invalid_office',
      'Supply complete words from an appointment title or portfolio.',
    );
  });

  it('matches published office titles without including connector words in partial matching', async () => {
    const data = memberDataSchema.parse(
      JSON.parse(await readFile(join(directory, 'members.json'), 'utf8')),
    );
    const ada = data.members.find(({ phid }) => phid === 'A1');
    const ben = data.members.find(({ phid }) => phid === 'B2');
    if (!ada?.ministries[0] || !ben) throw new Error('Missing fixture appointments');
    ben.ministries = [
      {
        ...ada.ministries[0],
        role: 'Parliamentary Secretary',
        preposition: 'to the Minister for',
      },
    ];
    const cachePath = join(directory, 'published-office.json');
    await writeFile(cachePath, JSON.stringify(data));
    initMembersService(cachePath);
    for (const [office, phid] of [
      ['Education Minister', 'A1'],
      ['Minister for Education', 'A1'],
      ['Parliamentary Secretary to the Minister for Education', 'B2'],
    ]) {
      expectData(await runToolContract(searchMembersTool, { office, office_date: '2023-01-01' }), {
        rows: [{ phid }],
        total: 1,
        next_offset: null,
      });
    }
    expectData(
      await runToolContract(searchMembersTool, {
        office: 'Minister for Education',
        office_date: '2023-01-02',
      }),
      { rows: [], total: 0 },
    );
  });

  async function useMutatedCache(filename: string, mutate: (data: MemberData) => void) {
    const data = memberDataSchema.parse(
      JSON.parse(await readFile(join(directory, 'members.json'), 'utf8')),
    );
    mutate(data);
    const cachePath = join(directory, filename);
    await writeFile(cachePath, JSON.stringify(data));
    initMembersService(cachePath);
  }

  it('combines joined and titled names with dated seats on both surfaces', async () => {
    expectData(
      await runToolContract(searchMembersTool, {
        name: 'Ms ONeill MP',
        service_date: '2020-01-01',
        party: 'LIB',
      }),
      {
        total: 1,
        rows: [
          {
            person_id: 'person/10003',
            on_date: {
              house: 'representatives',
              electorate: 'Bay',
              state: 'New South Wales',
              from: '2019-05-18',
              until: '2022-05-20',
              party: 'Liberal Party of Australia',
              abbreviation: 'LIB',
            },
          },
        ],
      },
    );
    const blank = await runToolContract(searchMembersTool, { name: 'Ada', service_date: ' ' });
    expectData(blank, { total: 1 });
    expect(searchMembersTool.output.parse(blank.structuredContent).rows[0]).not.toHaveProperty(
      'on_date',
    );
  });

  it('reports uncovered ministry associations only for appointments on the returned page', async () => {
    await useMutatedCache('ministries.json', (data) => {
      const ada = data.members.find(({ phid }) => phid === 'A1');
      const ben = data.members.find(({ phid }) => phid === 'B2');
      if (!ada?.ministries[0] || !ben) throw new Error('Missing fixture members');
      const first = {
        ...ada.ministries[0],
        ministry: 'First',
        ministry_from: '2022-05-01',
        ministry_until: '2022-07-01',
      };
      const second = {
        ...first,
        ministry: 'Second',
        ministry_from: '2022-07-01',
        ministry_until: null,
      };
      ada.ministries = [first, second];
      ben.shadow_ministries = [first];
    });
    const input = { office: 'Minister for Education', office_date: '2022-08-01', limit: 1 };
    expectData(await runToolContract(searchMembersTool, input), {
      rows: [{ phid: 'A1', ministries: [{ ministry: 'Second' }] }],
      total: 2,
      notices: [],
    });
    expectData(await runToolContract(searchMembersTool, { ...input, offset: 1 }), {
      rows: [
        { phid: 'B2', shadow_ministries: [{ ministry: 'First', ministry_until: '2022-07-01' }] },
      ],
      total: 2,
      notices: [expect.stringContaining('Ben McKay')],
    });
    expectData(await runToolContract(searchMembersTool, { ...input, offset: 2 }), {
      rows: [],
      total: 2,
      notices: [expect.stringContaining('Offset 2')],
    });
    expectData(await runToolContract(searchMembersTool, { office: input.office, name: 'Ada' }), {
      rows: [{ ministries: [{ ministry: 'First' }, { ministry: 'Second' }] }],
      notices: [],
    });
  });

  it('matches partial connector office titles, excludes #21 roles, and rejects dangling connector queries through the tool contract', async () => {
    expect(searchMembersTool.input.shape.office.description).toContain('Minister for Health');
    await useMutatedCache('partial-office.json', (data) => {
      const ada = data.members.find(({ phid }) => phid === 'A1');
      const ben = data.members.find(({ phid }) => phid === 'B2');
      const extra1 = data.members.find(({ phid }) => phid === 'X1');
      if (!ada?.ministries[0] || !ben || !extra1) throw new Error('Missing fixture members');
      const base = ada.ministries[0];
      ada.ministries = [
        {
          ...base,
          role: 'Minister',
          preposition: 'for',
          portfolio: 'Health and Aged Care',
          from: '2022-06-01',
          until: '2025-05-13',
        },
        {
          ...base,
          role: 'Minister',
          preposition: 'for',
          portfolio: 'Defence',
          from: '1990-04-04',
          until: '1996-03-11',
        },
      ];
      ada.shadow_ministries = [
        {
          ...base,
          role: 'Shadow Minister',
          preposition: 'for',
          portfolio: 'Charities and Not-for-Profits',
          from: '2021-01-01',
          until: '2022-05-21',
        },
      ];
      ben.ministries = [
        {
          ...base,
          role: 'Assistant Minister',
          preposition: 'for',
          portfolio: 'Health and Aged Care',
          from: '2022-06-01',
          until: '2025-05-13',
        },
        {
          ...base,
          role: 'Parliamentary Secretary',
          preposition: 'to the Minister for',
          portfolio: 'Defence',
          from: '1991-12-27',
          until: '1993-03-24',
        },
      ];
      extra1.shadow_ministries = [
        {
          ...base,
          role: 'Shadow Minister',
          preposition: 'for',
          portfolio: 'Climate Change and Energy',
          from: '2022-06-05',
          until: '2025-05-13',
        },
      ];
    });

    expectData(
      await runToolContract(searchMembersTool, {
        office: 'Minister for Health',
        office_date: '2023-06-19',
      }),
      { rows: [{ phid: 'A1' }, { phid: 'B2' }], total: 2, next_offset: null },
    );
    expectData(
      await runToolContract(searchMembersTool, {
        office: 'Shadow Minister for Energy',
        office_date: '2023-06-19',
      }),
      { rows: [{ phid: 'X1' }], total: 1, next_offset: null },
    );
    expectData(
      await runToolContract(searchMembersTool, { office: 'Shadow Minister for Not-for-Profits' }),
      { rows: [{ phid: 'A1' }], total: 1, next_offset: null },
    );
    for (const office of ['Minister Defence', 'Minister for Defence']) {
      expectData(await runToolContract(searchMembersTool, { office, office_date: '1992-10-01' }), {
        rows: [{ phid: 'A1' }],
        total: 1,
        next_offset: null,
      });
    }
    for (const office of ['for', 'Minister for', 'for Health']) {
      expectData(await runToolContract(searchMembersTool, { office, office_date: '2023-06-19' }), {
        rows: [],
        total: 0,
        next_offset: null,
        notices: [expect.stringContaining('No parliamentarians matched')],
      });
    }
  });

  it('accepts typographic apostrophes, dashes, and repeated spaces for party, state, and electorate through the tool contract', async () => {
    await useMutatedCache('typographic-inputs.json', (data) => {
      data.references.parties.push(
        {
          id: 14,
          name: 'Australian Labor Party (Anti-Communist)',
          abbreviation: 'ALP (A-C)',
          aliases: [],
        },
        {
          id: 15,
          name: 'Australian Labor Party (Non-Communist)',
          abbreviation: 'ALP (N-C)',
          aliases: [],
        },
        { id: 17, name: 'Anti-Socialist Party', abbreviation: 'ANTI-SOC', aliases: [] },
        { id: 80, name: "Australia's Voice", abbreviation: 'AV', aliases: [] },
      );
      data.references.electorates.push(
        { name: "O'Connor", state: 'New South Wales', established: '1980', ceased: null },
        { name: 'Eden-Monaro', state: 'New South Wales', established: '1901', ceased: null },
      );
      const x1 = data.members.find(({ phid }) => phid === 'X1');
      const x2 = data.members.find(({ phid }) => phid === 'X2');
      if (!x1 || !x2) throw new Error('Missing extra members');
      x1.party = "Australia's Voice";
      x1.abbreviation = 'AV';
      x1.electorate = "O'Connor";
      x1.state = 'New South Wales';
      x1.service = [
        {
          house: 'representatives',
          electorate: "O'Connor",
          state: 'New South Wales',
          from: '2022-05-21',
          until: null,
          parliaments: [47],
        },
      ];
      x1.party_service = [
        { party: "Australia's Voice", abbreviation: 'AV', from: '2022-05-21', until: null },
      ];
      x2.party = 'Anti-Socialist Party';
      x2.abbreviation = 'ANTI-SOC';
      x2.electorate = 'Eden-Monaro';
      x2.state = 'New South Wales';
      x2.service = [
        {
          house: 'representatives',
          electorate: 'Eden-Monaro',
          state: 'New South Wales',
          from: '1906-12-12',
          until: '1909-05-26',
          parliaments: [],
        },
      ];
      x2.party_service = [
        {
          party: 'Anti-Socialist Party',
          abbreviation: 'ANTI-SOC',
          from: '1906-12-12',
          until: '1909-05-26',
        },
      ];
    });

    for (const party of ['Australia’s Voice', 'Australia‘s Voice', 'Australiaʼs Voice']) {
      expectData(await runToolContract(searchMembersTool, { party }), {
        rows: [{ phid: 'X1' }],
        total: 1,
      });
    }
    for (const party of ['Anti–Socialist Party', 'Anti—Socialist Party', 'Anti‑Socialist Party']) {
      expectData(await runToolContract(searchMembersTool, { party }), {
        rows: [{ phid: 'X2' }],
        total: 1,
      });
    }
    expectData(
      await runToolContract(searchMembersTool, {
        state: 'New  South  Wales',
        electorate: 'OʼConnor',
      }),
      {
        rows: [{ phid: 'X1' }],
        total: 1,
      },
    );
    expectData(
      await runToolContract(searchMembersTool, {
        state: 'New  South  Wales',
        electorate: 'Eden–Monaro',
      }),
      {
        rows: [{ phid: 'X2' }],
        total: 1,
      },
    );
    expectError(
      await runToolContract(searchMembersTool, { party: 'Country  Liberal  Party' }),
      JsonRpcErrorCode.ValidationError,
      'ambiguous_party',
      'Use a specific federal party listed in auparl_list_reference topic parties.',
    );
  });

  it('validates and filters service_date across both surfaces including office_date > service_date, pagination, blank omission, and invalid_date', async () => {
    const serviceDateDesc = searchMembersTool.input.shape.service_date.description ?? '';
    expect(serviceDateDesc).toContain('2023-05-31');
    expect(serviceDateDesc).toContain('Canberra date (YYYY-MM-DD');
    expect(searchMembersTool.input.safeParse({ service_date: 'not-a-date' }).success).toBe(true);

    /**
     * Ada served in Senate (LIB, P46) on 2020-01-01, later held Minister for Education on 2023-01-01
     * (office_date > service_date), and is currently sitting_now: true as House Independent.
     */
    expectData(
      await runToolContract(searchMembersTool, {
        name: 'Ada',
        service_date: '2020-01-01',
        house: 'senate',
        party: 'LIB',
        sitting_now: true,
        office: 'Minister for Education',
        office_date: '2023-01-01',
      }),
      {
        rows: [
          {
            phid: 'A1',
            party: 'Independent',
            sitting_now: true,
            on_date: {
              house: 'senate',
              electorate: null,
              state: 'Queensland',
              party: 'Liberal Party of Australia',
              abbreviation: 'LIB',
              from: '2019-05-18',
              until: '2022-05-20',
            },
            ministries: [expect.objectContaining({ role: 'Minister', portfolio: 'Education' })],
          },
        ],
        total: 1,
        next_offset: null,
      },
    );

    // Trimmed valid service_date works; blank service_date is treated as unset.
    expectData(
      await runToolContract(searchMembersTool, {
        name: 'Ada',
        service_date: ' 2023-05-31 ',
        house: 'representatives',
        party: 'LIB',
      }),
      { rows: [{ phid: 'A1', party: 'Independent' }], total: 1, next_offset: null },
    );
    expectData(await runToolContract(searchMembersTool, { name: 'McKay', service_date: '   ' }), {
      rows: [{ phid: 'A1' }, { phid: 'B2' }],
      total: 2,
      next_offset: null,
    });

    // Empty result and offset past end produce notices on both surfaces.
    expectData(await runToolContract(searchMembersTool, { service_date: '1950-01-01' }), {
      rows: [],
      total: 0,
      next_offset: null,
      notices: [expect.stringContaining('No parliamentarians matched')],
    });
    expectData(
      await runToolContract(searchMembersTool, { service_date: '2023-05-31', offset: 5 }),
      {
        rows: [],
        total: 2,
        next_offset: null,
        notices: [expect.stringContaining('Offset 5')],
      },
    );

    // Pagination cap with service_date across >100 matching members.
    await useMutatedCache('service-date-cap.json', (data) => {
      for (const member of data.members) {
        if (member.phid?.startsWith('X')) {
          member.service = [
            {
              house: 'representatives',
              electorate: 'Bay',
              state: 'New South Wales',
              from: '2022-05-21',
              until: '2025-05-03',
              parliaments: [47],
            },
          ];
        }
      }
    });
    const capped = await runToolContract(searchMembersTool, {
      service_date: '2023-05-31',
      limit: 120,
    });
    expectData(capped, {
      total: 102,
      next_offset: 100,
      notices: [expect.stringContaining('limited to 100')],
    });
    expect(searchMembersTool.output.parse(capped.structuredContent).rows).toHaveLength(100);

    // Invalid service_date returns typed invalid_date with verbatim recovery hint.
    for (const service_date of ['not-a-date', '2023-02-29']) {
      expectError(
        await runToolContract(searchMembersTool, { service_date }),
        JsonRpcErrorCode.ValidationError,
        'invalid_date',
        'Use a real calendar date in YYYY-MM-DD format.',
      );
    }
    // office_date without office still fails office_date_without_office even when service_date is set.
    expectError(
      await runToolContract(searchMembersTool, {
        service_date: '2023-05-31',
        office_date: '2023-06-19',
      }),
      JsonRpcErrorCode.ValidationError,
      'office_date_without_office',
      'Supply office words along with the office date.',
    );
  });

  it('resolves punctuation variants and reports the reference topic for unknown selectors', async () => {
    for (const input of [
      { state: 'N.S.W.', name: 'Ada' },
      { electorate: 'B-ay', name: 'Ada' },
    ]) {
      expectData(await runToolContract(searchMembersTool, input), {
        rows: [{ phid: 'A1' }],
        total: 1,
      });
    }
    expectData(await runToolContract(searchMembersTool, { house: 'senate', electorate: 'Bay' }), {
      rows: [],
      total: 0,
    });
    for (const [input, reason, topic, noun] of [
      [{ state: 'Tassie' }, 'unknown_state', 'states', 'state'],
      [{ electorate: 'Zzz' }, 'unknown_electorate', 'electorates', 'electorate'],
      [{ parliament: 99 }, 'unknown_parliament', 'parliaments', 'parliament'],
    ] as const) {
      expectError(
        await runToolContract(searchMembersTool, input),
        JsonRpcErrorCode.ValidationError,
        reason,
        `Use auparl_list_reference with topic ${topic} to find a supported ${noun}.`,
      );
    }
  });

  it('keeps exact electorates distinct when their punctuation aliases collide', async () => {
    const data = memberDataSchema.parse(
      JSON.parse(await readFile(join(directory, 'members.json'), 'utf8')),
    );
    const bay = data.references.electorates.find(({ name }) => name === 'Bay');
    if (!bay) throw new Error('Missing Bay reference fixture');
    data.references.electorates.push({ ...bay, state: 'Queensland' }, { ...bay, name: 'B-ay' });
    const cachePath = join(directory, 'shared-electorate.json');
    await writeFile(cachePath, JSON.stringify(data));
    initMembersService(cachePath);
    expectData(await runToolContract(searchMembersTool, { electorate: 'Bay', name: 'Ada' }), {
      total: 1,
      rows: [{ electorate: 'Bay' }],
    });
    expectData(await runToolContract(searchMembersTool, { electorate: 'B-ay' }), {
      total: 0,
      rows: [],
    });
    expectError(
      await runToolContract(searchMembersTool, { electorate: 'B ay' }),
      JsonRpcErrorCode.ValidationError,
      'unknown_electorate',
      'Use auparl_list_reference with topic electorates to find a supported electorate.',
    );
  });

  it('paginates role-only appointments and keeps uncertain boundary dates out of exact-day matches', async () => {
    const snapshot = memberDataSchema.parse(
      JSON.parse(await readFile(join(directory, 'members.json'), 'utf8')),
    );
    const sample = snapshot.members.find(({ phid }) => phid === 'A1');
    if (!sample?.shadow_ministries[0]) throw new Error('Missing test shadow appointment');
    const appointment = {
      ...sample.shadow_ministries[0],
      role: 'Shadow Treasurer',
      portfolio: null,
      from: '2020-02',
      until: '2022',
    };
    for (const member of snapshot.members) member.shadow_ministries = [appointment];
    const cachePath = join(directory, 'office-pagination.json');
    await writeFile(cachePath, JSON.stringify(snapshot));
    initMembersService(cachePath);

    const input = { office: 'Shadow Treasurer', office_date: '2020-02-29' };
    const first = await runToolContract(searchMembersTool, { ...input, limit: 120 });
    expectData(first, {
      total: 103,
      next_offset: 100,
      notices: [expect.stringContaining('limited to 100'), expect.stringContaining('unconfirmed')],
    });
    expect(searchMembersTool.output.parse(first.structuredContent).rows).toHaveLength(100);
    const tail = await runToolContract(searchMembersTool, { ...input, offset: 100 });
    expectData(tail, { total: 103, next_offset: null });
    const { rows } = searchMembersTool.output.parse(tail.structuredContent);
    expect(rows).toHaveLength(3);
    expect(rows[0]?.shadow_ministries).toEqual([appointment]);

    for (const office_date of ['2020-02-28', '2022-01-02']) {
      expectData(await runToolContract(searchMembersTool, { ...input, office_date }), {
        rows: [],
        total: 0,
      });
    }
  });

  it('recommends complete words after a partial match fails', async () => {
    expectData(await runToolContract(searchMembersTool, { name: 'McKa', sitting_now: true }), {
      rows: [],
      total: 0,
      next_offset: null,
      notices: [expect.stringContaining('Use complete name words')],
    });
    expectData(await runToolContract(searchMembersTool, { name: 'McKay', sitting_now: true }), {
      rows: [{ phid: 'A1' }, { phid: 'B2' }],
      total: 2,
    });
  });

  it('sorts, follows offsets and caps a members page at 100', async () => {
    expectData(await runToolContract(searchMembersTool, { name: 'McKay', house: '', limit: 1 }), {
      rows: [{ name: 'Ada McKay' }],
      total: 2,
      next_offset: 1,
    });
    expectData(await runToolContract(searchMembersTool, { name: 'McKay', limit: 1, offset: 1 }), {
      rows: [{ name: 'Ben McKay' }],
      total: 2,
      next_offset: null,
    });
    const capped = await runToolContract(searchMembersTool, { limit: 120 });
    expectData(capped, {
      total: 103,
      next_offset: 100,
      notices: [expect.stringContaining('limited to 100')],
    });
    expect(searchMembersTool.output.parse(capped.structuredContent).rows).toHaveLength(100);
    const tail = await runToolContract(searchMembersTool, { offset: 100 });
    expectData(tail, { total: 103, next_offset: null });
    expect(searchMembersTool.output.parse(tail.structuredContent).rows).toHaveLength(3);
    expectData(await runToolContract(searchMembersTool, { name: 'McKay', offset: 2 }), {
      rows: [],
      total: 2,
      next_offset: null,
      notices: [expect.stringContaining('Offset 2')],
    });
    expectError(
      await runToolContract(searchMembersTool, { offset: -1 }),
      JsonRpcErrorCode.InvalidParams,
    );
  });

  it('returns ordered batches with duplicates, misses, nested histories and deferred IDs', async () => {
    const ids = [
      'B2',
      'uk.org.publicwhip/member/20002',
      'MISSING',
      'b2',
      'person/10003',
      ...Array<string>(20).fill('a1'),
      'lord/30002',
      'person/10001',
    ];
    const batch = await runToolContract(getMemberTool, { ids });
    expectData(batch, {
      deferred_ids: ['lord/30002', 'person/10001'],
      notices: [
        expect.stringContaining('not found'),
        expect.stringContaining('Submit deferred_ids'),
      ],
    });
    const { results } = getMemberTool.output.parse(batch.structuredContent);
    expect(results).toHaveLength(25);
    expect(results).toEqual(
      expect.arrayContaining([
        { id: 'MISSING', found: false },
        {
          id: 'uk.org.publicwhip/member/20002',
          found: true,
          activity: null,
          member: expect.objectContaining({
            phid: 'A1',
            positions: ['Speaker'],
            occupations: ['Teacher'],
            qualifications: ['BA'],
            party_service: expect.arrayContaining([
              expect.objectContaining({ party: 'Independent', from: '2024-01-01' }),
            ]),
            ministries: [expect.objectContaining({ portfolio: 'Education' })],
            shadow_ministries: [expect.objectContaining({ portfolio: 'Health' })],
            seat_terms: [
              expect.objectContaining({ id: 'member/20002', office_code: 'SPK' }),
              expect.objectContaining({ id: 'member/20001' }),
              expect.objectContaining({ id: 'lord/30002' }),
            ],
          }),
        },
        {
          id: 'person/10003',
          found: true,
          activity: null,
          member: expect.objectContaining({ phid: null, handbook_available: false }),
        },
      ]),
    );
    expect(results.map((row) => row.id)).toEqual(ids.slice(0, 25));
    expectData(await runToolContract(getMemberTool, { ids: ids.slice(25) }), {
      results: [
        expect.objectContaining({ id: 'lord/30002', found: true }),
        expect.objectContaining({ id: 'person/10001', found: true }),
      ],
      deferred_ids: [],
    });
    const malformed = await runToolContract(getMemberTool, {
      ids: ['bad id!', ...ids, 'member/0'],
    });
    expectError(
      malformed,
      JsonRpcErrorCode.ValidationError,
      'invalid_id',
      'Inspect topic id_formats in auparl_list_reference and retry.',
    );
    const positions = 'zero-based positions 0, 28 in ids';
    expect(malformed.structuredContent).toMatchObject({
      error: { message: expect.stringContaining(positions) },
    });
    expect(malformed.content[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining(positions),
    });
    expect(JSON.stringify(malformed)).not.toContain('bad id!');
  });

  it.each([
    ['houses', ['representatives', 'senate']],
    ['talk_types', ['speech', 'continuation', 'interjection']],
    [
      'search_syntax',
      [
        'climate policy',
        'climate AND policy',
        '"climate change"',
        'housing NOT rent',
        'budget OR treasury',
        'parliam*',
        'query_scope: "text"',
      ],
    ],
    [
      'id_formats',
      ['00AOU', 'person/10007', 'member/823', 'representatives/2026-11-26.3.3', 'r7554'],
    ],
  ] as const)('documents %s in both result surfaces', async (topic, values) => {
    expectData(await runToolContract(listReferenceTool, { topic }), {
      topic,
      data: { entries: values.map((value) => ({ value, meaning: expect.any(String) })) },
      notices: [],
    });
  });

  it.each([
    [
      'parliaments',
      {
        parliaments: [
          { number: 46, election: '2019-05-18', opening: null, dissolution: null },
          { number: 47 },
        ],
      },
    ],
    [
      'parties',
      {
        parties: [
          expect.objectContaining({
            id: 4,
            abbreviation: 'LIB',
            aliases: ['Liberal Party', 'Liberal'],
          }),
          expect.objectContaining({ id: 19, name: 'Independent' }),
        ],
        presiding_offices: ['SPK', 'PRES', 'DPRES', 'CWM'],
      },
    ],
    [
      'electorates',
      {
        electorates: [{ name: 'Bay', state: 'New South Wales', established: '2019', ceased: null }],
      },
    ],
    [
      'states',
      {
        states: [
          { name: 'New South Wales', abbreviation: 'NSW' },
          { name: 'Queensland', abbreviation: 'Qld' },
        ],
      },
    ],
  ] as const)('returns normalized Handbook %s', async (topic, data) => {
    expectData(await runToolContract(listReferenceTool, { topic }), { topic, data, notices: [] });
  });

  it('recovers unavailable and malformed sitting listings, then reports coverage for both houses', async () => {
    const input = { topic: 'sitting_days', house: 'representatives', year: 2026 } as const;
    routes.set(house, () => new Response(null, { status: 404 }));
    expectError(
      await runToolContract(listReferenceTool, input),
      JsonRpcErrorCode.ServiceUnavailable,
      'upstream_unavailable',
      'Retry the reference lookup when its source is available.',
    );
    routes.set(house, () => new Response('<html>Maintenance</html>'));
    expectError(
      await runToolContract(listReferenceTool, input),
      JsonRpcErrorCode.ServiceUnavailable,
      'upstream_format',
      'Report the changed source format to the server operator.',
    );
    routes.set(house, () => listing('2026-11-26', '2025-12-01', '2026-11-25'));
    routes.set(senate, () => listing('2026-11-27'));
    expectData(await runToolContract(listReferenceTool, input), {
      topic: 'sitting_days',
      attribution: expect.stringMatching(/^Parliament of Australia Hansard, converted from XML/),
      data: { house: 'representatives', year: 2026, dates: ['2026-11-25', '2026-11-26'] },
    });
    expectData(await runToolContract(listReferenceTool, { ...input, year: 2000 }), {
      data: { dates: [] },
    });
    expectData(await runToolContract(listReferenceTool, { topic: 'coverage' }), {
      topic: 'coverage',
      attribution: expect.stringMatching(
        /^Parliament of Australia Hansard, converted from XML.*Parliamentary Handbook, Parliament of Australia/,
      ),
      data: {
        start: '2006-02-07',
        latest_source: { representatives: '2026-11-26', senate: '2026-11-27' },
        latest_loaded: null,
        mirror_state: 'disabled',
        mirror_ready: false,
        failed_days: null,
        unknown_venue_days: null,
        last_sync: null,
        handbook_fetched_at: expect.any(String),
        handbook_cache_age_seconds: expect.any(Number),
        handbook_refresh: [{ entity: 'individuals', refreshed_at: '2026-11-26T02:06:00Z' }],
      },
    });
  });

  it.each([
    [{ topic: 'sitting_days', year: 2026 }, 'Supply house for topic sitting_days.'],
    [{ topic: 'sitting_days', house: 'senate' }, 'Supply year for topic sitting_days.'],
    [{ topic: 'sitting_days' }, 'Supply house and year for topic sitting_days.'],
    [{ topic: 'parties', house: 'senate' }, 'Remove house for topic parties.'],
    [{ topic: 'houses', year: 2026 }, 'Remove year for topic houses.'],
    [{ topic: 'states', house: 'senate', year: 2026 }, 'Remove house and year for topic states.'],
  ] as const)('rejects incompatible topic and filters %j', async (input, hint) => {
    const result = await runToolContract(listReferenceTool, input);
    expectError(result, JsonRpcErrorCode.ValidationError, 'invalid_reference_filter', hint);
  });

  it('returns typed upstream failures from cold member search and get', async () => {
    initMembersService(join(directory, 'unavailable.json'));
    routes.set(`${handbookUrl}individuals`, () => new Response(null, { status: 404 }));
    expectError(
      await runToolContract(searchMembersTool, {}),
      JsonRpcErrorCode.ServiceUnavailable,
      'upstream_unavailable',
      'Retry later or inspect coverage with auparl_list_reference.',
    );
    routes.set(
      `${handbookUrl}individuals`,
      () => new Response('{broken', { headers: { 'content-type': 'application/json' } }),
    );
    expectError(
      await runToolContract(searchMembersTool, {}),
      JsonRpcErrorCode.ServiceUnavailable,
      'upstream_format',
      'Report the changed source format to the server operator.',
    );
    expectError(
      await runToolContract(getMemberTool, { ids: ['A1'] }),
      JsonRpcErrorCode.ServiceUnavailable,
      'upstream_format',
      'Report the changed source format to the server operator.',
    );
    vi.useFakeTimers();
    try {
      let htmlStarted = Promise.withResolvers<void>();
      routes.set(`${handbookUrl}individuals`, () => {
        htmlStarted.resolve();
        return new Response('<!DOCTYPE html><html><body>Starting up</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      });
      const htmlSearchPending = runToolContract(searchMembersTool, {});
      await htmlStarted.promise;
      await vi.advanceTimersByTimeAsync(15_000);
      const htmlSearch = await htmlSearchPending;
      expectError(
        htmlSearch,
        JsonRpcErrorCode.ServiceUnavailable,
        'upstream_unavailable',
        'Retry later or inspect coverage with auparl_list_reference.',
      );
      expect(htmlSearch.structuredContent).toMatchObject({
        error: { data: { reason: 'upstream_unavailable', retryable: true } },
      });

      htmlStarted = Promise.withResolvers<void>();
      const htmlGetPending = runToolContract(getMemberTool, { ids: ['A1'] });
      await htmlStarted.promise;
      await vi.advanceTimersByTimeAsync(15_000);
      const htmlGet = await htmlGetPending;
      expectError(
        htmlGet,
        JsonRpcErrorCode.ServiceUnavailable,
        'upstream_unavailable',
        'Retry later or inspect coverage with auparl_list_reference.',
      );
      expect(htmlGet.structuredContent).toMatchObject({
        error: { data: { reason: 'upstream_unavailable', retryable: true } },
      });
    } finally {
      vi.useRealTimers();
    }
    routes.set(`${handbookUrl}individuals`, () => new Response(null, { status: 404 }));
    expectError(
      await runToolContract(getMemberTool, { ids: ['A1'] }),
      JsonRpcErrorCode.ServiceUnavailable,
      'upstream_unavailable',
      'Retry later or inspect coverage with auparl_list_reference.',
    );
  });

  it('rejects an over-budget refresh and preserves a verified snapshot', async () => {
    const url = `${handbookUrl}individuals`;
    for (let page = 2; page <= 129; page++) {
      routes.set(`${url}?page=${page}`, () =>
        Response.json({ value: [], '@odata.nextLink': `?page=${page + 1}` }),
      );
    }
    routes.set(`${url}?page=130`, () => Response.json({ value: [] }));
    initMembersService(join(directory, 'bounded-cold.json'));
    expectError(
      await runToolContract(searchMembersTool, { name: 'McKay' }),
      JsonRpcErrorCode.ServiceUnavailable,
      'upstream_format',
      'Report the changed source format to the server operator.',
    );

    const cache = z
      .looseObject({ refresh_day: z.iso.date() })
      .parse(JSON.parse(await readFile(join(directory, 'members.json'), 'utf8')));
    const stalePath = join(directory, 'bounded-stale.json');
    await writeFile(
      stalePath,
      JSON.stringify({ ...cache, refresh_day: '2000-01-01', fetched_at: '2000-01-01T15:00:00Z' }),
    );
    initMembersService(stalePath);
    expectData(await runToolContract(searchMembersTool, { name: 'McKay' }), {
      rows: [{ phid: 'A1' }, { phid: 'B2' }],
      total: 2,
      notices: [
        'Member sources could not be refreshed. This result uses the copy fetched on 2000-01-02.',
      ],
    });
  });

  it('applies one deadline across successive Handbook reads', async () => {
    const first = `${handbookUrl}individuals`;
    for (let page = 3; page <= 5; page++) {
      routes.set(`${first}?page=${page}`, () =>
        Response.json({ value: [], '@odata.nextLink': page < 5 ? `?page=${page + 1}` : undefined }),
      );
    }
    const second = routes.get(`${first}?page=2`);
    if (!second) throw new Error('Missing fixture route for individuals page 2');
    const pageTwo = z.object({ value: z.array(z.unknown()) }).parse(await second().json());
    routes.set(`${first}?page=2`, () =>
      Response.json({ ...pageTwo, '@odata.nextLink': '?page=3' }),
    );
    const started = Promise.withResolvers<void>();
    const aborted = vi.fn();
    const fakeFetch = parliamentFetch(routes);
    vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
      if (url.pathname !== new URL(first).pathname) return fakeFetch(url, init);
      started.resolve();
      await new Promise<void>((resolve, reject) => {
        const signal = init.signal;
        const onAbort = () => {
          clearTimeout(timer);
          aborted();
          reject(signal?.reason);
        };
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        }, 25_000);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
      return fakeFetch(url, init);
    });
    vi.useFakeTimers();
    try {
      initMembersService(join(directory, 'deadline-cold.json'));
      const pending = runToolContract(searchMembersTool, { name: 'McKay' });
      await started.promise;
      await vi.advanceTimersByTimeAsync(150_000);
      expectError(
        await pending,
        JsonRpcErrorCode.ServiceUnavailable,
        'upstream_unavailable',
        'Retry later or inspect coverage with auparl_list_reference.',
      );
      expect(aborted).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
});
