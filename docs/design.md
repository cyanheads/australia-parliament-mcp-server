# australia-parliament-mcp-server design

## MCP surface

| Tool | Operation | Availability |
| --- | --- | --- |
| `auparl_search_speeches` | Find federal Hansard speeches and read the matching text | Ready mirror |
| `auparl_get_sitting` | Read a sitting outline or the exchange around a speech | Live or mirror |
| `auparl_search_divisions` | Find divisions and optionally track one parliamentarian's votes | Ready mirror |
| `auparl_get_division` | Read the vote lists, pairs, party tallies and preceding question | Live or mirror |
| `auparl_search_members` | Find historical and current parliamentarians | Handbook snapshot |
| `auparl_get_member` | Read official service histories and OpenAustralia seat terms in a batch | Handbook snapshot |
| `auparl_list_reference` | Discover supported values, source dates and coverage | Topic dependent |

All seven tools are read-only, idempotent and open-world. Tools cover discovery and retrieval. Cross-division analysis such as party cohesion can build on division data in a later release.

## Sources and coverage

The tools support research into what was said, who said it and how parliamentarians voted. The [Parliamentary Handbook OData API](https://handbookapi.aph.gov.au/api/) supplies official member history across all federal parliaments. The [OpenAustralia bulk archive](https://data.openaustralia.org.au/) supplies parsed House and Senate Hansard and vote lists from 2006-02-07. It generally publishes the next morning around 09:05 Canberra time. Recent proof text and historical reparses can change.

Both sources are keyless. OpenAustralia's keyed API lacks parliamentary vote lists and permits only one debate selector per call. The bulk archive has no search service, so full-corpus filtering uses a local mirror. The server links to ParlInfo day and bill pages without fetching them. Bill tags identify related proceedings. Bill text and progress, pre-2006 Hansard, committee and Estimates evidence, questions on notice, and petition text are outside coverage. Committee membership is also excluded because the Handbook's committee-member records are keyed by committee, and member-specific committee service returned no records in the source check.

Use the [House](https://data.openaustralia.org.au/scrapedxml/representatives_debates/) and [Senate](https://data.openaustralia.org.au/scrapedxml/senate_debates/) `scrapedxml` listings and their `<date>.xml` files for parsed Hansard. The live read and sync use these same fixed directory paths. The [House `origxml` directory](https://data.openaustralia.org.au/origxml/representatives_debates/) supplies the independent venue source. The [member archive](https://data.openaustralia.org.au/members/) supplies the membership XML files.

## Shared contracts

Validate all input with Zod and parse source and stored JSON at their boundaries. Use Canberra calendar dates (`YYYY-MM-DD`, validated as real dates), inclusive `from`/`until` filters, and ISO timestamps for refresh metadata. A House or Senate date independently identifies a `SittingKey`. House values are `representatives` and `senate`. House venues are `chamber` and `federation_chamber`, with null for an unresolved split. The Senate is a separate house and has null venue. Speech and division positions are typed by operation and returned as `<house>/<date>.<n>.<m>`; full `uk.org.publicwhip/debate/…` and `uk.org.publicwhip/lords/…` forms normalize to that shape. Bare positional suffixes are ambiguous across houses. Positional IDs may move or disappear after a reparse.

Member lookups accept bare PHIDs (including all-digit values), `person/<N>`, `member/<N>` or `lord/<N>`, and those OpenAustralia forms with the full `uk.org.publicwhip/` prefix. A person ID joins every seat term. A member or lord ID denotes one term, including where a party change created a new ID. Get-member looks up the person behind a term. Search filters using that term ID are term-specific. Person and PHID selectors span terms.

| Model | Fields and semantics |
| --- | --- |
| `SittingDay` | House, date, source day URL, `proof: boolean \| null`, ordered major/minor headings, ordered speeches and divisions, distinct bill tags in source order, and whether the House venue split is known. |
| `Heading` | Source ID, title, level, parent major heading if present, document position, venue and bill tags. |
| `Speech` | Canonical ID, document position, venue, major/minor headings, source time, speaker name and kind, raw seat-term ID, talk type, source word count, bill tags, full Markdown and an indexed text projection with source-span mapping for excerpts. |
| `Division` | Canonical ID, document position, number, time, headings, bill tags, reported aye/no and teller counts, pair count, ordered aye and no voters, ordered pairs of two participants, and preceding speech ID and final nonempty paragraph where present. |
| `BillTag` | Published title, nullable source ID and nullable URL to the specific ParlInfo bill. Deduplicate title-only tags by case-folded title and identified tags by case-folded ID. Title search covers both forms. |
| `PersonIdentity` | PHID, OpenAustralia person ID, optional seat-term ID and source name. Retain known IDs when another ID is absent. |
| `SeatTerm` | Seat-term ID, person ID, house, electorate or state, party or presiding office code, dates and source start/end reasons. Treat `9999-12-31` as open. |
| `PartyAtDate` | Canonical Handbook party name/abbreviation when known, and null when attribution cannot be established. Presiding office is its own field. Unattributed votes remain visible in a null-party tally. |

Handlers return explicit output schemas, including presence flags and notices. `content[]` and `structuredContent` expose the same data, links, text, pagination and notices. Preserve multiline values and use link rendering for URLs. Enclose quoted material in a clearly attributed source block and use lossless serialization where Markdown markup would change the data.

## Tool contracts

The three search tools take a nonnegative integer `offset` (default 0) and positive integer `limit` (default 25, clamped to 100 with a notice). They return rows, exact filtered `total`, and `next_offset` or null. Count and rows share the same database transaction or in-memory snapshot. Pages have deterministic tie-breakers and may shift if a later call crosses a refresh. An empty page beyond the last row reports its offset and actual total. Missing records and zero hits are successful responses with actionable notices.

### `auparl_search_speeches`

Accept optional `query` (default browse), `house`, `venue`, `from`, `until`, `speaker` (ID or name), `party`, `heading` (words), `bill` (ID or title words), `talk_type`, `order` (`newest` default or `relevance` with a query), `include_full_text` (default false) and page inputs. A venue filter implies the House and explicitly conflicts with `house: senate`. Exclude interjections by default. Party means the date of the speech. Normalize text filters case-insensitively. Bill IDs match exactly after folding case, and every word in a title query must match the same bill. A matching speaker name resolves to one person or returns an ambiguity error with candidates and available IDs.

Return speech ID, house, venue, date, time, headings, speaker name, `speaker_kind` (`member`, `collective`, `none`), PHID and OpenAustralia IDs, dated party, talk type, word count, `proof`, day URL, and either one contiguous excerpt with cut markers or the complete speech. Use FTS5 with the porter tokenizer over text, headings and speaker name, and stable document order within a sitting. Find the first matching body span using FTS token offsets recovered through highlighting and the text projection. Bound excerpts by word and formatting boundaries, preserve source words and mark cut edges. If the hit is limited to heading or speaker, label the excerpt as opening context. For date-only browsing, use opening context.

Empty results explain dates outside coverage, unresolved speaker names (call `auparl_search_members`), and unproductive bill IDs (retry with title words). When venue filters exclude unknown House days, report the number of such indexed days in the requested range.

### `auparl_get_sitting`

Select a sitting by `{ house, date }` or `{ speech_id }`. Every outline carries proof status, the day URL, headings grouped by venue, divisions and bill tags. An unresolved split has one group. The default `headings` mode leaves `outline.speeches` empty. `outline: "page"` returns summaries in document order using `outline_offset`, `outline_limit` (default 25, maximum 100) and `next_outline_offset`. `outline: "full"` returns every summary with speaker, dated party, headings and bill information. `totalCount` counts all speeches in every mode. For verbatim text, set `include_text` and page independently with `start`, `limit` (default 10, maximum 100) and `next_start`. Text starts at the selected speech by default. Compact JSON in the text surface preserves the structured result and its source links.

Return `found: false` with the coverage start for an earlier date, nearest before/after dates in the selected house for a confirmed non-sitting date, or the current outline for a stale speech ID, including a stale `start` ID from the requested sitting. A `start` ID from another sitting is invalid. A numeric `start` at or beyond the speech count returns an empty text page with `next_start: null`. `start` and `limit` apply only when `include_text` is true.

### `auparl_search_divisions`

Accept `house`, `from`, `until`, `bill`, `heading`, `member` (ID or name), and page inputs. A member adds a vote status to each matching division. Return canonical ID, house, date, number, time, headings, bills, aye/no and teller counts, pair count, dated party tallies, `proof` and day URL, newest first with source order as the same-day tie-breaker.

Membership in an aye/no list yields `aye`/`no`; membership of a pair yields `paired`. For unlisted members, return `did_not_vote` when their service covers that house and date and `not_a_member` outside service. The former includes a Speaker who casts no vote. If service cannot be established because the source lacks the history, return null with a notice. Match historic voters through person identity unless the selector specifies one seat term. Count only recorded aye/no list entries in party tallies, including presiding officers in their own party. Preserve source total and teller counts separately. Empty results route unresolved names to `auparl_search_members` and unproductive bill IDs to title words.

### `auparl_get_division`

Accept exactly one of `{ house, date, number }` (positive integer) or `{ division_id }`. Return `found` and the division summary with each aye and no list and each ordered pair, including participant names, PHIDs, OpenAustralia IDs and dated party. Pairs have two members and no side. Return the preceding speech's final nonempty paragraph verbatim, labeled as an excerpt, and that speech's ID. The parser may have included the presiding officer's words within the preceding speaker's record. If the sitting has no matching division, return `found: false` and its division numbers. Reuse the sitting lookup's coverage and nearest-date result for a date with no file.

### `auparl_search_members`

Match every name word against given, family, preferred or display names. House, state, electorate and parliament restrictions must match the same service record. A dated party filter intersects that record with dated affiliation and the parliament’s election-to-election window (opening dates substitute for missing election dates). Current-service searches without a parliament use the current Canberra date. Party alone uses the latest party, which also appears on the returned card. Retain historical names and abbreviations, including shared abbreviations. Resolve modern common names and direct unrecognized or ambiguous selectors to the parties reference.

`office` matches complete words across the role and portfolio of a single appointment. `office_date` requires `office` and a valid Canberra date. An appointment must cover that day at its published precision. Return matching `ministries` and `shadow_ministries` on the card. Apply the filters before calculating totals and paging. An ordinary member search keeps the original card shape. Rows retain family-name ordering, member identifiers, dated service summary and membership status.

### `auparl_get_member`

Accept nonempty `ids` of member identifiers. Identify every malformed ID by its zero-based position before loading the member sources. Validate every ID and process the first 25 in input order, retaining duplicates. Return remaining inputs in `deferred_ids` with a notice. Each result echoes its input and gives `found`. An unknown valid ID points to `auparl_search_members`. A person known only to OpenAustralia can return seat terms with an unavailable Handbook record.

Return names, birth and death, dated party and electorate/state service, parliaments represented, parliamentary positions, ministries and shadow ministries (role, portfolio, ministry, dates), occupations and qualifications, and all OpenAustralia seat terms with term ID, house, seat/state, party or office code, dates and reasons. A ready mirror adds counts and first/last dates for speeches and divisions voted in since 2006-02-07. Counts use distinct recorded aye/no divisions and exclude pairs. Report unavailable statistics explicitly if the mirror is enabled and still initializing.

### `auparl_list_reference`

Require a `topic` from the table. Require `house` and `year` for `sitting_days` only.

| Topic | Result |
| --- | --- |
| `houses` | House chamber, Federation Chamber (historically Main Committee) and Senate. |
| `parliaments` | Number, election, opening and dissolution. |
| `parties` | Handbook names and abbreviations, supported search aliases and separate presiding office codes. |
| `electorates` | Name, state, established and ceased dates. |
| `states` | Names and abbreviations, including territories. |
| `sitting_days` | Dates from the requested house's listing for the year. |
| `talk_types` | Speech, continuation and interjection, with default search behavior. |
| `search_syntax` | Words, phrases, OR, suffix prefix-matching, precedence and examples. |
| `id_formats` | PHID, prefixed OpenAustralia IDs, house-qualified speech/division IDs and case-insensitive bill IDs (e.g. `r7554`, `s1498`). |
| `coverage` | Coverage start and exclusions, source and loaded dates by house, mirror readiness, last sync, unknown House venue count and Handbook freshness. Each `failed_days` entry gives the sync failure reason, current document availability (`loaded`), and venue resolution (`venue_known`, null for Senate or an unloaded sitting). Mirror-specific fields are null when unavailable. |

## Validation and recovery

Use inline framework error contracts with stable reasons and recovery hints. Pass through cancellation. No tool echoes raw upstream responses or stack traces. The table lists the shipped contracts; each tool's `errors[]` declaration is authoritative.

| Reason | Code | Tools | Applies when | Recovery hint |
| --- | --- | --- | --- | --- |
| `invalid_query` | ValidationError | `auparl_search_speeches` | Malformed text expression, or relevance without text | “Inspect auparl_list_reference topic search_syntax and revise the query.” |
| `invalid_venue` | ValidationError | `auparl_search_speeches` | Senate paired with a House venue | “Use representatives or omit the house for a venue search.” |
| `invalid_id` | ValidationError | `auparl_get_sitting` | Conflicting selectors or a malformed ID | “See auparl_list_reference topic id_formats and provide one selector.” |
| `invalid_id` | ValidationError | `auparl_get_division` | Incomplete, malformed or mixed division selector | “Use house, date and number together, or send only a division_id from the auparl_get_sitting outline.” |
| `invalid_id` | ValidationError | `auparl_get_member` | An input is neither a PHID nor a prefixed OpenAustralia ID | “Inspect topic id_formats in auparl_list_reference and retry.” |
| `invalid_start` | ValidationError | `auparl_get_sitting` | Malformed text cursor, a cursor from another sitting, or `start`/`limit` without `include_text` | “Enable include_text to use start or limit, and use a speech ID from this sitting or a zero-based position.” |
| `invalid_outline_paging` | ValidationError | `auparl_get_sitting` | Outline page options without page mode | Set `outline` to `page`. |
| `unknown_party`, `ambiguous_party` | ValidationError | `auparl_search_members`, `auparl_search_speeches` | Unknown selector or CLP affiliation | Choose a supported federal party from the parties reference. |
| `office_date_without_office`, `invalid_office`, `invalid_date` | ValidationError | `auparl_search_members` | A date without an office, an office without words, or an invalid date | Supply complete office words and a valid calendar date. |
| `invalid_date` | ValidationError | `auparl_get_sitting`, `auparl_get_division` | Not a calendar date | “Use a real date in YYYY-MM-DD form.” |
| `invalid_date` | ValidationError | `auparl_search_speeches`, `auparl_search_divisions` | Invalid date or reversed range | “Use YYYY-MM-DD dates with from on or before until.” |
| `invalid_reference_filter` | ValidationError | `auparl_list_reference` | `sitting_days` without `house` and `year`, or either selector with another topic | “Supply missing selectors for sitting_days or remove unexpected selectors for other topics.” The handler's hint names the missing or unexpected selector. |
| `ambiguous_member` | ValidationError | `auparl_search_speeches`, `auparl_search_divisions` | A name matches multiple parliamentarians | “Select one candidate PHID or prefixed OpenAustralia person ID.” |
| `mirror_disabled` | ServiceUnavailable | `auparl_search_speeches` | The handler runs without a mirror; the `disabledTool()` gate normally keeps the tool unregistered | “Use auparl_list_reference with topic sitting_days, then retrieve a date with auparl_get_sitting.” |
| `mirror_disabled` | ServiceUnavailable | `auparl_search_divisions` | As above | “List dates with auparl_list_reference topic sitting_days, then use auparl_get_sitting to find division IDs.” |
| `mirror_initializing` | ServiceUnavailable | `auparl_search_speeches` | The initial load has not finished | “Inspect coverage with auparl_list_reference or retrieve a known date with auparl_get_sitting.” |
| `mirror_initializing` | ServiceUnavailable | `auparl_search_divisions` | The initial load has not finished | “Inspect coverage with auparl_list_reference or find division IDs by date with auparl_get_sitting.” |
| `mirror_busy` | ServiceUnavailable, retryable | `auparl_search_speeches`, `auparl_search_divisions` | Other reads occupy the mirror, or an update holds a SQLite lock | “Wait briefly, then retry the same search.” |
| `mirror_timeout` | Timeout, retryable | `auparl_search_speeches`, `auparl_search_divisions` | The search exceeds its execution deadline | “Try a narrower date range or retry after current reads finish.” |
| `upstream_unavailable` | ServiceUnavailable | All except `auparl_list_reference` | A required source is unavailable and no usable snapshot exists | “Retry later or inspect coverage with auparl_list_reference.” |
| `upstream_unavailable` | ServiceUnavailable | `auparl_list_reference` | The requested source could not be read | “Retry the reference lookup when its source is available.” |
| `upstream_format` | ServiceUnavailable | All seven | A source changed shape and no usable snapshot exists | “Report the changed source format to the server operator.” |

Disabled searches register via `disabledTool()` with the `AUPARL_MIRROR_ENABLED=true` hint. Recovery in that mode routes to live get tools and reference topics. When no eligible day is cached, distinguish an actual upstream 404 verified against the selected house's listing from transport errors and a listed file that is transiently absent. A cached day or member snapshot can survive a failed refresh with a freshness notice. Listings supply nearest dates with null at either open end.

## Parser and day service

Implement a pure `parseSitting(key, parsedXml, origXml?) -> SittingDay`. This service owns source structure and IDs, independent of the member join and SQLite. Read the `<debates>` root and its direct children in document order. Maintain major/minor headings and scope top-level `<bills>` blocks to the current debate heading. Divisions use their own `<bills>` tags, so a division under a new heading keeps its explicit bill. Read reported counts from `divisioncount` attributes, voters from `memberlist` keyed by its `vote` attribute, and pairs from `pairs > pair > member` in source order. Date and ID namespace must agree with the requested house/day. Reject duplicate positional IDs, invalid required fields and malformed documents. Disable external entities, DTD and network resolution. Preserve optional source values as null, including times `unknown` and `00:00:00`, and accept both `HH:mm` and `HH:mm:ss`. Parse `proof="1"` as true, `"0"` as false and absence as null. Distinguish collective `speakerid="unknown"`, unattributed `nospeaker`, and unresolved real seat IDs. For unresolved real speakers preserve the name and return null resolved IDs.

For House venue, fetch the matching `origxml/representatives_debates/<date>.xml`. Use direct debate children of `fedchamb.xscript` or historical `maincomm.xscript`. Verify the corresponding trailers of parsed major headings in order, accounting for cognate titles. Ignore Main Committee procedural children such as `business.start` and `adjournment` that have no corresponding debate. On 2010-02-03 the two Main Committee debates match the trailing Constituency Statements and cognate Appropriation Bill headings. On 2026-11-26 three Federation Chamber debates match the three trailing headings, while the House chamber debate count differs from its parsed heading count. Assign the remainder to the chamber only after the trailing correspondence is established. When a valid official transcript establishes that no second venue sat, assign the House chamber. Missing origxml, incompatible titles/counts, or a division in the proposed Federation Chamber block make the split unknown. House divisions themselves belong to the chamber. Speech times are insufficient to infer the split.

Render paragraphs, inline emphasis (including source italic classes), links, lists, older tables and definition lists to Markdown, omitting empty structural nodes. Preserve wording, paragraph order and meaningful line breaks. Render unsupported structural content losslessly or fail the parse. Accept only safe HTTP(S) source links and keep the original source URLs when valid. Clip only contiguous, verbatim excerpts and mark cut edges. Attribute all Hansard-bearing results to Parliament of Australia and the OpenAustralia Foundation, say the source was converted from XML, include day URLs and identify excerpts. Treat reproduced text as source data. The [APH copyright notice](https://www.aph.gov.au/Help/Disclaimer_Privacy_Copyright) specifies CC BY-NC-ND 4.0, while [OpenAustralia's notice](https://www.openaustralia.org.au/api/) cites 3.0 for parliamentary material and CC BY-SA 2.5 for its own lists. Carry those attributions and licenses, with no APH branding or coat of arms. Keep relay noncommercial and preserve the source words under the [CC BY-NC-ND 4.0 legal code](https://creativecommons.org/licenses/by-nc-nd/4.0/legalcode). The Handbook endpoint publishes no separate terms in its service document, and the crosswalk is read as data and is excluded from install artifacts.

The day service takes one `SittingKey` and an abort signal, prefers an indexed day when the mirror has one, and otherwise fetches its parsed file with origxml on House days. If origxml cannot confirm a split, reuse a verified cached split with a freshness notice when the parsed proceedings match. Serve changed proceedings with unknown venue. Cache recent days (age at most 30 Canberra calendar days) for one hour and older days for 24 hours. Bound in-memory day caching by expiry and coalesce concurrent reads without letting one caller's cancellation abort other callers. Fetch the appropriate directory listing for nearest-day recovery or reference dates, reusing the house's cached listing where fresh.

## Member service and crosswalk

Expose an immutable `MemberSnapshot` with member cards, full histories, reference tables, and indexed lookups by PHID, person ID and seat-term ID. The domain interface supplies `resolveMember(selector)`, `identityForTerm(id)`, `partyAtDate(identity, date)` and `serviceAtDate(identity, house, date)`. Take one snapshot per request so votes, totals and labels agree.

Refresh `individuals`, `ministryrecords`, `shadowministryrecords`, `parties`, `electorates`, `states`, `parliaments` and `endpointservice` daily. Keyless fetch from fixed entity sets, using only verified OData options and property names. Validate `value` envelopes and follow a same-origin validated `@odata.nextLink` if present. Read `endpointservice` as an array and keep its per-entity timestamps as reported, separately from local fetch time. Allow the daily upstream refresh window to complete before the scheduled fetch. Load the full `individuals` collection (~1,900 records, ~7 MB) and search it locally. Parse string booleans explicitly. A key read's empty `value` means the key is absent. Join ministry records by PHID, keeping the full role rows because a ministry ID repeats. Publish the validated snapshot by atomic file replacement in a user-writable cache directory outside the installation, so restarting stdio can reuse it without SQLite. Keep the last good snapshot on failure with a stale-data notice. Coalesce simultaneous refreshes within a process and share the cache with the sync worker. After a failed refresh, calls reuse the verified stale snapshot and its notice for one minute before the next retry.

Read the three OpenAustralia membership files (`people.xml`, `representatives.xml` and `senators.xml`) and [`people.csv`](https://raw.githubusercontent.com/openaustralia/openaustralia-parser/master/data/people.csv) during mirror sync and daily for live-only operation. Person ID is `10000 + person count`; validate against `people.xml` and read the PHID as text. Treat blank and known malformed PHIDs `0` and `14` as absent and keep their OpenAustralia identities. Apply reviewed historical PHID mappings where the CSV omits a link, and correct the documented Dawkins/Brown misassignment. Retain unmatched people on both sides. Join seat terms through the exact ID, never a guessed name. Use case-folded name token lookup for caller queries, returning candidates if more than one person matches. Recognize `SPK`, `PRES`, `DPRES` and `CWM` as office codes. Map alternate OpenAustralia party spellings to canonical Handbook parties, including `ANTI-SOC` to the Anti-Socialist Party (Handbook party ID 17, trimming its abbreviation).

Use dated party entries nested in `PartyParliamentaryService[].SecondaryService`, deduplicating repeated ranges and preferring the later start on a shared change date. The outer rows are parliamentary service periods. Fall back to a mapped OpenAustralia term party when the Handbook lacks the person. Use `InCurrentParliament` for the sitting-now flag and fall back to open terms only for a person missing from the Handbook. Historical `Electorate` and `SenateState` values can both exist for one person, so use service records to establish house and seat. Divisions use OpenAustralia seat-term service, closing a stale open term at the Handbook's `ServiceHistory_End` when the official flag is false. This accounts for resignations that precede an OpenAustralia member-file refresh. When SenateState is missing, use a single corroborated state from overlapping Senate terms. A current Senate service can also use the Handbook state when corroborated by its represented states.

## Mirror and query service

Use framework `defineMirror` and `sqliteMirrorStore` with a primary `sittings` row per house/date. Store the normalized day document as JSON with listed modification value, HTTP validators and venue state. Store version 3 runs three migrations: indexed heading, speech, division, bill and vote (aye, no and paired) lookup tables with the FTS5 index; newest-first sitting and non-interjection speech browse indexes; and nullable bill IDs for title-only tags. Insert/update triggers rebuild child rows from the day JSON using `json_each`, and indexed deletes remove the old rows before replacement. Link FTS5 external-content rows to stable SQLite speech rowids through insert/delete triggers, with porter indexing text, heading and speaker. Index child records by sitting key, term by vote/speech, and case-folded bill ID by parent. Queries join the latest member snapshot for historical party and identity, including a per-connection indexed temporary term/party interval projection for SQL party filtering before pagination. A Handbook correction can affect old speeches or divisions without forcing an XML download. Use bound parameters, fixed column/order expressions and read transactions for count plus page. Compile only plain words (implicit AND), quoted phrases, uppercase OR (between clauses, lower precedence than AND), and trailing `*` on a single word. Escape literals before building FTS5 MATCH, reject dangling OR, unclosed quotes and invalid stars, and rank by BM25 with a consistent date/key/ordinal tie-breaker.

The initial backfill requires 12 GiB free on the mirror volume. Two SQLite samples occupied 107,388,928 bytes for 29 House and Senate sittings and 996,929,536 bytes for 252 sittings. Scaling each sample's bytes per sitting to the 2,318 listed sittings gives about 8–9 GiB for the indexed mirror. The 12 GiB minimum leaves room for archive growth and SQLite's write-ahead log.

The baseline was 2,318 parsed files totaling about 1.73 GiB and 1,265 additional House origxml reads. One request at a time, spaced at least one second apart, takes about an hour before retries. Use descriptive non-browser identification, bounded request and run deadlines, and retry only transient idempotent GET failures with bounded backoff. Never refetch ParlInfo. Origxml files are parsed in memory and discarded.

For each scan, read both parsed listings and compare date-file modification values by inequality. Store listing values separately from HTTP validators because listings use Canberra time and minute resolution. Use conditional GET by ETag for a changed listing when available, or unconditional GET when a changed listing has only a prior Last-Modified. A valid 304 advances the parsed listing marker and reuses the stored parsed day. Read the House origxml listing independently and continue indexing parsed House and Senate days if that listing fails. When the listing is available, refresh a House day's origxml if the parsed day changes, its own listing marker changes, or venue resolution needs to be retried. Keep separate successful origxml markers. If only origxml changes, apply venue resolution to the stored normalized headings and document positions even when parsed Hansard returned 304. Report origxml listing, file and venue resolution failures in coverage. Retain the prior verified venue split when the parsed proceedings match and index changed or new proceedings with unknown venue. A failed parsed read or parse preserves the last valid day document and its successful validators. Never delete a day because a listing omitted it.

Yield one leased framework batch per attempted day. Store the day document, successful-source markers and latest failure status in declared `sittings` columns. A failure batch carries forward the previous document and validators, or writes a row with a null document on first failure. Queries and loaded-day coverage exclude rows without documents. Rebuild child rows and FTS only when the document changes. The primary row, triggers and resume cursor commit together under the stock SQLite lease. Keep the lease enabled and avoid sync writes through `raw()`.

Use an ordered house/date cursor within a run, with a distinct reconciliation phase in the cursor so a resumed scan also checks changed files behind its earlier position. Rebuild candidate sets from the latest listings and persisted per-file markers. Omit the framework checkpoint because no listing timestamp is a valid corpus high-water mark. Use framework readiness after the first complete init scan, with missing/failed days disclosed. Require a completed init before CLI or scheduled refresh can enter the mirror runner, so refresh cannot replace the mode of an interrupted init or establish readiness independently. Later writes and sync failures leave the last committed data readable. Run init out of band and schedule daily refresh only for the HTTP mirror. Run it in a child process so parsing and SQLite writes do not block serving. Skip scheduled runs when another worker holds the lease. Pass cancellation to the worker on shutdown and stop it after a bounded grace period.

## Runtime and packaging

| Surface | Runtime and data |
| --- | --- |
| npm / npx | Ship compiled ESM and compiled mirror init, refresh and verify commands. Node ≥24 uses a direct `better-sqlite3` production dependency compatible with the framework peer range, installed for the running platform. Bun ≥1.4.4 uses `bun:sqlite` through the same framework handle. |
| Docker | Use the Bun image and built-in SQLite on each target architecture. Include compiled lifecycle commands and mount a writable persistent volume for the mirror and WAL. Run initial import separately from startup, using the same volume. |
| Portable MCPB | Ship the Node stdio bundle with mirror disabled. Exclude the corpus, cache and native SQLite addon for cross-platform installation. Include mirror setup instructions for the npm/Docker distribution. |

Use `AUPARL_MIRROR_ENABLED` (strict boolean, default false) and `AUPARL_MIRROR_PATH` (persistent SQLite file path when enabled). No upstream credentials. HTTP can run stateless. Dispatch `mirror init|refresh|verify` from the same compiled entry before starting MCP. From npm, run `npx -y @cyanheads/australia-parliament-mcp-server mirror init` with both variables set, then launch that package without arguments for stdio. In a running Bun container, use `docker exec <container> bun dist/index.js mirror refresh` (or `verify`). To initialize before the HTTP service starts, run `bun dist/index.js mirror init` as the image command with the same environment and mounted data volume. Share configuration, parser and services between lifecycle commands and serving, and initialize the framework stderr logger before a lifecycle command runs. Verify FTS availability, last successful load, known failures and integrity with the verify command.

The portable MCPB manifest starts Node stdio with `AUPARL_MIRROR_ENABLED=false`. Strip the entire `better-sqlite3` package from the staged MCPB dependency tree (including nested copies) and verify that an extracted bundle can use the live tools without opening SQLite. Do not offer a mirror toggle in the bundle. Use the npm or Docker installation for mirror-enabled local use. Exclude stored data and caches from tarballs, bundles and images.

Use `@cyanheads/australia-parliament-mcp-server` for npm, README H1, install commands and badges, and registry package identifiers. Use `io.github.cyanheads/australia-parliament-mcp-server` for package `mcpName` and registry server name. Use `australia-parliament-mcp-server` for display and machine identity, including `createApp` name/title, Docker and MCPB. Use the package's exact description verbatim in the README, manifests and Docker, shorten it to at most 100 characters without the transport suffix for the registry, and retain the package author. The application identity sets name/title, with usage-report opt-in endpoint `https://telemetry.cyanheads.com/v1/reports`.

## Server instructions

The `instructions` string passed to `createApp()` in `src/index.ts` is the source of truth. It routes name resolution through `auparl_search_members`, Hansard and division reads through the two get tools, and coverage, syntax and ID forms through `auparl_list_reference`, and it flags mutable proof text and positional IDs.

## Implementation order

1. Agree on the shared domain models, selector normalization, pagination and errors. Add environment setup and the reference tool's static topics.
2. Implement the pure parser and day fetch service, the Handbook/crosswalk member snapshot, and SQLite ingestion/query in independent modules. The parser returns unenriched day records, the member service resolves identities and dated parties, and the mirror depends on their interfaces. Exercise each with representative source fixtures before wiring tools.
3. Connect live gets, mirrored searches, member tools and dynamic reference topics. Verify result parity across MCP surfaces and across live and mirrored reads. Exercise historical Main Committee, proof rewrites and stale IDs, Senate pairs, and presiding office attribution, then smoke-test npm, Bun Docker, and the extracted default MCPB.
