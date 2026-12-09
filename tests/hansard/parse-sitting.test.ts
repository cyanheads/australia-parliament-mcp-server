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
});
