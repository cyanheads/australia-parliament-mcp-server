/** Ordered Hansard parsing across historic House and Senate transcript structures. */

import { describe, expect, it } from 'vitest';
import { parseSitting } from '@/services/hansard/parse-sitting.js';
import { billUrl, originalXml, sittingXml } from './fixtures.js';

const date = '2010-02-03';
const house = { house: 'representatives', date } as const;
const senate = { house: 'senate', date } as const;

describe('parseSitting', () => {
  it('clears heading and bill scope at an empty major heading', () => {
    const xml = sittingXml(date, 'senate').replace(
      'Question put</minor-heading>',
      `Question put</minor-heading><bills><bill id="r77777" url="${billUrl}">Supply Bill</bill></bills><major-heading id="uk.org.publicwhip/lords/${date}.1.20"> </major-heading>`,
    );
    const day = parseSitting(senate, xml);
    expect(day.headings.map(({ title }) => title)).toEqual([
      'Motions',
      'Question put',
      'Statements; Companion Business',
    ]);
    expect(day.speeches[1]).toMatchObject({ major_heading: null, minor_heading: null, bills: [] });
    expect(day.divisions[0]).toMatchObject({ major_heading: null, minor_heading: null });
    expect(day.bills.map(({ title }) => title)).toEqual(['First Bill', 'Supply Bill']);
  });

  it.each(['maincomm.xscript', 'fedchamb.xscript'])(
    'matches cognate debate trailers in %s',
    (venue) => {
      const day = parseSitting(house, sittingXml(date), originalXml(date, venue));
      expect(day.venue_known).toBe(true);
      expect(day.headings.map(({ title, venue }) => [title, venue])).toEqual([
        ['Motions', 'chamber'],
        ['Question put', 'chamber'],
        ['Statements; Companion Business', 'federation_chamber'],
      ]);
      expect(day.headings[1]?.major_heading_id).toBe('representatives/2010-02-03.1.0');
      expect(
        day.speeches.map(({ venue, time, speaker_kind }) => [venue, time, speaker_kind]),
      ).toEqual([
        ['chamber', '13:05', 'member'],
        ['chamber', null, 'collective'],
        ['federation_chamber', null, 'none'],
      ]);
      expect(day.bills).toEqual([{ id: 'r1234', title: 'First Bill', url: billUrl }]);
      expect(day.speeches.map(({ bills }) => bills.map(({ id }) => id))).toEqual([
        ['r1234'],
        [],
        [],
      ]);
      expect(day.divisions[0]).toMatchObject({
        venue: 'chamber',
        bills: [{ id: 'R1234', title: 'Division Bill', url: billUrl }],
        preceding_question: 'That the bill be now read.',
        preceding_speech_id: 'representatives/2010-02-03.1.3',
      });
    },
  );

  it('leaves ambiguous venues unresolved and recognizes a chamber-only transcript', () => {
    const xml = sittingXml(date);
    const mismatched = originalXml(date).replace('Companion Business', 'Different Business');
    const impossibleSplit = originalXml(date)
      .replace(
        '<title>statements</title><cognate><cognateinfo><title>Companion Business</title></cognateinfo></cognate>',
        '<title>Motions</title>',
      )
      .replace(
        '<adjournment/>',
        '<debate><debateinfo><title>Statements</title><cognate><cognateinfo><title>Companion Business</title></cognateinfo></cognate></debateinfo><speech/></debate>',
      );
    for (const original of [undefined, mismatched, impossibleSplit]) {
      const result = parseSitting(house, xml, original);
      expect(result.venue_known).toBe(false);
      expect(result.headings.map(({ venue }) => venue)).toEqual([null, null, null]);
      expect(result.divisions[0]?.venue).toBe('chamber');
    }
    const chamberOnly = originalXml(date).replace(
      /<maincomm\.xscript>[\s\S]*<\/maincomm\.xscript>/,
      '',
    );
    const result = parseSitting(house, xml, chamberOnly);
    expect(result.venue_known).toBe(true);
    expect(result.headings.map(({ venue }) => venue)).toEqual(['chamber', 'chamber', 'chamber']);
  });

  it('renders historical tables, nested lists, emphasis and exact speaker text', () => {
    const day = parseSitting(house, sittingXml(date));
    expect(day.proof).toBe(false);
    const speech = day.speeches[0];
    expect(speech?.markdown).toContain(
      `Read *the **motion*** \\& the [bill](<${billUrl}>).  \nNext line.`,
    );
    expect(speech?.markdown).toContain(
      '<table><tbody><tr><th colspan="2">Votes</th></tr><tr><td>Aye</td><td>One</td></tr></tbody></table>',
    );
    expect(speech?.markdown).toContain('- Item\n  Definition');
    expect(speech?.markdown).toContain('- First\n  \n  1. Nested\n- Last');
    expect(speech?.text).toContain('Read the motion & the bill.\nNext line.');
    expect(speech?.spans).toHaveLength(4);
  });

  it('keeps italic list notices between the surrounding speech blocks', () => {
    const xml = sittingXml(date).replace(
      '<ul><li>First<ol><li>Nested</li></ol></li><li>Last</li></ul>',
      '<p>Before.</p><ul><i>removal notice</i></ul><ul/><p>After.</p>',
    );
    const day = parseSitting(house, xml);
    expect(day.speeches[0]?.text).toContain('Before.\n\nremoval notice\n\nAfter.');
    expect(day.speeches[0]?.markdown).toContain('Before.\n\n*removal notice*\n\nAfter.');
  });

  it('preserves Senate sides and multiple ordered pairs and recognizes proof flags', () => {
    const xml = sittingXml(date, 'senate');
    expect(parseSitting(senate, xml.replace(' proof="0"', '')).proof).toBeNull();
    const day = parseSitting(senate, xml.replace('proof="0"', 'proof="1"'));
    expect(day.proof).toBe(true);
    expect(day.divisions[0]).toMatchObject({
      id: 'senate/2010-02-03.1.4',
      venue: null,
      number: 9,
      aye_count: 1,
      no_count: 1,
      teller_aye_count: 0,
      teller_no_count: 0,
      time: '13:05:12',
      pair_count: 2,
    });
    expect(day.divisions[0]?.ayes.map(({ name }) => name)).toEqual(['Ms McKay']);
    expect(day.divisions[0]?.noes.map(({ name }) => name)).toEqual(['Senator McKay']);
    expect(day.divisions[0]?.pairs.map((pair) => pair.map(({ name }) => name))).toEqual([
      ['Senator McKay', 'Absent One'],
      ['Unknown Senator', 'Absent Two'],
    ]);
  });

  it.each([
    ['', null],
    [' (Bradfield) (19:52):', '19:52'],
    ['recorded without a clock time', null],
    ['(division 13:00 or 14:00)', null],
  ])('retains speeches and votes when time is %j', (sourceTime, expected) => {
    const source = sittingXml(date)
      .replace('time="13:05"', `time="${sourceTime}"`)
      .replace('time="13:05:12"', 'time=""');
    const day = parseSitting(house, source);
    expect(day.speeches[0]?.time).toBe(expected);
    expect(day.divisions[0]).toMatchObject({ number: 9, time: null });
    expect(day.speeches).toHaveLength(3);
  });

  it('keeps the first archival House sittings readable when a procedural time was unavailable', () => {
    const date = '2006-02-08';
    const xml = sittingXml(date).replace('time="00:00:00"', 'time="NaN:NaN:00"');
    const day = parseSitting({ house: 'representatives', date }, xml);
    expect(day.speeches.map(({ id, time }) => [id, time])).toEqual([
      ['representatives/2006-02-08.1.1', '13:05'],
      ['representatives/2006-02-08.1.3', null],
      ['representatives/2006-02-08.2.1', null],
    ]);
  });

  it.each([
    ['a duplicate position', sittingXml(date).replace('.1.2"', '.1.1"')],
    ['a different namespace', sittingXml(date).replace('/debate/', '/lords/')],
    ['an incomplete pair', sittingXml(date).replace('<member>Absent One</member>', '')],
    ['a missing vote count', sittingXml(date).replace(' ayes="1"', '')],
    ['unbalanced XML', sittingXml(date).replace('</speech>', '</division>')],
    ['an unexpected root', '<other/>'],
  ])('rejects %s as a source format error', (_description, xml) => {
    expect(() => parseSitting(house, xml)).toThrow(
      expect.objectContaining({
        data: expect.objectContaining({ reason: 'upstream_format', retryable: false }),
      }),
    );
  });

  it('clears preceding speech fields across headings and divisions while keeping speech-then-division', () => {
    const dayDate = '2024-11-28';
    const prefix = `uk.org.publicwhip/lords/${dayDate}`;
    const division = (pos: string, num: number) =>
      `<division id="${prefix}.${pos}" divdate="${dayDate}" divnumber="${num}"><divisioncount ayes="30" noes="25"/></division>`;
    const xml = `<debates date="${dayDate}" proof="0" url="https://www.aph.gov.au/hansard/example">
      <major-heading id="${prefix}.1.0">First Debate</major-heading>
      <speech id="${prefix}.1.1" speakerid="uk.org.publicwhip/lord/30001" speakername="Sue Lines"><p>Question on bill one.</p></speech>
      ${division('1.2', 1)}
      ${division('1.3', 2)}
      <speech id="${prefix}.1.4" speakerid="uk.org.publicwhip/lord/30001" speakername="Sue Lines"><p>Before minor heading.</p></speech>
      <minor-heading id="${prefix}.2.1">Crimes Amendment Bill 2024</minor-heading>
      <bills><bill id="r9999">Crimes Amendment Bill 2024</bill></bills>
      ${division('2.2', 3)}
      <speech id="${prefix}.2.3" speakerid="uk.org.publicwhip/lord/30001" speakername="Sue Lines"><p>Before major heading.</p></speech>
      <major-heading id="${prefix}.3.0">Second Debate</major-heading>
      ${division('3.1', 4)}
      <speech id="${prefix}.3.2" speakerid="uk.org.publicwhip/lord/30001" speakername="Sue Lines"><p>Before empty minor.</p></speech>
      <minor-heading id="${prefix}.3.3"> </minor-heading>
      ${division('3.4', 5)}
      <speech id="${prefix}.3.5" speakerid="uk.org.publicwhip/lord/30001" speakername="Sue Lines"><p>Before empty major.</p></speech>
      <major-heading id="${prefix}.3.6"> </major-heading>
      ${division('3.7', 6)}
      <speech id="${prefix}.3.8" nospeaker="true"><p>Procedural question put.</p></speech>
      ${division('3.9', 7)}
      <speech id="${prefix}.3.10" speakerid="uk.org.publicwhip/lord/30001" speakername="Sue Lines"><p>Earlier speech text.</p></speech>
      <speech id="${prefix}.3.11" speakerid="uk.org.publicwhip/lord/30001" speakername="Sue Lines"><table><tbody><tr><td>Only table</td></tr></tbody></table></speech>
      ${division('3.12', 8)}
    </debates>`;
    const day = parseSitting({ house: 'senate', date: dayDate }, xml);
    expect(
      day.divisions.map(({ number, preceding_speech_id, preceding_question }) => ({
        number,
        preceding_speech_id,
        preceding_question,
      })),
    ).toEqual([
      {
        number: 1,
        preceding_speech_id: `senate/${dayDate}.1.1`,
        preceding_question: 'Question on bill one.',
      },
      { number: 2, preceding_speech_id: null, preceding_question: null },
      { number: 3, preceding_speech_id: null, preceding_question: null },
      { number: 4, preceding_speech_id: null, preceding_question: null },
      { number: 5, preceding_speech_id: null, preceding_question: null },
      { number: 6, preceding_speech_id: null, preceding_question: null },
      {
        number: 7,
        preceding_speech_id: `senate/${dayDate}.3.8`,
        preceding_question: 'Procedural question put.',
      },
      {
        number: 8,
        preceding_speech_id: `senate/${dayDate}.3.11`,
        preceding_question: null,
      },
    ]);
  });

  it('filters non-emitting debates before collapsing adjacent duplicate titles in House origxml', () => {
    const makeDay = (dayDate: string, majors: string[]) => {
      const prefix = `uk.org.publicwhip/debate/${dayDate}`;
      const body = majors
        .map(
          (heading, index) =>
            `<major-heading id="${prefix}.${index + 1}.0">${heading}</major-heading><speech id="${prefix}.${index + 1}.1" nospeaker="true"><p>Text ${index}.</p></speech>`,
        )
        .join('');
      return `<debates date="${dayDate}" proof="0" url="https://www.aph.gov.au/hansard/example">${body}</debates>`;
    };
    const makeOrig = (dayDate: string, secondVenue: string, debatesXml: string) =>
      `<hansard><session.header><chamber>HOUSE OF REPS</chamber><date>${dayDate}</date></session.header><chamber.xscript><business.start/></chamber.xscript><${secondVenue}>${debatesXml}</${secondVenue}></hansard>`;

    // Non-emitting trailing debate (2026-11-24 shape).
    const trailingDate = '2026-11-24';
    const trailingDay = parseSitting(
      { house: 'representatives', date: trailingDate },
      makeDay(trailingDate, [
        'CHAMBER ITEM',
        'GRIEVANCE DEBATE',
        'CONSTITUENCY STATEMENTS',
        'BILLS',
      ]),
      makeOrig(
        trailingDate,
        'fedchamb.xscript',
        `<debate><debateinfo><title>GRIEVANCE DEBATE</title></debateinfo><subdebate.1><speech/></subdebate.1></debate>
         <debate><debateinfo><title>CONSTITUENCY STATEMENTS</title></debateinfo><speech/></debate>
         <debate><debateinfo><title>BILLS</title></debateinfo><subdebate.1><subdebate.2><speech/></subdebate.2></subdebate.1></debate>
         <debate><debateinfo><title>ADJOURNMENT</title></debateinfo><debate.text><body><p>Federation Chamber adjourned.</p></body></debate.text></debate>`,
      ),
    );
    expect(trailingDay.venue_known).toBe(true);
    expect(trailingDay.headings.map(({ title, venue }) => [title, venue])).toEqual([
      ['CHAMBER ITEM', 'chamber'],
      ['GRIEVANCE DEBATE', 'federation_chamber'],
      ['CONSTITUENCY STATEMENTS', 'federation_chamber'],
      ['BILLS', 'federation_chamber'],
    ]);

    // Adjacent duplicate titles including cognates, while non-adjacent repeats stay distinct (2026-06-29 shape).
    const dupDate = '2026-06-29';
    const dupDay = parseSitting(
      { house: 'representatives', date: dupDate },
      makeDay(dupDate, [
        'CHAMBER ITEM',
        'CONSTITUENCY STATEMENTS; Companion',
        "PRIVATE MEMBERS' BUSINESS",
        'STATEMENTS BY MEMBERS',
        "PRIVATE MEMBERS' BUSINESS",
      ]),
      makeOrig(
        dupDate,
        'fedchamb.xscript',
        `<debate><debateinfo><title>CONSTITUENCY STATEMENTS</title><cognate><cognateinfo><title>Companion</title></cognateinfo></cognate></debateinfo><speech/></debate>
         <debate><debateinfo><title>constituency  statements</title><cognate><cognateinfo><title>companion</title></cognateinfo></cognate></debateinfo><speech/></debate>
         <debate><debateinfo><title>PRIVATE MEMBERS' BUSINESS</title></debateinfo><speech/></debate>
         <debate><debateinfo><title>PRIVATE MEMBERS' BUSINESS</title></debateinfo><speech/></debate>
         <debate><debateinfo><title>STATEMENTS BY MEMBERS</title></debateinfo><speech/></debate>
         <debate><debateinfo><title>PRIVATE MEMBERS' BUSINESS</title></debateinfo><speech/></debate>`,
      ),
    );
    expect(dupDay.venue_known).toBe(true);
    expect(dupDay.headings.map(({ venue }) => venue)).toEqual([
      'chamber',
      'federation_chamber',
      'federation_chamber',
      'federation_chamber',
      'federation_chamber',
    ]);

    // Intervening non-emitting debate joins identical flanking titles (2026-10-14 shape: filter BEFORE collapse).
    const joinDate = '2026-10-14';
    const joinDay = parseSitting(
      { house: 'representatives', date: joinDate },
      makeDay(joinDate, ['CHAMBER ITEM', 'CONSTITUENCY STATEMENTS', 'CONDOLENCES']),
      makeOrig(
        joinDate,
        'fedchamb.xscript',
        `<debate><debateinfo><title>CONSTITUENCY STATEMENTS</title></debateinfo><speech/></debate>
         <debate><debateinfo><title>CONDOLENCES</title></debateinfo><speech/></debate>
         <debate><debateinfo><title>BILLS</title></debateinfo><subdebate.1><subdebate.text><a href="r1">Bill</a></subdebate.text></subdebate.1></debate>
         <debate><debateinfo><title>CONDOLENCES</title></debateinfo><speech/></debate>`,
      ),
    );
    expect(joinDay.venue_known).toBe(true);
    expect(joinDay.headings.map(({ title, venue }) => [title, venue])).toEqual([
      ['CHAMBER ITEM', 'chamber'],
      ['CONSTITUENCY STATEMENTS', 'federation_chamber'],
      ['CONDOLENCES', 'federation_chamber'],
    ]);

    // Post-2011 fedchamb emits on <question>/<answer>, not on dropped procedural tags like <para>/<continue>.
    const qaDay = parseSitting(
      { house: 'representatives', date: joinDate },
      makeDay(joinDate, ['CHAMBER ITEM', 'QUESTIONS', 'ANSWERS']),
      makeOrig(
        joinDate,
        'fedchamb.xscript',
        `<debate><debateinfo><title>QUESTIONS</title></debateinfo><subdebate.1><question/></subdebate.1></debate>
         <debate><debateinfo><title>SKIPPED</title></debateinfo><para/><continue/></debate>
         <debate><debateinfo><title>ANSWERS</title></debateinfo><subdebate.1><subdebate.2><answer/></subdebate.2></subdebate.1></debate>`,
      ),
    );
    expect(qaDay.venue_known).toBe(true);
    expect(qaDay.headings.map(({ venue }) => venue)).toEqual([
      'chamber',
      'federation_chamber',
      'federation_chamber',
    ]);

    // Pre-2011 maincomm emits on procedural tags directly or inside subdebates, but NOT inside debateinfo.
    const pre2011Date = '2010-10-18';
    const pre2011Day = parseSitting(
      { house: 'representatives', date: pre2011Date },
      makeDay(pre2011Date, ['CHAMBER ITEM', 'PROCEDURAL MOTION', 'ADJOURNMENT']),
      makeOrig(
        pre2011Date,
        'maincomm.xscript',
        `<debate><debateinfo><title>PROCEDURAL MOTION</title></debateinfo><motionnospeech/></debate>
         <debate><debateinfo><title>ADJOURNMENT</title></debateinfo><subdebate.1><para/></subdebate.1></debate>`,
      ),
    );
    expect(pre2011Day.venue_known).toBe(true);
    expect(pre2011Day.headings.map(({ venue }) => venue)).toEqual([
      'chamber',
      'federation_chamber',
      'federation_chamber',
    ]);

    // Zero remaining emitting debates (including <para> only inside <debateinfo>) stays unresolved, not chamber-only.
    const zeroEmitting = parseSitting(
      { house: 'representatives', date: pre2011Date },
      makeDay(pre2011Date, ['CHAMBER ITEM', 'ONLY INFO']),
      makeOrig(
        pre2011Date,
        'maincomm.xscript',
        `<debate><debateinfo><title>ONLY INFO</title><cognate><para>text</para></cognate></debateinfo></debate>`,
      ),
    );
    expect(zeroEmitting.venue_known).toBe(false);

    // Malformed <debateinfo> (an empty title) stays unresolved.
    const badInfoEmpty = parseSitting(
      { house: 'representatives', date: joinDate },
      makeDay(joinDate, ['CHAMBER ITEM', 'BILLS']),
      makeOrig(
        joinDate,
        'fedchamb.xscript',
        `<debate><debateinfo><title>  </title></debateinfo><debate.text/></debate>
         <debate><debateinfo><title>BILLS</title></debateinfo><speech/></debate>`,
      ),
    );
    expect(badInfoEmpty.venue_known).toBe(false);

    // Two primary titles fold to the tuple [BILLS, EXTRA], which the one-part heading BILLS does not match.
    const badInfoDuplicate = parseSitting(
      { house: 'representatives', date: joinDate },
      makeDay(joinDate, ['CHAMBER ITEM', 'BILLS']),
      makeOrig(
        joinDate,
        'fedchamb.xscript',
        `<debate><debateinfo><title>BILLS</title><title>EXTRA</title></debateinfo><speech/></debate>`,
      ),
    );
    expect(badInfoDuplicate.venue_known).toBe(false);

    // Distinct cognate tuples must not collapse into one heading.
    const distinctCognates = parseSitting(
      { house: 'representatives', date: dupDate },
      makeDay(dupDate, ['CHAMBER ITEM', 'BILLS; Alpha']),
      makeOrig(
        dupDate,
        'fedchamb.xscript',
        `<debate><debateinfo><title>BILLS</title><cognate><cognateinfo><title>Alpha</title></cognateinfo></cognate></debateinfo><speech/></debate>
         <debate><debateinfo><title>BILLS</title><cognate><cognateinfo><title>Beta</title></cognateinfo></cognate></debateinfo><speech/></debate>`,
      ),
    );
    expect(distinctCognates.venue_known).toBe(false);
  });

  describe('House venue title folding', () => {
    /**
     * Parses a pre-2011 House day whose trailing major headings each pair with one emitting Main
     * Committee debate. Headings carry the scrapedxml writer's edge whitespace; `debateInfo` is the
     * inner XML of the debate's `<debateinfo>`.
     */
    const mainCommitteeDay = (
      dayDate: string,
      trailing: [heading: string, debateInfo: string][],
    ) => {
      const prefix = `uk.org.publicwhip/debate/${dayDate}`;
      const headings = ['CHAMBER ITEM', ...trailing.map(([heading]) => heading)]
        .map(
          (heading, index) =>
            `<major-heading id="${prefix}.${index + 1}.0">\n${heading} </major-heading><speech id="${prefix}.${index + 1}.1" nospeaker="true"><p>Text ${index}.</p></speech>`,
        )
        .join('');
      const debates = trailing
        .map(([, info]) => `<debate><debateinfo>${info}</debateinfo><speech/></debate>`)
        .join('');
      return parseSitting(
        { house: 'representatives', date: dayDate },
        `<debates date="${dayDate}" proof="0" url="https://www.aph.gov.au/hansard/example">${headings}</debates>`,
        `<hansard><session.header><chamber>HOUSE OF REPS</chamber><date>${dayDate}</date></session.header><chamber.xscript><business.start/></chamber.xscript><maincomm.xscript>${debates}</maincomm.xscript></hansard>`,
      );
    };
    const venues = (day: ReturnType<typeof parseSitting>) => ({
      known: day.venue_known,
      headings: day.headings.map(({ venue }) => venue),
      speeches: day.speeches.map(({ venue }) => venue),
    });
    const splitAfterChamberItem = (count: number) => {
      const second = Array.from({ length: count }, () => 'federation_chamber');
      return {
        known: true,
        headings: ['chamber', ...second],
        speeches: ['chamber', ...second],
      };
    };

    it('matches a title whose line break sits beside a space (2008-05-13 shape)', () => {
      const day = mainCommitteeDay('2008-05-13', [
        [
          'Appropriation  (Parliamentary Departments) Bill (No. 1) 2008-2009',
          '<title>\n<title>Appropriation<inline font-size="8pt"> </inline>\n<inline font-size="8pt"> (Parliamentary Departments) Bill (No. 1) 2008-2009</inline>\n</title>\n</title>',
        ],
      ]);
      expect(venues(day)).toEqual(splitAfterChamberItem(1));
    });

    /**
     * The parser's strip_tags deletes the raw line feed but keeps an encoded carriage return, so the
     * CRLF heading carries the CR the title's `&#13;` decodes to.
     */
    it.each([
      ['LF', '\n', ''],
      ['CRLF', '&#13;\n', '&#13;'],
    ])(
      'deletes a %s line break inside a split primary and cognate bill number (2007-02-14 shape)',
      (_name, lineBreak, headingBreak) => {
        const title = (number: number) =>
          `<title>\n<title>Appropriation Bill (N<inline font-size="8pt">o</inline>${lineBreak}<inline font-size="8pt">. ${number}) 2006-2007</inline>\n</title>\n</title>`;
        const day = mainCommitteeDay('2007-02-14', [
          ['STATEMENTS BY MEMBERS', '<title>STATEMENTS BY MEMBERS</title>'],
          [
            `Appropriation Bill (No${headingBreak}. 3) 2006-2007; Appropriation Bill (No${headingBreak}. 4) 2006-2007`,
            `${title(3)}<cognate><para>Cognate bill:</para><cognateinfo>${title(4)}</cognateinfo></cognate>`,
          ],
        ]);
        expect(venues(day)).toEqual(splitAfterChamberItem(2));
      },
    );

    it('matches a three-title cognate tuple split before each bill number (2009-06-02 shape)', () => {
      const title = (bill: string, number: number) =>
        `<title>\n<title>${bill} (<inline font-size="8pt">NO</inline>\n<inline font-size="8pt">. ${number}) 2009-2010</inline>\n</title>\n</title>`;
      const day = mainCommitteeDay('2009-06-02', [
        ['CONSTITUENCY STATEMENTS', '<title>CONSTITUENCY STATEMENTS</title>'],
        [
          'Appropriation Bill (NO. 1) 2009-2010; Appropriation Bill (NO. 2) 2009-2010; Appropriation (Parliamentary Departments) Bill (NO. 1) 2009-2010',
          `${title('Appropriation Bill', 1)}<cognate><para>Cognate bills:</para><cognateinfo>${title('Appropriation Bill', 2)}</cognateinfo></cognate><cognate><cognateinfo>${title('Appropriation (Parliamentary Departments) Bill', 1)}</cognateinfo></cognate>`,
        ],
      ]);
      expect(venues(day)).toEqual(splitAfterChamberItem(2));
    });

    it('joins words a line break separates, as the parsed heading does (2011-03-24 shape)', () => {
      const day = mainCommitteeDay('2011-03-24', [
        [
          'Military Rehabilitation and Compensation Amendment (MRCASupplement) Bill 2011',
          '<title>\n<title>Military Rehabilitation and Compensation Amendment (M<inline font-size="8pt">RCA</inline>\n<inline font-size="8pt">Supplement) Bill 2011</inline>\n</title>\n</title>',
        ],
      ]);
      expect(venues(day)).toEqual(splitAfterChamberItem(1));
    });

    it('joins two primary titles in order, the second split across nested inline runs (2010-10-27 shape)', () => {
      const day = mainCommitteeDay('2010-10-27', [
        ['CONSTITUENCY STATEMENTS', '<title>CONSTITUENCY STATEMENTS</title>'],
        [
          'THERAPEUTIC GOODS AMENDMENT (2010 MEASURES; No. 1) Bill 2010',
          '<title>THERAPEUTIC GOODS AMENDMENT (2010 MEASURES</title>\n<title>\n<title>No<inline font-size="8pt">. 1) Bill 2010</inline>\n</title>\n</title>',
        ],
      ]);
      expect(venues(day)).toEqual(splitAfterChamberItem(2));
    });

    it('places every primary title before the cognates, wherever a cognate sits in debateinfo', () => {
      const day = mainCommitteeDay('2007-09-19', [
        [
          'TAX LAWS AMENDMENT (2007 MEASURES; No. 5) Bill 2007; Companion Bill 2007',
          '<title>TAX LAWS AMENDMENT (2007 MEASURES</title><cognate><cognateinfo><title>Companion Bill 2007</title></cognateinfo></cognate><title>No. 5) Bill 2007</title>',
        ],
      ]);
      expect(venues(day)).toEqual(splitAfterChamberItem(1));
    });

    it('leaves the split unknown when debateinfo has cognate titles but no primary title', () => {
      const day = mainCommitteeDay('2007-09-19', [
        [
          'Companion Bill 2007',
          '<cognate><cognateinfo><title>Companion Bill 2007</title></cognateinfo></cognate>',
        ],
      ]);
      expect(venues(day)).toEqual({
        known: false,
        headings: [null, null],
        speeches: [null, null],
      });
    });
  });

  describe('characterization of bill titles, voter names and unmerged chamber endings', () => {
    it('preserves voter names verbatim after trimming and rejects empty bill or member text', () => {
      const xml = sittingXml(date).replace(
        '<member id="uk.org.publicwhip/member/20001">Ms McKay</member>',
        '<member id="uk.org.publicwhip/member/20001">  Ms\nMcKay  </member>',
      );
      const day = parseSitting(house, xml);
      expect(day.divisions[0]?.ayes[0]?.name).toBe('Ms\nMcKay');

      const emptyBill = sittingXml(date).replace('>First Bill</bill>', '>   </bill>');
      expect(() => parseSitting(house, emptyBill)).toThrow(
        expect.objectContaining({
          data: expect.objectContaining({ reason: 'upstream_format', retryable: false }),
        }),
      );
    });

    it('keeps unmerged House splits when chamber ends with a different emitting debate and trailing non-emitting debate', () => {
      const dayDate = '2021-06-16';
      const prefix = `uk.org.publicwhip/debate/${dayDate}`;
      const scraped = `<debates date="${dayDate}" proof="0" url="https://www.aph.gov.au/hansard/example">
        <major-heading id="${prefix}.1.0">ADJOURNMENT</major-heading>
        <speech id="${prefix}.1.1" nospeaker="true"><p>Chamber adjournment.</p></speech>
        <major-heading id="${prefix}.2.0">CONSTITUENCY STATEMENTS</major-heading>
        <minor-heading id="${prefix}.2.1">Electorate Matters</minor-heading>
        <speech id="${prefix}.2.2" nospeaker="true"><p>Fed chamber statement.</p></speech>
      </debates>`;
      const orig = `<hansard>
        <session.header><chamber>HOUSE OF REPS</chamber><date>${dayDate}</date></session.header>
        <chamber.xscript>
          <debate><debateinfo><title>ADJOURNMENT</title></debateinfo><speech/></debate>
          <debate><debateinfo><title>NOTICES</title></debateinfo><debate.text/></debate>
        </chamber.xscript>
        <fedchamb.xscript>
          <debate><debateinfo><title>CONSTITUENCY STATEMENTS</title></debateinfo>
            <subdebate.1><subdebateinfo><title>Electorate Matters</title></subdebateinfo><speech/></subdebate.1>
          </debate>
        </fedchamb.xscript>
      </hansard>`;
      const day = parseSitting({ house: 'representatives', date: dayDate }, scraped, orig);
      expect(day.venue_known).toBe(true);
      expect(day.headings.map(({ title, venue }) => [title, venue])).toEqual([
        ['ADJOURNMENT', 'chamber'],
        ['CONSTITUENCY STATEMENTS', 'federation_chamber'],
        ['Electorate Matters', 'federation_chamber'],
      ]);
    });
  });

  describe('bill-tag line-break cleanup', () => {
    it('deletes LF, CRLF and numeric line breaks from bill titles before trimming while preserving non-linebreak whitespace', () => {
      const dayDate = '2008-05-13';
      const prefix = `uk.org.publicwhip/debate/${dayDate}`;
      const xml = `<debates date="${dayDate}" proof="0" url="https://www.aph.gov.au/hansard/example">
        <major-heading id="${prefix}.1.0">Appropriation Bill (No. 3) 2006-2007</major-heading>
        <bills>
          <bill id="R2710" url="${billUrl}">\nAppropriation Bill (No\n. 3) 2006-2007\n\n</bill>
          <bill id="R2975">\nAppropriation&#160;\n (Parliamentary Departments) Bill (No. 1) 2008-2009\r\n</bill>
          <bill id="R4548">\nCompetition and Consumer Amendment Bill (NO&#13;\n. 1) 2011\n</bill>
          <bill id="R4503">\nMilitary Rehabilitation and Compensation Amendment (MRCA\nSupplement) Bill 2011\n</bill>
        </bills>
        <minor-heading id="${prefix}.1.1">Second Reading</minor-heading>
        <bills>
          <bill>\nAppropriation Bill (No\n. 4) 2006-2007\n</bill>
          <bill>Appropriation Bill (No. 4) 2006-2007</bill>
        </bills>
        <speech id="${prefix}.1.2" nospeaker="true"><p>Second reading speech.</p></speech>
        <division id="${prefix}.1.3" divdate="${dayDate}" divnumber="1">
          <divisioncount ayes="70" noes="60"/>
          <bills><bill id="R2710">\nAppropriation Bill (No\r\n. 3) 2006-2007\n</bill></bills>
        </division>
      </debates>`;
      const day = parseSitting({ house: 'representatives', date: dayDate }, xml);
      expect(day.bills.map(({ id, title }) => [id, title])).toEqual([
        ['R2710', 'Appropriation Bill (No. 3) 2006-2007'],
        ['R2975', 'Appropriation\u00a0 (Parliamentary Departments) Bill (No. 1) 2008-2009'],
        ['R4548', 'Competition and Consumer Amendment Bill (NO. 1) 2011'],
        ['R4503', 'Military Rehabilitation and Compensation Amendment (MRCASupplement) Bill 2011'],
        [null, 'Appropriation Bill (No. 4) 2006-2007'],
      ]);
      expect(day.headings[0]?.bills.map(({ title }) => title)).toEqual([
        'Appropriation Bill (No. 3) 2006-2007',
        'Appropriation\u00a0 (Parliamentary Departments) Bill (No. 1) 2008-2009',
        'Competition and Consumer Amendment Bill (NO. 1) 2011',
        'Military Rehabilitation and Compensation Amendment (MRCASupplement) Bill 2011',
        'Appropriation Bill (No. 4) 2006-2007',
      ]);
      expect(day.headings[1]?.bills).toEqual([
        { id: null, title: 'Appropriation Bill (No. 4) 2006-2007', url: null },
      ]);
      expect(day.speeches[0]?.bills).toEqual([
        { id: null, title: 'Appropriation Bill (No. 4) 2006-2007', url: null },
      ]);
      expect(day.divisions[0]?.bills).toEqual([
        { id: 'R2710', title: 'Appropriation Bill (No. 3) 2006-2007', url: null },
      ]);
    });

    it('rejects a bill tag that becomes empty after deleting line breaks', () => {
      const xml = sittingXml(date).replace('>First Bill</bill>', '>\r\n&#13;\n  </bill>');
      expect(() => parseSitting(house, xml)).toThrow(
        expect.objectContaining({
          data: expect.objectContaining({ reason: 'upstream_format', retryable: false }),
        }),
      );
    });
  });

  describe('House venue split inside a merged major heading', () => {
    const buildMergedScraped = (dayDate: string, bodyXml: string) =>
      `<debates date="${dayDate}" proof="0" url="https://www.aph.gov.au/hansard/example">${bodyXml}</debates>`;
    const buildOrig = (
      dayDate: string,
      chamberXml: string,
      secondXml: string,
      secondTag = 'fedchamb.xscript',
    ) =>
      `<hansard><session.header><chamber>HOUSE OF REPS</chamber><date>${dayDate}</date></session.header><chamber.xscript>${chamberXml}</chamber.xscript><${secondTag}>${secondXml}</${secondTag}></hansard>`;

    it.each([
      ['with chamber divisions before the boundary', true],
      ['without chamber divisions', false],
    ])(
      'splits a merged major heading at Federation Chamber first trailing minor heading (%s)',
      (_label, includeDivision) => {
        const dayDate = '2021-06-17';
        const prefix = `uk.org.publicwhip/debate/${dayDate}`;
        const divisionXml = includeDivision
          ? `<division id="${prefix}.2.4" divdate="${dayDate}" divnumber="10"><divisioncount ayes="72" noes="65"/></division>`
          : '';
        const scraped = buildMergedScraped(
          dayDate,
          `<major-heading id="${prefix}.1.0">QUESTIONS WITHOUT NOTICE</major-heading>
           <speech id="${prefix}.1.1" nospeaker="true"><p>Question.</p></speech>
           <major-heading id="${prefix}.2.0">BILLS</major-heading>
           <minor-heading id="${prefix}.2.1">Treasury Laws Amendment Bill 2020; Second Reading</minor-heading>
           <speech id="${prefix}.2.2" nospeaker="true"><p>Chamber bill speech.</p></speech>
           <minor-heading id="${prefix}.2.3">Treasury Laws Amendment Bill 2020; Third Reading</minor-heading>
           ${divisionXml}
           <minor-heading id="${prefix}.2.5">Appropriation Bill (No. 1) 2021-2022; Consideration in Detail</minor-heading>
           <speech id="${prefix}.2.6" nospeaker="true"><p>Fed chamber speech 1.</p></speech>
           <speech id="${prefix}.2.7" nospeaker="true"><p>Fed chamber speech 2.</p></speech>`,
        );
        const orig = buildOrig(
          dayDate,
          `<debate><debateinfo><title>QUESTIONS WITHOUT NOTICE</title></debateinfo><speech/></debate>
           <debate><debateinfo><title>BILLS</title></debateinfo>
             <subdebate.1><subdebateinfo><title>Treasury Laws Amendment Bill 2020</title></subdebateinfo>
               <subdebate.2><subdebateinfo><title>Second Reading</title></subdebateinfo><speech/></subdebate.2>
               <subdebate.2><subdebateinfo><title>Third Reading</title></subdebateinfo><speech/>${includeDivision ? '<division/>' : ''}</subdebate.2>
             </subdebate.1>
             <subdebate.1><subdebateinfo><title>Returned from Senate</title></subdebateinfo><subdebate.text/></subdebate.1>
           </debate>
           <debate><debateinfo><title>NOTICES</title></debateinfo><debate.text/></debate>`,
          `<debate><debateinfo><title>BILLS</title></debateinfo>
             <subdebate.1><subdebateinfo><title>Appropriation Bill (No. 1) 2021-2022</title></subdebateinfo>
               <subdebate.2><subdebateinfo><title>Consideration in Detail</title></subdebateinfo><speech/></subdebate.2>
               <subdebate.2><subdebateinfo><title>Consideration in Detail</title></subdebateinfo><speech/></subdebate.2>
             </subdebate.1>
           </debate>`,
        );
        const day = parseSitting({ house: 'representatives', date: dayDate }, scraped, orig);
        expect(day.venue_known).toBe(true);
        expect(day.headings.map(({ title, venue }) => [title, venue])).toEqual([
          ['QUESTIONS WITHOUT NOTICE', 'chamber'],
          ['BILLS', 'chamber'],
          ['Treasury Laws Amendment Bill 2020; Second Reading', 'chamber'],
          ['Treasury Laws Amendment Bill 2020; Third Reading', 'chamber'],
          ['Appropriation Bill (No. 1) 2021-2022; Consideration in Detail', 'federation_chamber'],
        ]);
        expect(day.speeches.map(({ venue }) => venue)).toEqual([
          'chamber',
          'chamber',
          'federation_chamber',
          'federation_chamber',
        ]);
        if (includeDivision) {
          expect(day.divisions[0]?.venue).toBe('chamber');
        }
      },
    );

    it('concatenates consecutive same-title opening second-venue debates and splits before following major headings', () => {
      const dayDate = '2021-06-17';
      const prefix = `uk.org.publicwhip/debate/${dayDate}`;
      const scraped = buildMergedScraped(
        dayDate,
        `<major-heading id="${prefix}.1.0">BILLS</major-heading>
         <minor-heading id="${prefix}.1.1">Chamber Bill; Second Reading</minor-heading>
         <speech id="${prefix}.1.2" nospeaker="true"><p>Chamber.</p></speech>
         <minor-heading id="${prefix}.1.3">Fed Bill One; Second Reading</minor-heading>
         <speech id="${prefix}.1.4" nospeaker="true"><p>Fed 1a.</p></speech>
         <speech id="${prefix}.1.5" nospeaker="true"><p>Fed 1b.</p></speech>
         <minor-heading id="${prefix}.1.6">Fed Bill Two; Third Reading</minor-heading>
         <speech id="${prefix}.1.7" nospeaker="true"><p>Fed 2.</p></speech>
         <major-heading id="${prefix}.2.0">STATEMENTS BY MEMBERS</major-heading>
         <speech id="${prefix}.2.1" nospeaker="true"><p>Statement.</p></speech>`,
      );
      const orig = buildOrig(
        dayDate,
        `<debate><debateinfo><title>BILLS</title></debateinfo>
           <subdebate.1><subdebateinfo><title>Chamber Bill</title></subdebateinfo>
             <subdebate.2><subdebateinfo><title>Second Reading</title></subdebateinfo><speech/></subdebate.2>
           </subdebate.1>
         </debate>`,
        `<debate><debateinfo><title>BILLS</title></debateinfo>
           <subdebate.1><subdebateinfo><title>Fed Bill One</title></subdebateinfo>
             <subdebate.2><subdebateinfo><title>Second Reading</title></subdebateinfo><speech/></subdebate.2>
           </subdebate.1>
         </debate>
         <debate><debateinfo><title>NOTICES</title></debateinfo><debate.text/></debate>
         <debate><debateinfo><title>BILLS</title></debateinfo>
           <subdebate.1><subdebateinfo><title>Fed Bill One</title></subdebateinfo>
             <subdebate.2><subdebateinfo><title>Second Reading</title></subdebateinfo><speech/></subdebate.2>
           </subdebate.1>
           <subdebate.1><subdebateinfo><title>Fed Bill Two</title></subdebateinfo>
             <subdebate.2><subdebateinfo><title>Third Reading</title></subdebateinfo><speech/></subdebate.2>
           </subdebate.1>
         </debate>
         <debate><debateinfo><title>STATEMENTS BY MEMBERS</title></debateinfo><speech/></debate>`,
      );
      const day = parseSitting({ house: 'representatives', date: dayDate }, scraped, orig);
      expect(day.venue_known).toBe(true);
      expect(day.headings.map(({ title, venue }) => [title, venue])).toEqual([
        ['BILLS', 'chamber'],
        ['Chamber Bill; Second Reading', 'chamber'],
        ['Fed Bill One; Second Reading', 'federation_chamber'],
        ['Fed Bill Two; Third Reading', 'federation_chamber'],
        ['STATEMENTS BY MEMBERS', 'federation_chamber'],
      ]);
      expect(day.speeches.map(({ venue }) => venue)).toEqual([
        'chamber',
        'federation_chamber',
        'federation_chamber',
        'federation_chamber',
        'federation_chamber',
      ]);
    });

    it('tolerates a dropped chamber subdebate and matches nested subdebate.1..4 tuples, cognates and direct-speech breaks', () => {
      const dayDate = '2021-06-16';
      const prefix = `uk.org.publicwhip/debate/${dayDate}`;
      const scraped = buildMergedScraped(
        dayDate,
        `<major-heading id="${prefix}.1.0">BILLS</major-heading>
         <minor-heading id="${prefix}.1.1">Kept Chamber Bill</minor-heading>
         <speech id="${prefix}.1.2" nospeaker="true"><p>Chamber kept.</p></speech>
         <minor-heading id="${prefix}.1.3">Bill A; Cognate B; Stage; Clause; Item</minor-heading>
         <speech id="${prefix}.1.4" nospeaker="true"><p>Deep nested fed speech.</p></speech>
         <minor-heading id="${prefix}.1.5"> </minor-heading>
         <speech id="${prefix}.1.6" nospeaker="true"><p>Direct fed speech between identical minors.</p></speech>
         <minor-heading id="${prefix}.1.7">Bill A; Cognate B; Stage; Clause; Item</minor-heading>
         <speech id="${prefix}.1.8" nospeaker="true"><p>Repeated nested fed speech.</p></speech>`,
      );
      const orig = buildOrig(
        dayDate,
        `<debate><debateinfo><title>BILLS</title></debateinfo>
           <subdebate.1><subdebateinfo><title>Kept Chamber Bill</title></subdebateinfo><speech/></subdebate.1>
           <subdebate.1><subdebateinfo><title>Dropped Chamber Bill</title></subdebateinfo><speech/></subdebate.1>
         </debate>`,
        `<debate><debateinfo><title>BILLS</title></debateinfo>
           <subdebate.1><subdebateinfo><title>Bill A</title><cognate><cognateinfo><title>Cognate B</title></cognateinfo></cognate></subdebateinfo>
             <subdebate.2><subdebateinfo><title>Stage</title></subdebateinfo>
               <subdebate.3><subdebateinfo><title>Clause</title></subdebateinfo>
                 <subdebate.4><subdebateinfo><title>Item</title></subdebateinfo><speech/></subdebate.4>
               </subdebate.3>
             </subdebate.2>
           </subdebate.1>
           <speech/>
           <subdebate.1><subdebateinfo><title>Bill A</title><cognate><cognateinfo><title>Cognate B</title></cognateinfo></cognate></subdebateinfo>
             <subdebate.2><subdebateinfo><title>Stage</title></subdebateinfo>
               <subdebate.3><subdebateinfo><title>Clause</title></subdebateinfo>
                 <subdebate.4><subdebateinfo><title>Item</title></subdebateinfo><speech/></subdebate.4>
               </subdebate.3>
             </subdebate.2>
           </subdebate.1>
         </debate>`,
      );
      const day = parseSitting({ house: 'representatives', date: dayDate }, scraped, orig);
      expect(day.venue_known).toBe(true);
      expect(day.headings.map(({ title, venue }) => [title, venue])).toEqual([
        ['BILLS', 'chamber'],
        ['Kept Chamber Bill', 'chamber'],
        ['Bill A; Cognate B; Stage; Clause; Item', 'federation_chamber'],
        ['Bill A; Cognate B; Stage; Clause; Item', 'federation_chamber'],
      ]);
      expect(day.speeches.map(({ venue }) => venue)).toEqual([
        'chamber',
        'federation_chamber',
        'federation_chamber',
        'federation_chamber',
      ]);
    });

    it('accepts a chamber direct speech before Federation Chamber minor heading and legacy pre-2011 maincomm merges', () => {
      const dayDate = '2010-10-18';
      const prefix = `uk.org.publicwhip/debate/${dayDate}`;
      const scraped = buildMergedScraped(
        dayDate,
        `<major-heading id="${prefix}.1.0">BILLS</major-heading>
         <speech id="${prefix}.1.1" nospeaker="true"><p>Chamber direct procedural motion.</p></speech>
         <minor-heading id="${prefix}.1.2">Supply Bill; Second Reading</minor-heading>
         <speech id="${prefix}.1.3" nospeaker="true"><p>Main committee para.</p></speech>`,
      );
      const orig = buildOrig(
        dayDate,
        `<debate><debateinfo><title>BILLS</title></debateinfo><motionnospeech/></debate>`,
        `<debate><debateinfo><title>BILLS</title></debateinfo>
           <subdebate.1><subdebateinfo><title>Supply Bill</title></subdebateinfo>
             <subdebate.2><subdebateinfo><title>Second Reading</title></subdebateinfo><para/></subdebate.2>
           </subdebate.1>
         </debate>`,
        'maincomm.xscript',
      );
      const day = parseSitting({ house: 'representatives', date: dayDate }, scraped, orig);
      expect(day.venue_known).toBe(true);
      expect(day.headings.map(({ title, venue }) => [title, venue])).toEqual([
        ['BILLS', 'chamber'],
        ['Supply Bill; Second Reading', 'federation_chamber'],
      ]);
      expect(day.speeches.map(({ venue }) => venue)).toEqual(['chamber', 'federation_chamber']);
    });

    it.each([
      [
        'second venue opens with a direct speech',
        `<major-heading id="uk.org.publicwhip/debate/2021-06-17.1.0">BILLS</major-heading>
         <minor-heading id="uk.org.publicwhip/debate/2021-06-17.1.1">Chamber Bill</minor-heading>
         <speech id="uk.org.publicwhip/debate/2021-06-17.1.2" nospeaker="true"><p>Chamber.</p></speech>
         <speech id="uk.org.publicwhip/debate/2021-06-17.1.3" nospeaker="true"><p>Fed direct.</p></speech>
         <minor-heading id="uk.org.publicwhip/debate/2021-06-17.1.4">Fed Bill</minor-heading>
         <speech id="uk.org.publicwhip/debate/2021-06-17.1.5" nospeaker="true"><p>Fed sub.</p></speech>`,
        `<debate><debateinfo><title>BILLS</title></debateinfo><subdebate.1><subdebateinfo><title>Chamber Bill</title></subdebateinfo><speech/></subdebate.1></debate>`,
        `<debate><debateinfo><title>BILLS</title></debateinfo><speech/><subdebate.1><subdebateinfo><title>Fed Bill</title></subdebateinfo><speech/></subdebate.1></debate>`,
      ],
      [
        'identical seam minor tuple',
        `<major-heading id="uk.org.publicwhip/debate/2021-06-17.1.0">BILLS</major-heading>
         <minor-heading id="uk.org.publicwhip/debate/2021-06-17.1.1">Shared Bill; Consideration in Detail</minor-heading>
         <speech id="uk.org.publicwhip/debate/2021-06-17.1.2" nospeaker="true"><p>Chamber.</p></speech>
         <speech id="uk.org.publicwhip/debate/2021-06-17.1.3" nospeaker="true"><p>Fed.</p></speech>`,
        `<debate><debateinfo><title>BILLS</title></debateinfo>
           <subdebate.1><subdebateinfo><title>Shared Bill</title></subdebateinfo>
             <subdebate.2><subdebateinfo><title>Consideration in Detail</title></subdebateinfo><speech/></subdebate.2>
           </subdebate.1>
         </debate>`,
        `<debate><debateinfo><title>BILLS</title></debateinfo>
           <subdebate.1><subdebateinfo><title>Shared Bill</title></subdebateinfo>
             <subdebate.2><subdebateinfo><title>Consideration in Detail</title></subdebateinfo><speech/></subdebate.2>
           </subdebate.1>
         </debate>`,
      ],
      [
        'no chamber proceeding between merged major heading and boundary',
        `<major-heading id="uk.org.publicwhip/debate/2021-06-17.1.0">BILLS</major-heading>
         <minor-heading id="uk.org.publicwhip/debate/2021-06-17.1.1">Fed Bill</minor-heading>
         <speech id="uk.org.publicwhip/debate/2021-06-17.1.2" nospeaker="true"><p>Fed.</p></speech>`,
        `<debate><debateinfo><title>BILLS</title></debateinfo><subdebate.1><subdebateinfo><title>Dropped Chamber Bill</title></subdebateinfo><speech/></subdebate.1></debate>`,
        `<debate><debateinfo><title>BILLS</title></debateinfo><subdebate.1><subdebateinfo><title>Fed Bill</title></subdebateinfo><speech/></subdebate.1></debate>`,
      ],
      [
        'malformed subdebateinfo in second venue',
        `<major-heading id="uk.org.publicwhip/debate/2021-06-17.1.0">BILLS</major-heading>
         <minor-heading id="uk.org.publicwhip/debate/2021-06-17.1.1">Chamber Bill</minor-heading>
         <speech id="uk.org.publicwhip/debate/2021-06-17.1.2" nospeaker="true"><p>Chamber.</p></speech>
         <minor-heading id="uk.org.publicwhip/debate/2021-06-17.1.3">Fed Bill</minor-heading>
         <speech id="uk.org.publicwhip/debate/2021-06-17.1.4" nospeaker="true"><p>Fed.</p></speech>`,
        `<debate><debateinfo><title>BILLS</title></debateinfo><subdebate.1><subdebateinfo><title>Chamber Bill</title></subdebateinfo><speech/></subdebate.1></debate>`,
        `<debate><debateinfo><title>BILLS</title></debateinfo><subdebate.1><subdebateinfo><title>  </title></subdebateinfo><speech/></subdebate.1></debate>`,
      ],
      [
        'malformed subdebateinfo in chamber last emitting debate',
        `<major-heading id="uk.org.publicwhip/debate/2021-06-17.1.0">BILLS</major-heading>
         <minor-heading id="uk.org.publicwhip/debate/2021-06-17.1.1">Chamber Bill</minor-heading>
         <speech id="uk.org.publicwhip/debate/2021-06-17.1.2" nospeaker="true"><p>Chamber.</p></speech>
         <minor-heading id="uk.org.publicwhip/debate/2021-06-17.1.3">Fed Bill</minor-heading>
         <speech id="uk.org.publicwhip/debate/2021-06-17.1.4" nospeaker="true"><p>Fed.</p></speech>`,
        `<debate><debateinfo><title>BILLS</title></debateinfo><subdebate.1><subdebateinfo/><speech/></subdebate.1></debate>`,
        `<debate><debateinfo><title>BILLS</title></debateinfo><subdebate.1><subdebateinfo><title>Fed Bill</title></subdebateinfo><speech/></subdebate.1></debate>`,
      ],
      [
        'malformed debateinfo on chamber last emitting debate',
        `<major-heading id="uk.org.publicwhip/debate/2021-06-17.1.0">BILLS</major-heading>
         <minor-heading id="uk.org.publicwhip/debate/2021-06-17.1.1">Chamber Bill</minor-heading>
         <speech id="uk.org.publicwhip/debate/2021-06-17.1.2" nospeaker="true"><p>Chamber.</p></speech>
         <minor-heading id="uk.org.publicwhip/debate/2021-06-17.1.3">Fed Bill</minor-heading>
         <speech id="uk.org.publicwhip/debate/2021-06-17.1.4" nospeaker="true"><p>Fed.</p></speech>`,
        `<debate><debateinfo><title>  </title></debateinfo><subdebate.1><subdebateinfo><title>Chamber Bill</title></subdebateinfo><speech/></subdebate.1></debate>`,
        `<debate><debateinfo><title>BILLS</title></debateinfo><subdebate.1><subdebateinfo><title>Fed Bill</title></subdebateinfo><speech/></subdebate.1></debate>`,
      ],
      [
        'division after proposed boundary',
        `<major-heading id="uk.org.publicwhip/debate/2021-06-17.1.0">BILLS</major-heading>
         <minor-heading id="uk.org.publicwhip/debate/2021-06-17.1.1">Chamber Bill</minor-heading>
         <speech id="uk.org.publicwhip/debate/2021-06-17.1.2" nospeaker="true"><p>Chamber.</p></speech>
         <minor-heading id="uk.org.publicwhip/debate/2021-06-17.1.3">Fed Bill</minor-heading>
         <speech id="uk.org.publicwhip/debate/2021-06-17.1.4" nospeaker="true"><p>Fed.</p></speech>
         <division id="uk.org.publicwhip/debate/2021-06-17.1.5" divdate="2021-06-17" divnumber="1"><divisioncount ayes="70" noes="65"/></division>`,
        `<debate><debateinfo><title>BILLS</title></debateinfo><subdebate.1><subdebateinfo><title>Chamber Bill</title></subdebateinfo><speech/></subdebate.1></debate>`,
        `<debate><debateinfo><title>BILLS</title></debateinfo><subdebate.1><subdebateinfo><title>Fed Bill</title></subdebateinfo><speech/></subdebate.1></debate>`,
      ],
      [
        'empty major heading breaks merged section scope',
        `<major-heading id="uk.org.publicwhip/debate/2021-06-17.1.0">BILLS</major-heading>
         <minor-heading id="uk.org.publicwhip/debate/2021-06-17.1.1">Chamber Bill</minor-heading>
         <speech id="uk.org.publicwhip/debate/2021-06-17.1.2" nospeaker="true"><p>Chamber.</p></speech>
         <major-heading id="uk.org.publicwhip/debate/2021-06-17.1.3"> </major-heading>
         <minor-heading id="uk.org.publicwhip/debate/2021-06-17.1.4">Fed Bill</minor-heading>
         <speech id="uk.org.publicwhip/debate/2021-06-17.1.5" nospeaker="true"><p>Fed.</p></speech>`,
        `<debate><debateinfo><title>BILLS</title></debateinfo><subdebate.1><subdebateinfo><title>Chamber Bill</title></subdebateinfo><speech/></subdebate.1></debate>`,
        `<debate><debateinfo><title>BILLS</title></debateinfo><subdebate.1><subdebateinfo><title>Fed Bill</title></subdebateinfo><speech/></subdebate.1></debate>`,
      ],
      [
        'dropped second-venue subdebate breaks trailing minor match',
        `<major-heading id="uk.org.publicwhip/debate/2021-06-17.1.0">BILLS</major-heading>
         <minor-heading id="uk.org.publicwhip/debate/2021-06-17.1.1">Chamber Bill</minor-heading>
         <speech id="uk.org.publicwhip/debate/2021-06-17.1.2" nospeaker="true"><p>Chamber.</p></speech>
         <minor-heading id="uk.org.publicwhip/debate/2021-06-17.1.3">Fed Bill Two</minor-heading>
         <speech id="uk.org.publicwhip/debate/2021-06-17.1.4" nospeaker="true"><p>Fed 2.</p></speech>`,
        `<debate><debateinfo><title>BILLS</title></debateinfo><subdebate.1><subdebateinfo><title>Chamber Bill</title></subdebateinfo><speech/></subdebate.1></debate>`,
        `<debate><debateinfo><title>BILLS</title></debateinfo>
           <subdebate.1><subdebateinfo><title>Dropped Fed Bill One</title></subdebateinfo><speech/></subdebate.1>
           <subdebate.1><subdebateinfo><title>Fed Bill Two</title></subdebateinfo><speech/></subdebate.1>
         </debate>`,
      ],
    ])('fails closed when %s', (_case, bodyXml, chamberXml, secondXml) => {
      const dayDate = '2021-06-17';
      const day = parseSitting(
        { house: 'representatives', date: dayDate },
        buildMergedScraped(dayDate, bodyXml),
        buildOrig(dayDate, chamberXml, secondXml),
      );
      expect(day.venue_known).toBe(false);
      expect(day.headings.every(({ venue }) => venue === null)).toBe(true);
      expect(day.speeches.every(({ venue }) => venue === null)).toBe(true);
      expect(day.divisions.every(({ venue }) => venue === 'chamber')).toBe(true);
    });
  });

  describe('characterization of inline emphasis boundaries and markup validation', () => {
    it('preserves adjacent different styles, whitespace text-node boundaries, br breaks, and www tags', () => {
      const dayDate = '2023-02-06';
      const prefix = `uk.org.publicwhip/debate/${dayDate}`;
      const xml = `<debates date="${dayDate}" proof="0" url="https://www.aph.gov.au/hansard/example">
        <major-heading id="${prefix}.1.0">Statements</major-heading>
        <speech id="${prefix}.1.1" nospeaker="true">
          <p><i>italic</i><b>bold</b> and <i>first</i> <i>second</i> and <i>line1</i><br/><i>line2</i> and <www.aph.gov.au/>.</p>
          <p><i> </i><i>  </i>plain</p>
        </speech>
      </debates>`;
      const day = parseSitting({ house: 'representatives', date: dayDate }, xml);
      const speech = day.speeches[0];
      expect(speech?.markdown).toBe(
        '*italic***bold** and *first* *second* and *line1*  \n*line2* and www.aph.gov.au.\n\nplain',
      );
      expect(speech?.text).toBe(
        'italicbold and first second and line1\nline2 and www.aph.gov.au.\n\nplain',
      );
    });

    it.each([
      ['unexpected element in ul', '<ul><span/></ul>'],
      ['unexpected element in dl', '<dl><span/></dl>'],
      ['unsupported element in table', '<table><tr><td>x<bad/></td></tr></table>'],
      [
        'unsupported table inside emphasis',
        '<p><i><table><tr><td>x<bad/></td></tr></table></i></p>',
      ],
    ])('still rejects %s as upstream_format', (_label, snippet) => {
      const xml = sittingXml(date).replace('<ul/>', '').replace('<ul>', `${snippet}<ul>`);
      expect(() => parseSitting(house, xml)).toThrow(
        expect.objectContaining({
          data: expect.objectContaining({ reason: 'upstream_format', retryable: false }),
        }),
      );
    });
  });

  describe('inline emphasis runs and CommonMark boundaries', () => {
    const renderBlock = (innerXml: string, dayDate = '2023-02-06') => {
      const prefix = `uk.org.publicwhip/debate/${dayDate}`;
      const xml = `<debates date="${dayDate}" proof="0" url="https://www.aph.gov.au/hansard/example">
        <major-heading id="${prefix}.1.0">Statements</major-heading>
        <speech id="${prefix}.1.1" nospeaker="true">${innerXml}</speech>
      </debates>`;
      return parseSitting({ house: 'representatives', date: dayDate }, xml).speeches[0];
    };

    it.each([
      ['Blackadder<i>, </i>when', 'Blackadder<em>,</em> when', 'Blackadder, when'],
      ['SBS<i>. (Time expired)</i>', 'SBS<em>. (Time expired)</em>', 'SBS. (Time expired)'],
      ['<i>word!</i>then', '<em>word!</em>then', 'word!then'],
      ['é<b>—</b> next', 'é<strong>—</strong> next', 'é— next'],
      ['<b font-style="italic">£</b>20', '<strong><em>£</em></strong>20', '£20'],
      ['a<span><inline><i>,</i><i> &amp; b</i></inline></span>', 'a<em>, \\& b</em>', 'a, & b'],
      ['<span><i>!</i></span><span/><inline>word</inline>', '<em>!</em>word', '!word'],
      ['a<i> , </i>b', 'a *,* b', 'a , b'],
      ['é<i>text</i>é', 'é*text*é', 'étexté'],
      ['—<i>,</i>!', '—*,*!', '—,!'],
      ['<i>!</i><br/>word', '*!*  \nword', '!\nword'],
      [`a<i><a href="${billUrl}">read</a></i>b`, `a<em>[read](<${billUrl}>)</em>b`, 'areadb'],
    ])('renders emphasis against its Markdown neighbours in %s', (xml, markdown, text) => {
      expect(renderBlock(`<p>${xml}</p>`)).toMatchObject({ markdown, text });
    });

    it('coalesces real OpenAustralia split-emphasis shapes without colliding asterisks and preserves text verbatim', () => {
      const s2023 = renderBlock(
        `<p>e SPEAKER (): I present the Auditor-General's Audit report No. 10 of 2022-23 entitled Performance audit: <i>Expansion </i><i>of telehealth services: Department of Health and Aged Care</i> and report No. 11 of 2022-23 entitled Information report: <i>Australian gov</i><i>ernment: procurement contract reporting</i><i/><i>2022 update</i>.</p>`,
      );
      expect(s2023?.markdown).toBe(
        "e SPEAKER (): I present the Auditor-General's Audit report No. 10 of 2022-23 entitled Performance audit: *Expansion of telehealth services: Department of Health and Aged Care* and report No. 11 of 2022-23 entitled Information report: *Australian government: procurement contract reporting2022 update*.",
      );
      expect(s2023?.text).toBe(
        "e SPEAKER (): I present the Auditor-General's Audit report No. 10 of 2022-23 entitled Performance audit: Expansion of telehealth services: Department of Health and Aged Care and report No. 11 of 2022-23 entitled Information report: Australian government: procurement contract reporting2022 update.",
      );

      const s2022 = renderBlock(
        `<p>No. 9 of 2022-23 entitled <i>Management of cyber security supply chain risks: Australian Federal Police</i><i>;</i><i>Australian Taxation Office</i><i>;</i><i>Department of Foreign Affairs and Trade</i>.</p>`,
        '2022-12-15',
      );
      expect(s2022?.markdown).toBe(
        'No. 9 of 2022-23 entitled *Management of cyber security supply chain risks: Australian Federal Police;Australian Taxation Office;Department of Foreign Affairs and Trade*.',
      );
      expect(s2022?.text).toBe(
        'No. 9 of 2022-23 entitled Management of cyber security supply chain risks: Australian Federal Police;Australian Taxation Office;Department of Foreign Affairs and Trade.',
      );

      const splits = renderBlock(
        `<p><i>Environ</i><i>ment</i> · <i>(</i><i>Time expired</i><i>)</i> · <i>The development of </i><i>tobacco control</i><i>:</i><i> Australia's role</i> · <i>A</i><i>F</i><i>ortunate </i><i>L</i><i>ife</i></p>`,
      );
      expect(splits?.markdown).toBe(
        "*Environment* · *(Time expired)* · *The development of tobacco control: Australia's role* · *AFortunate Life*",
      );
      expect(splits?.text).toBe(
        "Environment · (Time expired) · The development of tobacco control: Australia's role · AFortunate Life",
      );
    });

    it('coalesces mixed equivalent tags, empty inline elements, whitespace-only same-style tags, and keeps outer whitespace outside markers', () => {
      const mixed = renderBlock(
        `<p><i>a</i><em>b</em><span class="italic">c</span><inline font-style="italic">d</inline> · <b>x</b><span/><strong>y</strong><inline font-weight="bold">z</inline> · <span class="italic" font-weight="bold">p</span><b/><b font-style="italic">q</b></p>` +
          `<p><i>a</i><i> </i><i>b</i> · <i>  lead</i><i>trail  </i> · <i>x</i><span><i/></span><i>y</i> · <i> </i><em>  </em>end</p>`,
      );
      expect(mixed?.markdown).toBe(
        '*abcd* · **xyz** · ***pq***\n\n*a b* ·   *leadtrail*   · *xy* ·    end',
      );
      expect(mixed?.text).toBe('abcd · xyz · pq\n\na b ·   leadtrail   · xy ·    end');
    });

    it('coalesces adjacent emphasis inside lists, definition lists, links, and nested mixed-style emphasis', () => {
      const nested = renderBlock(
        `<ul><li><i>Item </i><i>one</i></li></ul>` +
          `<dl><dt><i>Term</i><i>Name</i></dt><dd><b>Def</b><strong>One</strong></dd></dl>` +
          `<p><a href="${billUrl}"><i>Bill </i><i>Title</i></a> and <i>the <b>mo</b><b>tion</b></i></p>`,
      );
      expect(nested?.markdown).toBe(
        `- *Item one*\n\n- *TermName*\n  **DefOne**\n\n[*Bill Title*](<${billUrl}>) and *the **motion***`,
      );
      expect(nested?.text).toBe('Item one\n\nTermName\nDefOne\n\nBill Title and the motion');
    });

    it('coalesces long runs of split and empty inline emphasis tags in linear time', () => {
      const count = 2000;
      const run = Array.from({ length: count }, (_, idx) =>
        idx % 2 === 0 ? '<i>a</i><i/><span/>' : '<em>b</em>',
      ).join('');
      const speech = renderBlock(`<p>${run}</p>`);
      const expected = Array.from({ length: count }, (_, idx) => (idx % 2 === 0 ? 'a' : 'b')).join(
        '',
      );
      expect(speech?.markdown).toBe(`*${expected}*`);
      expect(speech?.text).toBe(expected);
    });
  });
});
