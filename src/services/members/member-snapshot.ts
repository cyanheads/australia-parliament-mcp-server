/** @fileoverview Indexed, request-consistent member queries and dated attribution. */
import { validationError } from '@cyanheads/mcp-ts-core/errors';
import { canberraDate } from '../canberra-date.js';
import { COVERAGE_START, DateSchema } from '../hansard/types.js';
import { fold, openAustraliaParty } from './handbook.js';
import {
  type MemberData,
  type MemberHistory,
  type MemberHouse,
  type MemberSearch,
  type MemberSearchRow,
  memberCardSchema,
  memberIdSchema,
  type PartyAtDate,
  type PersonIdentity,
  type SeatTerm,
} from './member-types.js';
import { shortOpenAustraliaId } from './open-australia.js';
import { parliamentBounds } from './parliament-bounds.js';

const commonPartyNames = new Map([
  [1, 'Labor'],
  [4, 'Liberal'],
  [7, 'Greens'],
  [45, 'Nationals'],
]);
const ambiguousPartyNames = new Set(['country liberal party', 'clp']);
const titles = new Set([
  'senator',
  'mr',
  'mrs',
  'ms',
  'miss',
  'dr',
  'prof',
  'professor',
  'rev',
  'reverend',
  'sir',
  'dame',
  'the',
  'rt',
  'right',
  'hon',
  'honourable',
  'mp',
  'mhr',
]);
type Service = MemberHistory['service'][number];
type Appointment = MemberHistory['ministries'][number];
type PartyFilter = { names: string[] } | { error: ReturnType<typeof validationError> };
const yearOnly = /^\d{4}$/u;
const yearAndMonth = /^\d{4}-(0[1-9]|1[0-2])$/u;

/** Effective date bounds for a seat term after partitioning same-house transition days. */
export interface SeatTermWindow {
  readonly exclusive: boolean;
  readonly from: string | null;
  readonly until: string | null;
}

/** Query scope for a seat-term selector, pairing its effective window with sibling same-house terms. */
export interface SeatTermScope {
  readonly house: MemberHouse;
  readonly id: string;
  readonly otherSameHouseTermIds: readonly string[];
  readonly window: SeatTermWindow;
}

/** Check whether a sitting date falls inside a seat term's effective window. */
export function coversSeatTermWindow(window: SeatTermWindow, date: string): boolean {
  if (!window.from || date < window.from) return false;
  if (window.until === null) return true;
  return window.exclusive ? date < window.until : date <= window.until;
}

function tokens(value: string): string[] {
  return fold(value).match(/[\p{L}\p{N}]+/gu) ?? [];
}

function electorateKey(folded: string): string {
  return folded.replace(/[-' ]/gu, '');
}

function covers(period: { from: string | null; until: string | null }, date: string): boolean {
  return !!period.from && period.from <= date && (!period.until || period.until >= date);
}

function nextDay(date: string): string {
  const day = new Date(`${date}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() + 1);
  return day.toISOString().slice(0, 10);
}

function effectiveParty(member: MemberHistory | undefined, date: string) {
  return member?.party_service.find((entry) => covers(entry, date));
}

function currentService(member: MemberHistory) {
  return member.service.find((entry) => entry.until === null);
}

function latestStart(from: string | null) {
  if (!from) return;
  return yearOnly.test(from)
    ? `${from}-12-31`
    : yearAndMonth.test(from)
      ? lastDayOfMonth(from)
      : DateSchema.safeParse(from).data;
}

/** A day in a partial boundary period is only certain at its latest possible start or earliest end. */
function coversAppointment(from: string | null, until: string | null, date: string) {
  const start = latestStart(from);
  if (!start || date < start) return false;
  if (until === null) return true;
  const earliestEnd = yearOnly.test(until)
    ? `${until}-01-01`
    : yearAndMonth.test(until)
      ? `${until}-01`
      : DateSchema.safeParse(until).data;
  return earliestEnd !== undefined && date <= earliestEnd;
}

function ministryCovers(row: Appointment, date: string) {
  return coversAppointment(row.ministry_from, row.ministry_until, date);
}

/** Preserve all overlapping ministries and keep a source association even across a gap. */
function datedMinistries(rows: Appointment[], date: string) {
  if (rows.length < 2) return rows;
  const groups = Map.groupBy(rows, ({ role, preposition, portfolio, from, until }) =>
    JSON.stringify([role, preposition, portfolio, from, until]),
  );
  const selected = new Set<Appointment>();
  for (const group of groups.values()) {
    const active = group.filter((row) => ministryCovers(row, date));
    if (active.length) {
      for (const row of active) selected.add(row);
      continue;
    }
    const ordered = group
      .map((row) => ({ row, start: latestStart(row.ministry_from) }))
      .sort((a, b) => (a.start ?? '').localeCompare(b.start ?? ''));
    const fallback =
      ordered.findLast(({ start }) => start && start <= date) ??
      ordered.find(({ start }) => start) ??
      ordered[0];
    if (fallback) selected.add(fallback.row);
  }
  return rows.filter((row) => selected.has(row));
}

/** Only returned cards can trigger notices, even when later pages have ministry gaps. */
export function ministryGapNotices(rows: MemberSearchRow[], date: string): string[] {
  const gaps = rows.flatMap((card) =>
    [...(card.ministries ?? []), ...(card.shadow_ministries ?? [])]
      .filter((row) => !ministryCovers(row, date))
      .map(
        (row) =>
          `${card.name} (${[row.role, row.preposition, row.portfolio].filter(Boolean).join(' ')})`,
      ),
  );
  return gaps.length
    ? [
        `The following appointments cover ${date}, but their ministry on that day is unconfirmed. A recorded association is shown for ${gaps.join('; ')}.`,
      ]
    : [];
}

function lastDayOfMonth(month: string): string {
  const end = new Date(`${month}-01T00:00:00Z`);
  end.setUTCMonth(end.getUTCMonth() + 1, 0);
  return end.toISOString().slice(0, 10);
}

function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

/** A single validated member snapshot with stable identities across a request. */
export class MemberSnapshot {
  readonly fetched_at: string;
  readonly upstream_refresh: MemberData['upstream_refresh'];
  readonly references: MemberData['references'];
  readonly terms: readonly SeatTerm[];
  readonly notices: readonly string[];
  readonly #byId = new Map<string, MemberHistory>();
  readonly #byTerm = new Map<string, SeatTerm>();
  readonly #termScopes = new Map<string, SeatTermScope>();
  readonly #byNameToken = new Map<string, Set<MemberHistory>>();
  readonly #byJoinedName = new Map<string, Set<MemberHistory>>();
  readonly #members: readonly MemberHistory[];
  readonly #sourceParties: MemberData['references']['parties'];
  readonly #parties = new Map<string, Set<string>>();
  readonly #electorates = new Set<string>();
  readonly #occupiedElectorates = new Set<string>();
  readonly #electorateAliases = new Map<string, string | null>();

  constructor(data: MemberData, notices: string[] = []) {
    this.fetched_at = data.fetched_at;
    this.#sourceParties = freeze(data.references.parties);
    this.references = freeze({
      ...data.references,
      parties: this.#sourceParties.map((party) => {
        const aliases = party.aliases.filter((alias) => !ambiguousPartyNames.has(fold(alias)));
        const common = commonPartyNames.get(party.id);
        if (common && !aliases.includes(common)) aliases.push(common);
        const { name, abbreviation } = party;
        for (const value of [name, abbreviation, ...aliases]) {
          if (!value) continue;
          const key = fold(value);
          const names = this.#parties.get(key) ?? new Set();
          names.add(fold(name));
          this.#parties.set(key, names);
        }
        return { ...party, aliases };
      }),
    });
    this.upstream_refresh = freeze(data.upstream_refresh);
    for (const { name } of this.references.electorates) {
      const exact = fold(name);
      if (this.#electorates.has(exact)) continue;
      this.#electorates.add(exact);
      const key = electorateKey(exact);
      this.#electorateAliases.set(key, this.#electorateAliases.has(key) ? null : exact);
    }
    this.notices = Object.freeze(notices);
    this.#members = Object.freeze(
      [...data.members].sort(
        (a, b) =>
          fold(a.family_name).localeCompare(fold(b.family_name)) ||
          fold(a.given_name).localeCompare(fold(b.given_name)) ||
          (a.phid ?? a.person_id ?? '').localeCompare(b.phid ?? b.person_id ?? ''),
      ),
    );
    this.terms = Object.freeze(this.#members.flatMap((member) => member.seat_terms));
    for (const member of this.#members) {
      freeze(member);
      if (
        member.sitting_now &&
        member.electorate &&
        currentService(member)?.house === 'representatives'
      ) {
        this.#occupiedElectorates.add(member.electorate);
      }
      for (const id of [
        member.phid,
        member.person_id,
        ...member.seat_terms.map((term) => term.id),
      ]) {
        if (!id) continue;
        const key = fold(id);
        if (this.#byId.has(key)) throw new Error('Duplicate member identity in snapshot');
        this.#byId.set(key, member);
      }
      for (const term of member.seat_terms) this.#byTerm.set(term.id, term);
      for (const house of ['representatives', 'senate'] as const) {
        const houseTerms = member.seat_terms.filter((term) => term.house === house);
        if (!houseTerms.length) continue;
        const dated = houseTerms
          .filter((term): term is SeatTerm & { from: string } => term.from !== null)
          .sort(
            (a, b) =>
              a.from.localeCompare(b.from) ||
              (a.until ?? '9999-12-31').localeCompare(b.until ?? '9999-12-31') ||
              a.id.localeCompare(b.id),
          );
        const windows = new Map<string, SeatTermWindow>();
        for (const [index, term] of dated.entries()) {
          const until = term.until ?? (!member.sitting_now ? member.until : null);
          const next = dated[index + 1];
          const exclusive = until !== null && next?.from === until;
          windows.set(term.id, Object.freeze({ from: term.from, until, exclusive }));
        }
        for (const term of houseTerms) {
          const window =
            windows.get(term.id) ?? Object.freeze({ from: null, until: null, exclusive: false });
          this.#termScopes.set(
            term.id,
            Object.freeze({
              id: term.id,
              house,
              window,
              otherSameHouseTermIds: Object.freeze(
                houseTerms.filter((other) => other.id !== term.id).map((other) => other.id),
              ),
            }),
          );
        }
      }
      for (const { party } of member.party_service) {
        const name = fold(party);
        if (name && !this.#parties.has(name)) this.#parties.set(name, new Set([name]));
      }
      const indexName = (index: Map<string, Set<MemberHistory>>, token: string) => {
        const bucket = index.get(token) ?? new Set();
        bucket.add(member);
        index.set(token, bucket);
      };
      for (const token of tokens(member.name)) indexName(this.#byNameToken, token);
      for (const part of [member.given_name, member.family_name, member.preferred_name]) {
        if (!part) continue;
        const words = tokens(part);
        for (const token of words) indexName(this.#byNameToken, token);
        if (words.length > 1) indexName(this.#byJoinedName, words.join(''));
      }
    }
    Object.freeze(this);
  }

  #named(name: string, archiveOnly = false) {
    let historical = false;
    const match = (words: string[], joined: boolean) => {
      const [first, ...rest] = words;
      if (!first) return [];
      const pool = new Set(this.#byNameToken.get(first));
      if (joined) for (const member of this.#byJoinedName.get(first) ?? []) pool.add(member);
      return [...pool].filter((member) => {
        if (
          !rest.every(
            (word) =>
              this.#byNameToken.get(word)?.has(member) ||
              (joined && this.#byJoinedName.get(word)?.has(member)),
          )
        )
          return false;
        if (!archiveOnly || !member.until || member.until >= COVERAGE_START) return true;
        historical = true;
        return false;
      });
    };
    const lookup = (words: string[]) => {
      const literal = match(words, false);
      return literal.length || !words.some((word) => this.#byJoinedName.has(word))
        ? literal
        : match(words, true);
    };
    const words = [...new Set(tokens(name))];
    let matches = lookup(words);
    if (!matches.length && words.some((word) => titles.has(word))) {
      matches = lookup(words.filter((word) => !titles.has(word)));
    }
    return { matches, historical };
  }

  /** Exact IDs bypass archive scope. A historical-only name returns null, an unknown selector undefined. */
  resolveMember(selector: string): PersonIdentity | null | undefined {
    const key = shortOpenAustraliaId(fold(selector));
    const exact = this.#byId.get(key);
    if (exact) return this.#identity(exact, this.#byTerm.has(key) ? key : null);
    if (key.includes('/') || /^\d+$/.test(key)) return undefined;
    const { matches, historical } = this.#named(selector, true);
    if (!matches.length) return historical ? null : undefined;
    // A fallback can otherwise silently replace a historical name with a different person.
    const [match] = matches;
    if (
      matches.length > 1 ||
      (match && historical && !this.#named(selector).matches.includes(match))
    ) {
      const candidates = matches.map((member) => this.#identity(member, null));
      const choices = matches.map(({ name, phid, person_id }) => {
        const ids = [phid, person_id].filter(Boolean).join(', ');
        return ids ? `${name} (${ids})` : name;
      });
      throw validationError(
        matches.length > 1
          ? `More than one member matches that name. Candidates: ${choices.join('; ')}.`
          : `The closest matches left Parliament before the archive began. Check auparl_search_members for their IDs. The archive search would select a different person: ${choices[0]}.`,
        {
          reason: 'ambiguous_member',
          candidates,
          ...(matches.length === 1 && {
            recovery: {
              hint: 'Verify the intended person in auparl_search_members, then retry with their PHID or prefixed OpenAustralia person ID.',
            },
          }),
        },
      );
    }
    return match && this.#identity(match, null);
  }

  #identity(member: MemberHistory, term_id: string | null, sourceName?: string): PersonIdentity {
    return {
      phid: member.phid,
      person_id: member.person_id,
      term_id,
      name: sourceName ?? member.name,
    };
  }

  /** Resolve an archive term while keeping an independently known source name or term ID. */
  identityForTerm(id: string | null | undefined, sourceName?: string | null): PersonIdentity {
    const key = id ? shortOpenAustraliaId(fold(id)) : '';
    const termId = /^(?:member|lord)\/[1-9]\d*$/.test(key) ? key : null;
    const member = termId ? this.#byId.get(termId) : undefined;
    return member
      ? this.#identity(member, termId, sourceName ?? undefined)
      : { phid: null, person_id: null, term_id: termId, name: sourceName ?? null };
  }

  /** Return a full history for an exact PHID, person ID or seat-term ID. */
  history(selector: string): MemberHistory | undefined {
    return this.#byId.get(shortOpenAustraliaId(fold(memberIdSchema.parse(selector))));
  }

  /** Resolve a caller's selector while preserving historical exact alias unions. */
  partyFilter(query: string): PartyFilter {
    const key = fold(query);
    if (ambiguousPartyNames.has(key)) {
      return {
        error: validationError(
          'Country Liberal Party is ambiguous in the Handbook. Its members can sit in different federal party rooms, and a federal party-room record does not identify CLP affiliation.',
          { reason: 'ambiguous_party' },
        ),
      };
    }
    const names = this.#parties.get(key);
    return names
      ? { names: [...names] }
      : {
          error: validationError(
            'The party selector does not match a supported name or abbreviation.',
            {
              reason: 'unknown_party',
            },
          ),
        };
  }

  /** Check an exact postcode-map seat name independently of the caller's search filters. */
  hasSittingMember(electorate: string): boolean {
    return this.#occupiedElectorates.has(electorate);
  }

  /** Filter member cards, matching related house, state, electorate and parliament on one service record. */
  search(input: MemberSearch): MemberSearchRow[] {
    const names = input.name === undefined ? undefined : new Set(this.#named(input.name).matches);
    const party = input.party === undefined ? undefined : this.partyFilter(input.party);
    if (party && 'error' in party) throw party.error;
    const parties = party && new Set(party.names);
    const office = input.office === undefined ? undefined : tokens(input.office);
    if (office?.length === 0) {
      throw validationError('The office selector must contain at least one word.', {
        reason: 'invalid_office',
      });
    }
    let stateKey: string | undefined;
    if (input.state !== undefined) {
      const query = fold(input.state);
      const state = this.references.states.find(
        ({ name, abbreviation }) =>
          fold(name) === query || fold(abbreviation) === query.replaceAll('.', ''),
      );
      if (!state) {
        throw validationError(
          'The state selector does not identify a supported state or territory.',
          {
            reason: 'unknown_state',
          },
        );
      }
      stateKey = fold(state.name);
    }
    let electorate: string | undefined;
    let electorateAlias: string | undefined;
    if (input.electorate !== undefined) {
      const query = fold(input.electorate);
      const key = electorateKey(query);
      const canonical = this.#electorateAliases.get(key);
      if (this.#electorates.has(query)) electorate = query;
      else if (canonical) electorate = canonical;
      else {
        throw validationError('The electorate selector does not identify a supported electorate.', {
          reason: 'unknown_electorate',
        });
      }
      if (canonical) electorateAlias = key;
    }
    const needsService =
      input.house !== undefined ||
      input.state !== undefined ||
      input.electorate !== undefined ||
      input.parliament !== undefined ||
      input.service_date !== undefined;
    const matchesService = (entry: Service) => {
      const entryElectorate = fold(entry.electorate);
      return (
        (input.house === undefined || input.house === entry.house) &&
        (stateKey === undefined || stateKey === fold(entry.state)) &&
        (electorate === undefined ||
          electorate === entryElectorate ||
          electorateAlias === electorateKey(entryElectorate)) &&
        (input.parliament === undefined || entry.parliaments.includes(input.parliament)) &&
        (input.service_date === undefined || covers(entry, input.service_date))
      );
    };
    const index = this.references.parliaments.findIndex(
      ({ number }) => number === input.parliament,
    );
    const parliament = this.references.parliaments[index];
    if (input.parliament !== undefined && !parliament) {
      throw validationError('The parliament selector does not identify a supported parliament.', {
        reason: 'unknown_parliament',
      });
    }
    const bounds =
      parliament && parliamentBounds(parliament, this.references.parliaments[index + 1]);
    const currentOnly =
      Boolean(input.sitting_now) &&
      input.parliament === undefined &&
      input.service_date === undefined;
    const partyDate = currentOnly && parties ? canberraDate.format(new Date()) : undefined;
    const matchesOffice =
      office &&
      ((appointment: Appointment) => {
        if (
          input.office_date &&
          !coversAppointment(appointment.from, appointment.until, input.office_date)
        )
          return false;
        const roleWords = tokens(appointment.role);
        const portfolioWords = tokens(appointment.portfolio ?? '');
        if (office.every((word) => roleWords.includes(word) || portfolioWords.includes(word))) {
          return true;
        }
        if (!appointment.preposition) return false;
        const prepWords = tokens(appointment.preposition);
        if (!prepWords.length || !portfolioWords.length) return false;
        let rolePrefixLen = 0;
        while (rolePrefixLen < office.length) {
          const word = office[rolePrefixLen];
          if (word === undefined || !roleWords.includes(word)) break;
          rolePrefixLen++;
        }
        let portfolioSuffixStart = office.length;
        while (portfolioSuffixStart > 0) {
          const word = office[portfolioSuffixStart - 1];
          if (word === undefined || !portfolioWords.includes(word)) break;
          portfolioSuffixStart--;
        }
        const minIndex = Math.max(1, portfolioSuffixStart - prepWords.length);
        const maxIndex = Math.min(rolePrefixLen, office.length - prepWords.length - 1);
        for (let i = minIndex; i <= maxIndex; i++) {
          if (prepWords.every((word, offset) => office[i + offset] === word)) {
            return true;
          }
        }
        return false;
      });
    const rows: MemberSearchRow[] = [];
    for (const member of this.#members) {
      if (names && !names.has(member)) continue;
      if (input.sitting_now !== undefined && input.sitting_now !== member.sitting_now) continue;
      let onDate: MemberSearchRow['on_date'];
      if (input.service_date) {
        for (const service of member.service) {
          if (!matchesService(service)) continue;
          const { house, state, electorate, from, until } = service;
          if (onDate?.from && (!from || onDate.from >= from)) continue;
          const affiliation = member.handbook_available
            ? effectiveParty(member, input.service_date)
            : this.#termParty(member, service);
          const party = affiliation?.party ?? null;
          if (parties && !parties.has(fold(party))) continue;
          onDate = {
            house,
            state,
            electorate,
            from,
            until,
            party,
            abbreviation: affiliation?.abbreviation ?? null,
          };
        }
        if (!onDate) continue;
      } else if (!needsService && !partyDate) {
        if (parties && !parties.has(fold(member.party))) continue;
      } else {
        const current = currentOnly ? currentService(member) : undefined;
        const service = currentOnly ? (current ? [current] : []) : member.service;
        if (
          !service.some(
            (entry) =>
              matchesService(entry) &&
              (!parties || this.#matchesDatedParty(member, entry, parties, bounds, partyDate)),
          )
        )
          continue;
      }
      const ministries = matchesOffice && member.ministries.filter(matchesOffice);
      const shadow = matchesOffice && member.shadow_ministries.filter(matchesOffice);
      if (matchesOffice && !ministries?.length && !shadow?.length) continue;
      const card: MemberSearchRow = memberCardSchema.parse(member);
      if (onDate) card.on_date = onDate;
      if (ministries && shadow) {
        card.ministries = input.office_date
          ? datedMinistries(ministries, input.office_date)
          : ministries;
        card.shadow_ministries = input.office_date
          ? datedMinistries(shadow, input.office_date)
          : shadow;
      }
      rows.push(card);
    }
    return rows;
  }

  #termParty(member: MemberHistory, service: Service) {
    const term = member.seat_terms.find(
      (entry) =>
        entry.house === service.house &&
        entry.from === service.from &&
        entry.until === service.until &&
        entry.state === service.state &&
        entry.electorate === service.electorate,
    );
    const party = openAustraliaParty(term?.party, this.#sourceParties);
    return party && { party: party.name, abbreviation: party.abbreviation };
  }

  #matchesDatedParty(
    member: MemberHistory,
    service: Service,
    parties: Set<string>,
    bounds: ReturnType<typeof parliamentBounds> | undefined,
    date: string | undefined,
  ): boolean {
    if (!service.from) return false;
    const start =
      date ?? (bounds?.start && bounds.start > service.from ? bounds.start : service.from);
    const until = date ?? service.until ?? member.until;
    const inScope = (candidate: string) =>
      candidate >= start &&
      covers(service, candidate) &&
      (!until || candidate <= until) &&
      (!bounds?.endExclusive || candidate < bounds.endExclusive) &&
      (candidate !== service.until || candidate !== bounds?.start || service.from === candidate);
    if (!member.handbook_available) {
      return inScope(start) && parties.has(fold(this.#termParty(member, service)?.party));
    }
    const matchesAt = (candidate: string) =>
      inScope(candidate) && parties.has(fold(effectiveParty(member, candidate)?.party));
    if (matchesAt(start)) return true;
    if (date) return false;
    // A different affiliation can take precedence at a start or resume after an overlapping end.
    return member.party_service.some(
      ({ from, until: end }) =>
        (!!from && matchesAt(from)) || (!!end && end < '9999-12-31' && matchesAt(nextDay(end))),
    );
  }

  #lookup(identity: PersonIdentity): MemberHistory | undefined {
    const key = identity.term_id ?? identity.person_id ?? identity.phid;
    return key ? this.#byId.get(shortOpenAustraliaId(fold(key))) : undefined;
  }

  /** Resolve the official party at the date and report an OA office code independently. */
  partyAtDate(identity: PersonIdentity, date: string): PartyAtDate {
    const member = this.#lookup(identity);
    const term = member?.seat_terms.find(
      (entry) => (!identity.term_id || entry.id === identity.term_id) && covers(entry, date),
    );
    const official = effectiveParty(member, date);
    const fallback = !member?.handbook_available
      ? openAustraliaParty(term?.party, this.#sourceParties)
      : undefined;
    return {
      party: official?.party ?? fallback?.name ?? null,
      abbreviation: official?.abbreviation ?? fallback?.abbreviation ?? null,
      office_code: term?.office_code ?? null,
    };
  }

  /** Return a seat term's effective window and the person's other terms in the same house. */
  seatTermScope(termId: string): SeatTermScope | undefined {
    return this.#termScopes.get(shortOpenAustraliaId(fold(termId)));
  }

  /** Check archive seat service. Null means the person's archive terms are unavailable. */
  serviceAtDate(identity: PersonIdentity, house: MemberHouse, date: string): boolean | null {
    const member = this.#lookup(identity);
    if (!member?.seat_terms.length) return null;
    return member.seat_terms.some((term) => {
      if (term.house !== house || (identity.term_id && identity.term_id !== term.id)) return false;
      const scope = this.#termScopes.get(term.id);
      return scope !== undefined && coversSeatTermWindow(scope.window, date);
    });
  }
}
