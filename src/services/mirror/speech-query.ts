/** Compile the supported Hansard search grammar and recover verbatim excerpts. */
import { validationError } from '@cyanheads/mcp-ts-core/errors';
import type { Speech } from '../hansard/types.js';

const wordPattern = /^[\p{L}\p{N}\p{M}]+(?:['’‐-][\p{L}\p{N}\p{M}]+)*\*?$/u;
const prefixStemPattern = /^[\p{L}\p{N}\p{M}]+$/u;
const alphaNumericPattern = /[\p{L}\p{N}]/u;
const whitespacePattern = /\s/u;

function invalidQuery(
  message = 'Use words, quoted phrases, uppercase AND, binary NOT, uppercase OR between clauses, or a trailing word wildcard.',
  hint?: string,
): never {
  throw validationError(message, {
    reason: 'invalid_query',
    ...(hint ? { recovery: { hint } } : {}),
  });
}

function wrapGroup(expression: string): string {
  return expression.includes(' ') ? `(${expression})` : expression;
}

/** Fields searched by a speech text query. */
export type SpeechQueryScope = 'all' | 'text';

/** Combine a positive FTS5 expression with an optional OR-joined exclusion list. */
export function excludeMatch(positive: string, excluded: string): string {
  if (!excluded) return positive;
  return `${wrapGroup(positive)} NOT ${wrapGroup(excluded)}`;
}

/** Combine one or more clause-level FTS5 expressions with lowest-precedence OR. */
export function joinClauses(clauses: string[]): string {
  const [first] = clauses;
  if (clauses.length === 1 && first !== undefined) return first;
  return clauses
    .map((clause) =>
      clause.includes(' AND ') || clause.includes(' NOT ') || clause.includes(' OR ')
        ? `(${clause})`
        : clause,
    )
    .join(' OR ');
}

/** Restrict an FTS5 MATCH expression to the speech body column when requested. */
export function scopeMatch(expression: string, scope: SpeechQueryScope = 'all'): string {
  if (!expression || scope !== 'text') return expression;
  return `text : (${expression})`;
}

export interface SpeechClause {
  bare: string;
  bareExcluded: string;
  literal: string;
  literalExcluded: string;
}

export interface CompiledSpeechQuery {
  clauses: SpeechClause[];
  stem: string | null;
}

type Token =
  | { kind: 'op'; op: 'AND' | 'NOT' | 'OR' }
  | { kind: 'phrase'; expression: string }
  | { kind: 'prefix'; expression: string }
  | { kind: 'word'; expression: string };

function tokenize(query: string): Token[] {
  const input = query.trim();
  const tokens: Token[] = [];
  let pos = 0;
  while (pos < input.length) {
    while (pos < input.length && whitespacePattern.test(input.charAt(pos))) pos++;
    if (pos >= input.length) break;
    if (input[pos] === '"') {
      const close = input.indexOf('"', pos + 1);
      if (close === -1) invalidQuery();
      if (close + 1 < input.length && !whitespacePattern.test(input.charAt(close + 1)))
        invalidQuery();
      const text = input.slice(pos + 1, close);
      if (!text || !alphaNumericPattern.test(text) || text.includes('*')) invalidQuery();
      tokens.push({ kind: 'phrase', expression: `"${text}"` });
      pos = close + 1;
      continue;
    }
    const start = pos;
    while (pos < input.length && !whitespacePattern.test(input.charAt(pos))) pos++;
    const raw = input.slice(start, pos);
    if (raw.startsWith('-') && raw.length > 1) {
      invalidQuery(
        'Leading hyphen negation is not supported. Use uppercase NOT after a positive term (for example, housing NOT rent).',
        'Replace -term with uppercase NOT after a positive term (for example, housing NOT rent), or inspect auparl_list_reference topic search_syntax.',
      );
    }
    if (raw === 'NEAR' || raw.startsWith('NEAR(') || raw.startsWith('NEAR/')) {
      invalidQuery(
        'Uppercase NEAR is not supported. Use words, quoted phrases, uppercase AND, binary NOT, uppercase OR between clauses, or a trailing word wildcard.',
        'Remove NEAR and use words, quoted phrases, AND, NOT, or OR (quote "NEAR" to search the word literally).',
      );
    }
    if (raw === 'OR' || raw === 'AND' || raw === 'NOT') {
      tokens.push({ kind: 'op', op: raw });
      continue;
    }
    if (!wordPattern.test(raw)) invalidQuery();
    const prefix = raw.endsWith('*');
    const text = prefix ? raw.slice(0, -1) : raw;
    if (!alphaNumericPattern.test(text) || (prefix && !prefixStemPattern.test(text))) {
      invalidQuery();
    }
    tokens.push({
      kind: prefix ? 'prefix' : 'word',
      expression: `"${text}"${prefix ? '*' : ''}`,
    });
  }
  return tokens;
}

/** Retain literal phrase boundaries, unstemmed prefixes and binary exclusions while compiling any Porter candidate query. */
export function compileSpeechQuery(query: string): CompiledSpeechQuery {
  const tokens = tokenize(query);
  if (!tokens.length) invalidQuery();

  const clauses: SpeechClause[] = [];
  const stemClauses: string[] = [];
  let canStem = true;
  let stemPositive: string[] = [];
  let barePositive: string[] = [];
  let bareExcluded: string[] = [];
  let literalPositive: string[] = [];
  let literalExcluded: string[] = [];
  let pendingAnd = false;
  let pendingNot = false;

  const hasPositive = () => barePositive.length > 0 || literalPositive.length > 0;

  const finishClause = () => {
    if (!hasPositive() || pendingAnd || pendingNot) invalidQuery();
    const bareExcludedExpr = bareExcluded.join(' OR ');
    // Omit literal exclusions (antimonotone under NOT) and prefixes (Porter stemming drops prefix hits) from stem.
    if (stemPositive.length > 0 && canStem) {
      stemClauses.push(excludeMatch(stemPositive.join(' AND '), bareExcludedExpr));
    } else {
      canStem = false;
    }
    clauses.push({
      bare: barePositive.join(' AND '),
      bareExcluded: bareExcludedExpr,
      literal: literalPositive.join(' AND '),
      literalExcluded: literalExcluded.join(' OR '),
    });
    stemPositive = [];
    barePositive = [];
    bareExcluded = [];
    literalPositive = [];
    literalExcluded = [];
    pendingAnd = false;
    pendingNot = false;
  };

  for (const token of tokens) {
    if (token.kind === 'op') {
      if (token.op === 'OR') {
        finishClause();
      } else if (token.op === 'AND') {
        if (!hasPositive() || pendingAnd || pendingNot) invalidQuery();
        pendingAnd = true;
      } else {
        if (!hasPositive() || pendingNot) invalidQuery();
        pendingAnd = false;
        pendingNot = true;
      }
      continue;
    }
    if (pendingNot) {
      if (token.kind === 'word') bareExcluded.push(token.expression);
      else literalExcluded.push(token.expression);
      pendingNot = false;
    } else {
      pendingAnd = false;
      if (token.kind === 'word') {
        barePositive.push(token.expression);
        stemPositive.push(token.expression);
      } else if (token.kind === 'phrase') {
        literalPositive.push(token.expression);
        stemPositive.push(token.expression);
      } else {
        literalPositive.push(token.expression);
      }
    }
  }
  finishClause();
  return { stem: canStem ? joinClauses(stemClauses) : null, clauses };
}

/** Select a contiguous source slice around the first highlighted body occurrence. */
export function speechExcerpt(speech: Speech, match: number) {
  const opening = match < 0;
  const span =
    speech.spans.find(({ text_start, text_end }) => text_start <= match && match < text_end) ??
    speech.spans[0];
  if (!span)
    return { text: speech.markdown, excerpt: 'opening' as const, cut_start: false, cut_end: false };

  let start = span.markdown_start;
  let end = span.markdown_end;
  const markdown = speech.markdown.slice(start, end);
  const plain = speech.text.slice(span.text_start, span.text_end);
  if (markdown === plain) {
    const words = [...plain.matchAll(/\S+/gu)];
    if (words.length > 45) {
      const centered = words.findIndex(
        (word) => word.index + word[0].length > match - span.text_start,
      );
      const first = Math.max(0, Math.min(centered - 15, words.length - 45));
      const lastWord = words[first + 44];
      end = start + (lastWord ? lastWord.index + lastWord[0].length : plain.length);
      start += words[first]?.index ?? 0;
    }
  }
  return {
    text: speech.markdown.slice(start, end),
    excerpt: opening ? ('opening' as const) : ('match' as const),
    cut_start: start > 0,
    cut_end: end < speech.markdown.length,
  };
}
