/** Synthetic OpenAustralia sitting data and corresponding official venue metadata. */
export const dayUrl = 'https://www.aph.gov.au/hansard/example';
export const billUrl = 'https://www.aph.gov.au/bills/example';

export function sittingXml(
  date: string,
  house: 'representatives' | 'senate' = 'representatives',
  additionalSpeeches = 0,
) {
  const prefix = `uk.org.publicwhip/${house === 'senate' ? 'lords' : 'debate'}/${date}`;
  return `<debates date="${date}" proof="0" url="${dayUrl}">
    <major-heading id="${prefix}.1.0">Motions</major-heading>
    <bills><bill id="r1234" url="${billUrl}">First Bill</bill></bills>
    <speech id="${prefix}.1.1" time="13:05" speakerid="uk.org.publicwhip/member/20001" speakername="Ms McKay" talktype="speech" approximate_wordcount="12">
      <p>Read <span class="speech-italic">the <strong>motion</strong></span> &amp; the <a href="${billUrl}">bill</a>.<br/>Next line.</p>
      <table><tbody><tr><th colspan="2">Votes</th></tr><tr><td>Aye</td><td>One</td></tr></tbody></table>
      <dl><dt>Item</dt><dd>Definition</dd></dl>
      <ul><li>First<ol><li>Nested</li></ol></li><li>Last</li></ul>
    </speech>
    <minor-heading id="${prefix}.1.2">Question put</minor-heading>
    <speech id="${prefix}.1.3" time="00:00:00" speakerid="unknown" speakername="Honourable members">
      <p>Opening paragraph.</p><p>That the bill be now read.</p><p> </p>
    </speech>
    <division id="${prefix}.1.4" divdate="${date}" divnumber="9" time="13:05:12">
      <divisioncount ayes="1" noes="1" tellerayes="0" tellernoes="0" pairs="2"/>
      <memberlist vote="no"><member id="uk.org.publicwhip/lord/30001">Senator McKay</member></memberlist>
      <memberlist vote="aye"><member id="uk.org.publicwhip/member/20001">Ms McKay</member></memberlist>
      <pairs>
        <pair><member id="uk.org.publicwhip/lord/30001">Senator McKay</member><member>Absent One</member></pair>
        <pair><member id="uk.org.publicwhip/lord/98765">Unknown Senator</member><member>Absent Two</member></pair>
      </pairs>
      <bills><bill id="R1234" url="${billUrl}">Division Bill</bill></bills>
    </division>
    <major-heading id="${prefix}.2.0">Statements; Companion Business</major-heading>
    <speech id="${prefix}.2.1" time="unknown" nospeaker="true"><p>Final statement.</p></speech>
    ${Array.from({ length: additionalSpeeches }, (_, index) => `<speech id="${prefix}.3.${index}" speakerid="uk.org.publicwhip/member/99999" speakername="Unlisted Speaker"><p>Additional speech ${index}.</p></speech>`).join('')}
  </debates>`;
}

export function originalXml(date: string, secondVenue = 'maincomm.xscript') {
  return `<hansard>
    <session.header><chamber>House of Representatives</chamber><date>${date}</date></session.header>
    <chamber.xscript><business.start/></chamber.xscript>
    <${secondVenue}>
      <business.start><title>Ignored procedure</title></business.start>
      <debate><debateinfo><title>statements</title><cognate><cognateinfo><title>Companion Business</title></cognateinfo></cognate></debateinfo><speech/></debate>
      <adjournment/>
    </${secondVenue}>
  </hansard>`;
}
