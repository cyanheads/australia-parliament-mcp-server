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
        '<debate><debateinfo><title>Statements</title><cognate><cognateinfo><title>Companion Business</title></cognateinfo></cognate></debateinfo></debate>',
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
});
