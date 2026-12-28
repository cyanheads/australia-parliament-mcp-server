---
name: australia-parliament-guide
description: Use auparl_* to find an Australian federal MP by postcode, identify who held a seat or office on a date, verify a Hansard quotation or compare a member’s votes with a party majority. Check coverage before reporting a missing speech or vote.
license: Apache-2.0
metadata:
  author: "cyanheads"
  version: "1.5"
---

## Scope

Use these keyless tools for federal House and Senate Hansard and recorded divisions from 7 February 2006, and Parliamentary Handbook member histories across federal parliaments. Use other sources for earlier Hansard, state proceedings, committees and Estimates, questions on notice, petition text, and bill text or progress.

## Identifiers

| What you have | Where to go |
| --- | --- |
| Parliamentarian’s name | Get a Handbook PHID or OpenAustralia `person/…` ID from `auparl_search_members` or a Hansard participant. Try complete words, including preferred names. On a miss the tools try joined spellings (`ONeil`, `HansonYoung`), then retry without titles such as Senator or MP. A title alone cannot establish which house someone served in. |
| OpenAustralia `member/…` or `lord/…` ID | Get it from `auparl_get_member` seat terms or from a speech or named voter. In proceeding searches it selects rows dated inside that term's effective window (same-house transition days belong to the later-starting term `[from, next.from)`; stale open terms close at `member.until` when no longer sitting), including rows tagged under another same-house term of the same person, while keeping source `term_id` values and isolating cross-house terms. Use a PHID or `person/…` to cover all of the person's terms. `auparl_get_member` resolves either kind to the person's history. A bare number is interpreted as a PHID. |
| Speech or division position | Copy the house-qualified ID from the relevant search or sitting outline. Division details can also give the preceding speech ID. Use a speech position with `auparl_get_sitting` and a division position with `auparl_get_division`. |
| Bill or parliament | Get a ParlInfo bill ID from bill tags on proceedings when available. Get parliament numbers and dates from `auparl_list_reference` topic `parliaments`. |

## Gates

- For a historical name, search all eras with `auparl_search_members`. Speech and division searches skip names known to have left before 7 February 2006. A prior-service notice means the archive starts too late. Exact IDs bypass the name restriction. An `ambiguous_member` error can list just one archive candidate when a closer name match left earlier. Check the all-era results and service histories before choosing an exact ID.
- Read each speech or division search page’s `indexed_through` for the house in question, even if the page is empty. A null date means nothing is loaded for that house. Earlier days can still be missing. Before drawing a conclusion from an empty indexed search, check `auparl_list_reference` topic `coverage`. Check mirror readiness, the latest source and loaded dates for the relevant house, and any failed days in the requested window. If an affected day was loaded, the indexed copy may still be out of date. Report the coverage limit for dates before the archive starts or beyond the latest listed or loaded sitting. Report any dated stale-copy notices relevant to the answer.
- For a House venue search, check the notice about excluded days with an unknown venue split. Search without the venue filter to recover candidates from those days, and leave venue unresolved where the source does. The Federation Chamber includes its historical Main Committee name. Senate results have no House venue.
- Before quoting a speech or citing a division, verify the current record against the intended speaker or vote, headings and sitting date. Proof Hansard can change, and a reparse can move a position or leave it pointing to a different record. Recover by house and Canberra sitting date and choose from the current outline. Cite the day URL and identify proof status when known. A null proof flag means edition status is unknown.
- A null vote status leaves membership unresolved. A missing party stays unknown. If `auparl_get_member` reports `activity: null`, check the notice for a busy, timed out or initializing mirror, or a missing OpenAustralia link. With `seat_terms: []` and service overlapping the loaded period, an empty speaker or vote search cannot establish zero activity. Search the name in speech text and metadata or read `auparl_get_sitting`. Remove vote and comparison filters and inspect named lists with `auparl_get_division`.

## Workflows

### Find the MP for a postcode

Start with `auparl_search_members` and the postcode alone, preserving leading zeros (`"0800"`). Check notices before naming an MP. A postcode can span several electorates even when another filter leaves one result. Give the alternatives and explain that the street address decides. A missing code may be a post office box, and a seat with no recorded member cannot establish a vacancy. Keep the OpenAustralia and Australian Electoral Commission credit when citing the map.

For a past address, establish the electorate under the boundaries then in force before searching by seat and `service_date`. The postcode map covers current House seats only. For senators, search by state or territory and house.

### Find and quote a speech

Resolve an ambiguous speaker before searching. For “Did they say these words?”, use `query_scope: "text"` in `auparl_search_speeches`. The default also matches headings and speaker names, so an opening excerpt alone proves little. Text scope also limits exclusions to the speech body and leaves heading and speaker filters independent. Select interjections explicitly when they matter.

Use unquoted words for Porter stemming. Quote words or phrases for unstemmed tokens, or put a trailing `*` on one word for a prefix. Uppercase `AND` works like whitespace, binary `NOT` follows a positive term (`housing NOT rent`), and uppercase `OR` has lowest precedence. Quotes and prefixes work after `NOT` too. Quote literal operators including `"NEAR"`. For syntax errors check `auparl_list_reference` topic `search_syntax`. A malformed heading or bill filter can return an empty page with a notice. Use whole words or trailing-`*` prefixes there. Retry a missing bill ID with title words to include title-only tags.

Read the complete speech with `auparl_get_sitting` before attributing words to the speaker. For the surrounding exchange, request text from the speech ID with `outline: "none"` and follow `next_start`. The text includes speaker and heading context. If the mirror is unavailable or the date is absent, use `auparl_list_reference` topic `sitting_days` for the relevant house and year. Read the day with a paged or full outline to find speech IDs. Speech-summary and text continuations are independent.

### Trace a recorded vote

Search `auparl_search_divisions` by the debate heading or bill. A resolved member adds vote status to every matching division without narrowing the search. Keep the member when broadening an empty search. To retrieve the member’s voting record, use `vote: ["aye", "no"]` with their PHID or person ID. Add `"paired"` to include recorded pairings. A pair is recorded separately. `did_not_vote` means service is established for that house and date and the member is unlisted, which includes a presiding officer who cast no vote. `not_a_member` means the selected service did not cover that division. A term selector narrows the service and votes checked to that term's effective window (same-house transition days belong to the later-starting term, isolating cross-house terms).

On a known date, use `auparl_get_sitting` to find division IDs even without the mirror. Open the division with `auparl_get_division`. To group votes by region, use the sitting-date state and House electorate on each named voter and both people in each pair. A senator has no electorate. Leave unknown seats unresolved even if a current member card shows one. The source term ID can predate the seat record.

A compact result with `voters_included: false` omits the lists. Read it again with voters included before drawing conclusions about individuals. Party tallies count named ayes and noes and exclude pairs. Follow the preceding speech ID through `auparl_get_sitting` for debate context. Treat the closing paragraph supplied by the division as context and verify any proposed quotation of the formal question against the parliamentary record.

### Compare a voting record with a party

To find votes against a member’s own party majority, use their PHID with `party_vote: "against"` in `auparl_search_divisions`. To follow an Independent’s votes relative to the Greens, add `majority_party: "Greens"`. Remove both comparison fields together to recover the underlying record.

For a rate, run `with` and `against` with identical filters and use the sum of their totals as the number of comparable votes. If both totals are zero, there is no rate to report. Check that coverage stayed consistent. The strict majority counts each other named aye/no voter in the comparison party once, excluding the member across all their terms. Use affiliations on the sitting date. Independents and unknown affiliations never form comparison groups. Ties, pairs and missing majorities match neither side. Published tallies still include the selected voter. Free votes count, so describe a difference from the majority without inferring party instructions.

### Check who held office on a date

For “Who held the health portfolio?”, search `auparl_search_members` with an appointment title such as `Minister for Health` or complete role and portfolio words, plus `office_date`. Distinguish ministry from shadow ministry. Two ministry associations can cover a handover date. If a notice flags a gap, the appointment covers the date but the displayed ministry is unconfirmed. Read `auparl_get_member` for the full history.

To identify the seat and party on that day, also set `service_date` to the same Canberra date. Read `on_date`, since card fields show the latest party and current or latest service. The two dates filter independently. Both holders can appear on a seat transition day, and a person with two matching service records gets the later-starting one. Keep missing affiliations unknown. Without `service_date`, a parliament filter uses election-to-election service, substituting opening dates where needed. Check dated party history in `auparl_get_member` before reporting a historical affiliation.
