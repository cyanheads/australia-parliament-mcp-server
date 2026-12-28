<div align="center">
  <h1>@cyanheads/australia-parliament-mcp-server</h1>
  <p><b>Read and search Australian federal Hansard and recorded votes, and look up parliamentarians via MCP. STDIO or Streamable HTTP.</b></p>
  <div>5 live tools · 2 optional mirror tools · 1 <a href="./skills/australia-parliament-guide/SKILL.md">research guide</a></div>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.3.3-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/australia-parliament-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.6.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/australia-parliament-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/australia-parliament-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.5.0%2B-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/australia-parliament-mcp-server/releases/latest/download/australia-parliament-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22australia-parliament-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Faustralia-parliament-mcp-server%22%5D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

<div align="center">

**Public Hosted Server:** [https://australia-parliament.caseyjhand.com/mcp](https://australia-parliament.caseyjhand.com/mcp)

</div>

---

## Overview

Australian federal Hansard and recorded votes (divisions) from 7 February 2006, read from the OpenAustralia bulk archive, alongside the official service histories of federal parliamentarians from the Parliamentary Handbook. Read a sitting day or a division by date or ID, find members by name, party, or seat, and, with the optional local mirror, search speeches and divisions across sitting days. Runs as a stdio process, a local Streamable HTTP server, or the public hosted endpoint above, with no API key.

### Tools

| Tool | Description |
|:---|:---|
| `auparl_search_speeches` | Search speeches across sitting days by text, speaker, party, bill, heading, or date (mirror only) |
| `auparl_get_sitting` | Read a sitting day's outline of headings, speeches, divisions, and bill tags, with a page of complete speeches |
| `auparl_search_divisions` | Search divisions by date, bill, or heading and compare a member’s votes with a party majority (mirror only) |
| `auparl_get_division` | Read a division's named ayes, noes, and pairs with party tallies |
| `auparl_search_members` | Find current MPs by postcode or search federal parliamentarians by name, service, party, or ministerial and shadow appointments |
| `auparl_get_member` | Read the service, party, office, ministry, and seat histories of up to 25 parliamentarians |
| `auparl_list_reference` | Look up sitting dates, source coverage, accepted values, search syntax, and ID formats |

## Capability reference

### `auparl_search_speeches` <sub>tool</sub>

- `query` accepts stemmed words, quoted words or phrases and trailing-`*` prefixes for unstemmed matches (including under `NOT`), uppercase `AND`, binary `NOT`, and uppercase `OR` (lowest precedence; `NEAR` and `-term` are rejected); pasted typographic quotes, apostrophes, dashes and repeated spaces normalize to ASCII. Omit `query` to browse by filters: `house`, `from` / `until`, `speaker` (name, PHID, or prefixed OpenAustralia ID), `party` (as of the sitting date), `venue`, `heading` (whole words or trailing-`*` prefixes), `bill` (ParlInfo ID or whole title words / trailing-`*` prefixes), `talk_type`. Set `query_scope: "text"` (requires `query`) to match `query` and `NOT` exclusions against spoken speech body only rather than `all` (text, headings, and speaker name), keeping `heading` and `speaker` filters independent. Interjections are left out unless `talk_type` asks for them
- Each row holds a verbatim excerpt marked by `excerpt` (`match` or `opening`), `cut_start`, and `cut_end`, or the whole speech with `include_full_text: true`. `order` is `newest` (default) or `relevance`, which needs a `query`
- Up to 100 rows per page (default 25) with an exact `total` and `next_offset`

---

### `auparl_get_sitting` <sub>tool</sub>

- Select by `house` and `date`, or by `speech_id` alone. The default outline includes headings grouped by venue, divisions, bills, proof status, the day URL, and a total speech count. Use `outline: "page"` to browse speech summaries with `outline_offset` and `outline_limit` (default 25, up to 100). Continue at `next_outline_offset`, or use `outline: "full"` for every speech summary. For text alone, use `outline: "none"` with `include_text: true`. The day URL and proof status accompany the text.
- `include_text: true` adds complete speeches as Markdown with `speaker_name`, `speaker_kind`, `talk_type`, `time`, `major_heading`, and `minor_heading` metadata in every outline mode (including `outline: "none"`), up to 100 per page (default 10), from `start` (a position or speech ID, defaulting to the selected speech); continue with `next_start`
- `found: false` comes with `before` / `after` (the nearest sitting dates) for a non-sitting date, or a notice naming the latest published date when the archive has yet to list the requested day. A stale `speech_id` can be recovered by browsing the current outline

---

### `auparl_search_divisions` <sub>tool</sub>

- Filters: `house`, `from` / `until`, `bill` (ParlInfo ID or whole title words / trailing-`*` prefixes), `heading` (whole words or trailing-`*` prefixes). Newest first, up to 100 rows per page (default 25) with an exact `total` and `next_offset`. Pass a result’s `id` to `auparl_get_division` as `division_id` for the named lists
- A resolved `member` (name, PHID, or prefixed OpenAustralia ID) adds `member_vote` to each row without filtering it. With `member`, use `vote: ["aye", "no"]` for recorded votes or add `"paired"` for pairings. Other statuses are `did_not_vote`, `not_a_member`, or null if service is uncertain
- `party_vote: "with"` or `"against"` requires `member` and compares their aye or no with the strict majority of other named aye/no voters in their party that day. Set `majority_party` with `party_vote` to compare against another party

---

### `auparl_get_division` <sub>tool</sub>

- Select by `house`, `date`, and `number`, or by `division_id` alone
- Named `ayes`, `noes`, and `pairs` include IDs, party, `state` and House `electorate` on the sitting date where known. Senators have null electorates. `party_tallies` count listed ayes and noes separately from reported `aye_count`, `no_count` and teller counts. Pairs have no side
- Set `include_voters: false` for counts, tallies, headings, `bills` and `preceding_question` (the previous speech’s closing paragraph) with `preceding_speech_id`. A found division then has empty voter lists, `voters_included: false` and an omission notice
- `found: false` lists the day's `division_numbers`, or gives `before` / `after` for a non-sitting date

---

### `auparl_search_members` <sub>tool</sub>

- Search by `name`, `house`, `party`, `state`, `electorate`, `parliament`, `service_date` (Canberra `YYYY-MM-DD`), or `sitting_now`. With `service_date`, read `on_date` for the matching seat, service dates and dated affiliation. Top-level party, electorate and state always describe the latest records
- `postcode` takes four digits as text (e.g. `"0800"`) and finds sitting House members across all mapped seats. A street address decides split postcodes. Omit `service_date`, `parliament`, `house: "senate"` and `sitting_now: false`
- `office` accepts full or partial titles such as `Minister for Health` or complete role and portfolio words. Add `office_date` to match appointments and ministry associations on that day. A notice flags unconfirmed associations. Pages contain up to 100 members (default 25) with an exact `total` and `next_offset`

---

### `auparl_get_member` <sub>tool</sub>

- Supply PHIDs (`00AOU`, including all-digit PHIDs) or OpenAustralia `person/`, `member/`, and `lord/` IDs. The first 25 are answered in order. Resubmit `deferred_ids` for the rest. An `invalid_id` error identifies every malformed entry by its zero-based position, including deferred entries.
- Each result is `found: true` with `member` (service, dated party, positions, ministries and shadow ministries, OpenAustralia seat terms) or `found: false`. With a ready mirror, `activity` adds speech and recorded-vote counts with first and last dates; pairs don't count as votes. If a member has no linked OpenAustralia seat terms yet (`seat_terms: []`) and service overlapping loaded Hansard coverage, `activity` is `null` with a missing-link notice rather than zero counts

---

### `auparl_list_reference` <sub>tool</sub>

- `topic`: `houses`, `parliaments`, `parties`, `electorates`, `states`, `sitting_days` (requires `house` and `year`), `talk_types`, `search_syntax`, `id_formats`, or `coverage`
- `coverage` reports the latest source and loaded dates per house, mirror readiness, Handbook freshness, and the count of days with an unknown venue split. Each `failed_days` entry names the last sync problem. Check `loaded` to see whether the transcript is readable and `venue_known` for its House venue split.

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

Parliament-specific:

- Hansard and vote lists come from the [OpenAustralia bulk archive](https://data.openaustralia.org.au/), member histories from the [Parliamentary Handbook OData API](https://handbookapi.aph.gov.au/api/), and seat terms from [OpenAustralia's membership files](https://data.openaustralia.org.au/members/). None needs a key
- Optional SQLite mirror with FTS5 search (`AUPARL_MIRROR_ENABLED`, `AUPARL_MIRROR_PATH`), imported out of band with `mirror init` and refreshed daily at 03:15 UTC by an HTTP server. Without it, the speech and division searches are not registered
- Speech and division searches share two workers with member activity lookups. Up to eight reads wait in arrival order for up to 10 seconds of the 30-second read deadline. Retry `mirror_busy` after a short wait. Member lookups return `activity: null` and a notice when busy or timed out
- Speech and division IDs are house-qualified (`representatives/2026-11-26.3.3`). Member IDs are bare PHIDs or OpenAustralia `person/` IDs (every term), `member/` or `lord/` IDs (one seat term, which narrows a search to that term)
- Name searches try complete words in any order, including preferred names, then joined spellings (`HansonYoung`), then retry without common titles. Speech and division searches exclude people known to have left before 7 February 2006. Exact IDs and member searches bypass this restriction. If several people match or a fallback would replace a closer historical match, `ambiguous_member` asks for a `phid` or `person_id`. Check `auparl_search_members` for historical IDs
- Party comparisons count each other person once. Pairs, ties and missing majorities match neither side. Independents and unknown affiliations never form comparison groups. Free votes count, so a difference alone cannot establish a breach of party instructions
- `auparl_list_reference` lists parties, states, electorates and parliaments. Labor, Liberal, Greens and Nationals resolve to their modern parties. Country Liberal Party returns `ambiguous_party` because federal party-room records cannot establish CLP membership
- Dates are Canberra calendar days. The archive usually posts a sitting the next morning, and proof Hansard or a later reparse can change text and shift positional IDs
- Coverage is federal House and Senate proceedings, the Federation Chamber (formerly the Main Committee) included. Some House days can't be split by venue: their `venue` is null and venue filters skip them. Bill text and progress, pre-2006 Hansard, committees and Estimates, questions on notice, and petition text are out of scope

Agent-friendly output:

- Provenance: every result carries `attribution` (sources, licenses, XML conversion); Hansard results add the ParlInfo day `url` and a `proof` flag, and excerpts mark their cuts with `cut_start` / `cut_end`
- Recoverable misses: `found: false` returns the nearest sitting dates, the day's `division_numbers`, or the current outline, and `notices` explain coverage gaps, cached copies, and paging
- Every speech and division search page includes `indexed_through` for both houses, regardless of filters. A null date means no sitting loaded for that house. Check `coverage` for earlier gaps. Notices date retained copies of live sittings, member records and postcode data independently
- Dated attribution: speakers and voters resolve to PHIDs and OpenAustralia IDs with their party on the sitting date; an affiliation that can't be established stays null, in its own tally row
- Batch lookups: `auparl_get_member` returns a `found` row per input ID and hands back the overflow in `deferred_ids`

## Getting started

Connect to the hosted instance, no install:

```sh
claude mcp add --transport http australia-parliament-mcp-server https://australia-parliament.caseyjhand.com/mcp
```

Or run it locally:

```sh
claude mcp add australia-parliament-mcp-server -- npx -y @cyanheads/australia-parliament-mcp-server
```

For other clients, add this to the MCP config file:

```json
{
  "mcpServers": {
    "australia-parliament-mcp-server": {
      "command": "npx",
      "args": ["-y", "@cyanheads/australia-parliament-mcp-server"]
    }
  }
}
```

The two search tools need the [Hansard mirror](#hansard-mirror). For Docker or a source build, see [Running the server](#running-the-server).

## Configuration

| Variable | Description | Default |
|:---|:---|:---|
| `AUPARL_MIRROR_ENABLED` | Set `true` to register the two search tools and add `activity` counts to `auparl_get_member`. Run `mirror init` with the same settings first. | `false` |
| `AUPARL_MIRROR_PATH` | Writable SQLite file for the mirror. Required when the mirror is enabled; use the same absolute path for the `mirror` commands and the server. | none |
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_HTTP_HOST` | HTTP bind address. | `127.0.0.1` |
| `MCP_HTTP_PORT` | HTTP server port. | `3010` |
| `MCP_SESSION_MODE` | HTTP session mode: `stateless`, `stateful`, or `auto`. | `stateless` |
| `MCP_AUTH_MODE` | Authentication: `none`, `jwt`, or `oauth`. | `none` |
| `MCP_LOG_LEVEL` | Log level (`debug`, `info`, `warning`, `error`, etc.). | `info` |
| `LOGS_DIR` | Directory for log files (Node.js only). | `<app-root>/logs` |
| `OTEL_ENABLED` | Enable [OpenTelemetry](https://github.com/cyanheads/mcp-ts-core/tree/main/docs/telemetry). | `false` |
| `MCP_USAGE_REPORTING` | **Off unless set to `true`.** Opt in to a daily summary of tool-call counts, failure types, and latency, sent to the server's author. Never includes argument values, results, or error messages. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |

See [`.env.example`](./.env.example) for every server setting and the common framework overrides.

### Usage reports

Usage reports (telemetry) are **off by default**. Nothing is sent unless you set `MCP_USAGE_REPORTING=true`, and `DO_NOT_TRACK` is respected: any value other than `0`, `false`, `no`, or `off` keeps reports off.

When on, the server sends a summary to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown: tool-call counts, failure types, latency, the server and runtime versions, OS, and CPU architecture. It identifies the install only by a keyed hash of a random ID and never includes argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

## Running the server

### Local development

Requires [Bun v1.5.0](https://bun.sh/) or higher (or Node.js v24+).

- **Clone and install**:

  ```sh
  git clone https://github.com/cyanheads/australia-parliament-mcp-server.git
  cd australia-parliament-mcp-server && bun install
  cp .env.example .env   # optional: set the mirror variables here
  ```

- **Build and run the production version**:

  ```sh
  # One-time build
  bun run rebuild

  # Run the built server
  bun run start:http
  # or
  bun run start:stdio
  ```

- **Run checks and tests**:
  ```sh
  bun run devcheck  # Lints, formats, type-checks, and more
  bun run test      # Runs the test suite
  ```

### Docker

```sh
docker run --rm -p 127.0.0.1:3010:3010 ghcr.io/cyanheads/australia-parliament-mcp-server:latest
```

The image defaults to HTTP transport, stateless session mode, and logs to `/var/log/australia-parliament-mcp-server`. To run it over stdio from an MCP client, use `"command": "docker"` with `"args": ["run", "-i", "--rm", "-e", "MCP_TRANSPORT_TYPE=stdio", "ghcr.io/cyanheads/australia-parliament-mcp-server:latest"]`. To build locally, `docker build -t australia-parliament-mcp-server .`; OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them.

### Hansard mirror

The two search tools and the `activity` counts in `auparl_get_member` read a local SQLite copy of the archive. The Claude Desktop bundle runs without it, so use npm or Docker for the mirror. The first import takes about an hour, needs 12 GiB free on the mirror volume, and picks up where it stopped if interrupted. Run it in its own process:

```sh
export AUPARL_MIRROR_ENABLED=true
export AUPARL_MIRROR_PATH="$HOME/.local/share/auparl/hansard.sqlite"
npx -y @cyanheads/australia-parliament-mcp-server mirror init
npx -y @cyanheads/australia-parliament-mcp-server mirror verify
```

Then give the server the same two variables: an `env` entry in the client config, `-e` flags on `claude mcp add`, or the Claude Code plugin's settings. Codex forwards them from the shell it starts in. An HTTP server refreshes the mirror daily at 03:15 UTC; under stdio, run `mirror refresh` yourself. A failed refresh keeps the last good copy, `mirror verify` checks SQLite integrity and each active FTS5 index (reporting per-index `'rebuild'` repair commands on corruption), and `auparl_list_reference` with `topic: "coverage"` shows the latest available and loaded dates and any failed days.

On startup, a mirror-enabled server indexes the locally stored words for quoted and prefix searches. An interrupted build resumes at the next startup. Allow about 550 MiB of additional space for an existing mirror through November 2026. Searches remain available while it builds.

After a parser upgrade, the next `mirror refresh` fetches and reparses older sittings even if their source files have not changed. Allow time for a full archive pass.

For Docker, mount a persistent volume the container's `bun` user can write, and use the same volume and path for the import and the server:

```sh
docker run --rm --mount source=auparl-data,target=/usr/src/app/.mirror \
  -e AUPARL_MIRROR_ENABLED=true -e AUPARL_MIRROR_PATH=/usr/src/app/.mirror/hansard.sqlite \
  ghcr.io/cyanheads/australia-parliament-mcp-server:latest bun dist/index.js mirror init

docker run --rm -p 127.0.0.1:3010:3010 --mount source=auparl-data,target=/usr/src/app/.mirror \
  -e AUPARL_MIRROR_ENABLED=true -e AUPARL_MIRROR_PATH=/usr/src/app/.mirror/hansard.sqlite \
  ghcr.io/cyanheads/australia-parliament-mcp-server:latest
```

## Project structure

| Directory | Purpose |
|:---|:---|
| `src/index.ts` | `createApp()` entry point: tool registration, the mirror gate on the two search tools, and the `mirror` CLI. |
| `src/mcp-server/tools` | Tool definitions (`*.tool.ts`), plus the shared sitting selector, paging fields, and attribution. |
| `src/services/hansard` | OpenAustralia day files: fetch, XML parsing, the House venue split, and Markdown rendering. |
| `src/services/members` | Handbook snapshot, OpenAustralia seat terms and identity crosswalk, plus a separate daily map loaded only for postcode searches. |
| `src/services/mirror` | SQLite mirror: import, FTS5 index, and the search queries. |
| `src/services/mirror-lifecycle.ts` | Mirror settings, the `mirror init` / `refresh` / `verify` commands, and the daily HTTP refresh. |
| `tests/` | Unit and integration tests, mirroring the `src/` structure. |

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) for development guidelines and [`docs/design.md`](./docs/design.md) for the source and data contracts. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Register tools in the `createApp()` `tools` array in `src/index.ts`; mirror-backed tools go behind its `disabledTool()` gate
- Hansard results carry `attribution` and the ParlInfo day URL, and reproduce parliamentary wording verbatim
- Wrap external API calls: validate raw → normalize to domain type → return output schema; never fabricate missing fields

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

## License

This project is licensed under the Apache 2.0 License. See the [LICENSE](./LICENSE) file for details.

That license covers the server code. Hansard and other parliamentary material in results is Commonwealth of Australia material: the [Parliament of Australia copyright notice](https://www.aph.gov.au/Help/Disclaimer_Privacy_Copyright) specifies CC BY-NC-ND 4.0, and [OpenAustralia's licensing notice](https://www.openaustralia.org.au/api/) cites CC BY-NC-ND 3.0 for parliamentary material and CC BY-SA 2.5 for its own member lists. The Handbook API's service document states no separate license. Each result's `attribution` field names its sources and licenses.

Postcode lookups use [OpenAustralia’s electorate map](https://raw.githubusercontent.com/openaustralia/openaustralia-parser/main/data/postcodes.csv). [Australian Electoral Commission](https://www.aec.gov.au/footer/Copyright.htm) © Commonwealth of Australia 2017 (CC BY 4.0).
