/** @fileoverview Synthetic responses for the Handbook and OpenAustralia public endpoints. */

export const handbookUrl = 'https://handbookapi.aph.gov.au/api/';
export const membersUrl = 'https://data.openaustralia.org.au/members/';
export const crosswalkUrl =
  'https://raw.githubusercontent.com/openaustralia/openaustralia-parser/master/data/people.csv';

/** Build isolated routes with fresh bodies, including a relative OData continuation. */
export function createParliamentSources(): Map<string, () => Response> {
  const routes = new Map<string, () => Response>();
  const collection = (entity: string, value: object[], nextLink?: string) =>
    routes.set(`${handbookUrl}${entity}`, () =>
      Response.json({ value, '@odata.nextLink': nextLink }),
    );

  collection(
    'individuals',
    [
      {
        PHID: 'A1',
        GivenName: 'Ada',
        FamilyName: 'McKay',
        DisplayName: 'Ada McKay',
        PreferredName: 'Ádie',
        InCurrentParliament: 'True',
        Party: 'Independent',
        PartyAbbrev: 'IND',
        MPorSenator: ['Senator', 'MP'],
        SenateState: 'Queensland',
        ServiceHistory_Start: '2019-05-18',
        ServiceHistory_End: '9999-12-31',
        RepresentedParliaments: [46, 47],
        ElectorateService: [
          {
            Electorate: 'Bay',
            State: 'New South Wales',
            ServiceStart: '2022-05-21',
            ServiceEnd: '9999-12-31',
          },
        ],
        PartyParliamentaryService: [
          {
            DateStart: '2019-05-18',
            DateEnd: '2022-05-20',
            SecondaryService: [{ ValueID: 4, DateStart: '2019-05-18', DateEnd: '2022-05-20' }],
          },
          {
            DateStart: '2022-05-21',
            DateEnd: '9999-12-31',
            SecondaryService: [
              { ValueID: 4, DateStart: '2022-05-21', DateEnd: '2023-12-31' },
              { ValueID: 19, DateStart: '2024-01-01', DateEnd: '9999-12-31' },
            ],
          },
        ],
        ParliamentaryPositions: ['Speaker'],
        Occupations: ['Teacher'],
        Qualifications: ['BA'],
      },
    ],
    '?page=2',
  );
  collection('individuals?page=2', [
    {
      PHID: 'B2',
      GivenName: 'Ben',
      FamilyName: 'McKay',
      DisplayName: 'Ben McKay',
      InCurrentParliament: 'True',
      Party: 'Liberal Party of Australia',
      PartyAbbrev: 'LIB',
      MPorSenator: ['Senator'],
      SenateState: 'Queensland',
      ServiceHistory_Start: '2022-05-21',
      RepresentedParliaments: [47],
      PartyParliamentaryService: [
        { DateStart: '2022-05-21', SecondaryService: [{ ValueID: 4, DateStart: '2022-05-21' }] },
      ],
    },
  ]);
  collection('ministryrecords', [
    {
      PHID: 'A1',
      MID: 3,
      Role: 'Minister',
      Prep: 'for',
      Entity: 'Education',
      RDateStart: '2022-05-21',
      RDateEnd: '2023-01-01',
    },
  ]);
  collection('shadowministryrecords', [
    {
      PHID: 'A1',
      SMID: 5,
      Role: 'Shadow Minister',
      Entity: 'Health',
      RDateStart: '2019-05-18',
      RDateEnd: '2022-05-20',
    },
  ]);
  collection('parties', [
    { pID: 4, Name: 'Liberal Party of Australia', Abbrev: 'LIB' },
    { pID: 19, Name: 'Independent', Abbrev: 'IND' },
  ]);
  collection('electorates', [
    { Electorate: 'Bay', State: 'New South Wales', Established: '2019', Ceased: '9999-12-31' },
  ]);
  collection('states', [
    { Name: 'New South Wales', Abbrev: 'NSW' },
    { Name: 'Queensland', Abbrev: 'Qld' },
  ]);
  collection('parliaments', [
    { PID: 47, DateElection: '2022-05-21' },
    { PID: 46, DateElection: '2019-05-18' },
  ]);
  routes.set(`${handbookUrl}endpointservice`, () =>
    Response.json({
      '@odata.context': `${handbookUrl}$metadata#EndpointService`,
      value: [{ Name: 'individuals', DateEnd: '2026-11-26T02:06:00Z' }],
    }),
  );

  const prefix = 'uk.org.publicwhip/';
  routes.set(
    `${membersUrl}people.xml`,
    () =>
      new Response(`<people>
    <person id="${prefix}person/10001" latestname="Ada McKay"><office id="${prefix}member/20001"/><office id="${prefix}member/20002"/><office id="${prefix}lord/30002"/></person>
    <person id="${prefix}person/10002" latestname="Ben McKay"><office id="${prefix}lord/30001"/></person>
    <person id="${prefix}person/10003" latestname="Cara O’Neill"><office id="${prefix}member/20003"/></person>
  </people>`),
  );
  routes.set(
    `${membersUrl}representatives.xml`,
    () =>
      new Response(`<members>
    <member id="${prefix}member/20001" house="representatives" division="Bay" firstname="Ada" lastname="McKay" fromdate="2022-05-21" todate="2023-12-31" party="Liberal Party" fromwhy="general_election" towhy="changed_party"/>
    <member id="${prefix}member/20002" house="representatives" division="Bay" firstname="Ada" lastname="McKay" fromdate="2024-01-01" todate="9999-12-31" party="SPK" fromwhy="changed_party" towhy="still_in_office"/>
    <member id="${prefix}member/20003" house="representatives" division="Bay" firstname="Cara" lastname="O’Neill" fromdate="2019-05-18" todate="2022-05-20" party="Liberal Party" fromwhy="general_election" towhy="general_election"/>
  </members>`),
  );
  routes.set(
    `${membersUrl}senators.xml`,
    () =>
      new Response(`<members>
    <member id="${prefix}lord/30001" house="senate" division="Qld" firstname="Ben" lastname="McKay" fromdate="2022-05-21" todate="9999-12-31" party="Liberal Party" fromwhy="general_election" towhy="still_in_office"/>
    <member id="${prefix}lord/30002" house="senate" division="Qld" firstname="Ada" lastname="McKay" fromdate="2019-05-18" todate="2022-05-20" party="Liberal Party" fromwhy="general_election" towhy="retired"/>
  </members>`),
  );
  routes.set(crosswalkUrl, () => new Response('person count,aph id\n1,A1\n2,B2\n3,0\n'));
  return routes;
}

/** Dispatch an exact fake-network route and reject accidental live requests. */
export function parliamentFetch(sources: Map<string, () => Response>) {
  return async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    init?.signal?.throwIfAborted();
    const url = input instanceof Request ? input.url : String(input);
    const reply = sources.get(url);
    if (!reply) throw new Error(`Unexpected fixture URL: ${url}`);
    return reply();
  };
}
