/** @fileoverview Indexed, request-consistent member queries and dated attribution. */
import { validationError } from '@cyanheads/mcp-ts-core/errors';
import { fold, openAustraliaParty } from './handbook.js';
import {
  type MemberCard,
  type MemberData,
  type MemberHistory,
  type MemberHouse,
  type MemberSearch,
  memberCardSchema,
  memberIdSchema,
  type PartyAtDate,
  type PersonIdentity,
  type SeatTerm,
} from './member-types.js';
import { shortOpenAustraliaId } from './open-australia.js';

function tokens(value: string): string[] {
  return fold(value).match(/[\p{L}\p{N}]+/gu) ?? [];
}

function covers(period: { from: string | null; until: string | null }, date: string): boolean {
  return !!period.from && period.from <= date && (!period.until || period.until >= date);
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
  readonly #byNameToken = new Map<string, Set<MemberHistory>>();
  readonly #members: readonly MemberHistory[];

  constructor(data: MemberData, notices: string[] = []) {
    this.fetched_at = data.fetched_at;
    this.references = freeze(data.references);
    this.upstream_refresh = freeze(data.upstream_refresh);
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
      for (const token of tokens(
        [member.name, member.given_name, member.family_name, member.preferred_name].join(' '),
      )) {
        const bucket = this.#byNameToken.get(token) ?? new Set();
        bucket.add(member);
        this.#byNameToken.set(token, bucket);
      }
    }
    Object.freeze(this);
  }

  #named(name: string): MemberHistory[] {
    const [first, ...rest] = tokens(name);
    if (!first) return [];
    return [...(this.#byNameToken.get(first) ?? [])].filter((member) =>
      rest.every((token) => this.#byNameToken.get(token)?.has(member)),
    );
  }

  /** Look up a single person by exact ID or all supplied name tokens. */
  resolveMember(selector: string): PersonIdentity | undefined {
    const key = shortOpenAustraliaId(fold(selector));
    const exact = this.#byId.get(key);
    if (exact) return this.#identity(exact, this.#byTerm.has(key) ? key : null);
    if (key.includes('/') || /^\d+$/.test(key)) return undefined;
    const matches = this.#named(selector);
    if (matches.length > 1) {
      const candidates = matches.map((member) => this.#identity(member, null));
      const choices = matches.map(({ name, phid, person_id }) => {
        const ids = [phid, person_id].filter(Boolean).join(', ');
        return ids ? `${name} (${ids})` : name;
      });
      throw validationError(
        `More than one member matches that name. Candidates: ${choices.join('; ')}.`,
        { reason: 'ambiguous_member', candidates },
      );
    }
    const [match] = matches;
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

  /** Resolve a party name, abbreviation or OpenAustralia spelling. */
  canonicalParty(query: string): readonly string[] {
    const key = fold(query);
    if (!key) return [];
    return this.references.parties
      .filter((entry) =>
        [entry.name, entry.abbreviation, ...entry.aliases].some((value) => fold(value) === key),
      )
      .map((entry) => entry.name);
  }

  /** Filter member cards, matching related house, state, electorate and parliament on one service record. */
  search(input: MemberSearch): MemberCard[] {
    const names = input.name === undefined ? undefined : new Set(this.#named(input.name));
    const parties =
      input.party === undefined ? undefined : new Set(this.canonicalParty(input.party).map(fold));
    const stateQuery = fold(input.state);
    const state =
      input.state === undefined
        ? undefined
        : this.references.states.find((entry) =>
            [entry.name, entry.abbreviation].some((value) => fold(value) === stateQuery),
          )?.name;
    const stateKey = fold(state);
    const electorate = fold(input.electorate);
    const needsService =
      input.house !== undefined ||
      input.state !== undefined ||
      input.electorate !== undefined ||
      input.parliament !== undefined;
    const matchesService = (entry: MemberHistory['service'][number]) =>
      (input.house === undefined || input.house === entry.house) &&
      (input.state === undefined || (state !== undefined && stateKey === fold(entry.state))) &&
      (input.electorate === undefined || electorate === fold(entry.electorate)) &&
      (input.parliament === undefined || entry.parliaments.includes(input.parliament));
    return this.#members
      .filter((member) => {
        if (names && !names.has(member)) return false;
        if (parties && !parties.has(fold(member.party))) return false;
        if (input.sitting_now !== undefined && input.sitting_now !== member.sitting_now)
          return false;
        if (!needsService) return true;
        if (!input.sitting_now) return member.service.some(matchesService);
        const current = member.service.find((entry) => entry.until === null);
        return current !== undefined && matchesService(current);
      })
      .map((member) => memberCardSchema.parse(member));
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
    const official = member?.party_service.find((entry) => covers(entry, date));
    const fallback = !member?.handbook_available
      ? openAustraliaParty(term?.party, this.references.parties)
      : undefined;
    return {
      party: official?.party ?? fallback?.name ?? null,
      abbreviation: official?.abbreviation ?? fallback?.abbreviation ?? null,
      office_code: term?.office_code ?? null,
    };
  }

  /** Check archive seat service. Null means the person's archive terms are unavailable. */
  serviceAtDate(identity: PersonIdentity, house: MemberHouse, date: string): boolean | null {
    const member = this.#lookup(identity);
    if (!member?.seat_terms.length) return null;
    return member.seat_terms.some((term) => {
      if (term.house !== house || (identity.term_id && identity.term_id !== term.id)) return false;
      const until = term.until ?? (!member.sitting_now ? member.until : null);
      return covers({ from: term.from, until }, date);
    });
  }
}
