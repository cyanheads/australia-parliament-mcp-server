---
name: australia-parliament-guide
description: Use auparl_* to trace what an Australian federal parliamentarian said, how they voted, or which ministry or shadow ministry they held on a date. Check Hansard and mirror coverage before reporting that a speech or vote is missing.
license: Apache-2.0
metadata:
  author: "cyanheads"
  version: "1.4"
---

## Scope

Use these keyless tools for federal House and Senate Hansard and recorded divisions from 7 February 2006, and Parliamentary Handbook member histories across federal parliaments. Use other sources for earlier Hansard, state proceedings, committees and Estimates, questions on notice, petition text, and bill text or progress.

## Identifiers

| What you have | Where to go |
| --- | --- |
| Parliamentarian's name | Use `auparl_search_members` to get a Handbook PHID or OpenAustralia `person/…` ID. Hansard participants may also carry these IDs. A name can resolve to multiple people. |
| OpenAustralia `member/…` or `lord/…` ID | Get it from `auparl_get_member` seat terms or from a speech or named voter. In proceeding searches it selects rows dated inside that term's effective window (same-house transition days belong to the later-starting term `[from, next.from)`; stale open terms close at `member.until` when no longer sitting), including rows tagged under another same-house term of the same person, while keeping source `term_id` values and isolating cross-house terms. Use a PHID or `person/…` to cover all of the person's terms. `auparl_get_member` resolves either kind to the person's history. A bare number is interpreted as a PHID. |
| Speech or division position | Copy the house-qualified ID from the relevant search or sitting outline. Division details can also give the preceding speech ID. Use a speech position with `auparl_get_sitting` and a division position with `auparl_get_division`. |
| Bill or parliament | Get a ParlInfo bill ID from bill tags on proceedings when available. Get parliament numbers and dates from `auparl_list_reference` topic `parliaments`. |

## Gates

- Before drawing a conclusion from an empty indexed search, check `auparl_list_reference` topic `coverage`. Check mirror readiness, the latest source and loaded dates for the relevant house, and any failed days in the requested window. If an affected day was loaded, the indexed copy may still be out of date. Report the coverage limit for dates before the archive starts or beyond the latest listed or loaded sitting.
- For a House venue search, check the notice about excluded days with an unknown venue split. Search without the venue filter to recover candidates from those days, and leave venue unresolved where the source does. The Federation Chamber includes its historical Main Committee name. Senate results have no House venue.
- Before quoting a speech or citing a division, verify the current record against the intended speaker or vote, headings and sitting date. Proof Hansard can change, and a reparse can move a position or leave it pointing to a different record. Recover by house and Canberra sitting date and choose from the current outline. Cite the day URL and identify proof status when known. A null proof flag means edition status is unknown.
- Keep unknown participant identity, affiliation and service explicit. A missing join cannot establish a party, and a null vote status means the available service history could not establish membership for that division. Use affiliations as of the sitting date. When a resolved member has `seat_terms: []` and service overlapping loaded Hansard coverage (from 2006-02-07 through the house's latest loaded sitting), `auparl_get_member` returns `activity: null` with a missing-link notice, and `auparl_search_speeches` (`speaker`) and `auparl_search_divisions` (`member` with `vote`) return empty pages with a missing-link notice rather than establishing zero activity; recover speeches by searching the name in `query` or reading `auparl_get_sitting`, and inspect divisions without `vote` or via `auparl_get_division`. Linked, pre-2006, and post-coverage members keep genuine zero counts with no missing-link notice.

## Workflows

### Find and quote a speech

Resolve the speaker first if there is ambiguity or you need coverage across terms. In `auparl_search_speeches`, use unquoted words for Porter stemming, or quote a word or phrase or use a trailing `*` prefix on a single word (positive or under `NOT`) to match unstemmed tokens, uppercase `AND` (equivalent to whitespace), binary `NOT` after a positive term (`housing NOT rent`; replaces `-term`), and uppercase `OR` between alternatives (lowest precedence; `NEAR` is rejected; quote `"NOT"`, `"AND"`, or `"NEAR"` to search them literally). By default `query_scope` is `"all"` (speech text, headings, and speaker name); pass `query_scope: "text"` (requires `query`) to restrict `query` and `NOT` exclusions to spoken speech text only while keeping `heading` and `speaker` filters independent. `heading` and title-word `bill` filters match whole words or trailing-`*` prefixes; malformed filter syntax returns an empty page with a field-specific syntax notice naming whole-word / trailing-`*` syntax (and ParlInfo bill IDs for `bill`). See `auparl_list_reference` topic `search_syntax` for examples. Select interjections explicitly when they matter. If a bill ID yields no matches, retry with words from the bill title to include title-only tags.

With default `query_scope: "all"`, an opening excerpt may come from a heading or speaker-name match; use `query_scope: "text"` to require matches in spoken speech body. Read the complete speech with `auparl_get_sitting` before attributing query words to the speaker. For the surrounding text, pass its `speech_id`, `include_text: true` and `outline: "none"` — each `texts[]` entry carries `speaker_name`, `speaker_kind`, `talk_type`, `time`, `major_heading` and `minor_heading` alongside `id` and `markdown` without needing an outline pass. Continue with `next_start`. If the mirror is unavailable or a date is missing from the index, use `auparl_list_reference` topic `sitting_days` for the relevant house and year, then read the day with `auparl_get_sitting`. Use the paged or full outline to find speech IDs. Speech-summary and text continuations are independent.

### Trace a recorded vote

Search `auparl_search_divisions` by the debate heading or bill. A member selector adds vote status to each matching division. To retrieve the member’s voting record, use `vote: ["aye", "no"]` with their PHID or person ID. Add `"paired"` to include recorded pairings. A pair is recorded separately. `did_not_vote` means service is established for that house and date and the member is unlisted, which includes a presiding officer who cast no vote. `not_a_member` means the selected service did not cover that division. A term selector narrows the service and votes checked to that term's effective window (same-house transition days belong to the later-starting term, isolating cross-house terms).

On a known date, use `auparl_get_sitting` to find division IDs even without the mirror. Confirm the named lists with `auparl_get_division`, or pass `include_voters: false` when you only need counts, `party_tallies`, headings, `bills`, and `preceding_question`/`preceding_speech_id` (returns empty `ayes`/`noes`/`pairs`, `voters_included: false`, and an omission notice; `voters_included` is omitted when `include_voters` is `true`, and the notice is omitted when `found` is `false`). Party tallies count named ayes and noes and exclude pairs. Follow the preceding speech ID through `auparl_get_sitting` for debate context. Treat the closing paragraph supplied by the division as context and verify any proposed quotation of the formal question against the parliamentary record.

### Check who held office on a date

Use `auparl_search_members` with a published appointment title, a partial title using the appointment's connector (such as `Minister for Health`), or complete role and portfolio words, plus `office_date` (Canberra date) to find matching ministry and shadow ministry appointments. Confirm which kind of appointment matched and inspect the dated record in `auparl_get_member`. Use `service_date` (Canberra date, e.g. a division date) to find who held a seat, house, parliament and dated party affiliation on a specific day without pulling an entire parliament (transition days return both outgoing and incoming holders, and cards still show the latest party). The appointment date constrains the office, while `service_date`, house, seat and parliament selectors constrain parliamentary service; combine `office`/`office_date` and `service_date` independently when a question requires both. A parliament filter without `service_date` uses service from one election to the next, with opening dates where election dates are unavailable. For a historical party question without `service_date`, check the dated affiliation in `auparl_get_member` rather than reading it from a member card.
