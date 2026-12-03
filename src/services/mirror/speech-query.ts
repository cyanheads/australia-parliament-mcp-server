/** Compile the supported Hansard search grammar and recover verbatim excerpts. */
import { validationError } from '@cyanheads/mcp-ts-core/errors';
import type { Speech } from '../hansard/types.js';

function invalidQuery(): never {
  throw validationError(
    'Use words, quoted phrases, uppercase OR between clauses, or a trailing word wildcard.',
    {
      reason: 'invalid_query',
    },
  );
}

export interface SpeechClause {
  bare: string;
  literal: string;
}

export interface CompiledSpeechQuery {
  clauses: SpeechClause[];
  stem: string;
}

/** Retain literal phrase boundaries while compiling the Porter candidate query. */
export function compileSpeechQuery(query: string): CompiledSpeechQuery {
  const clauses: SpeechClause[] = [];
  const stemClauses: string[] = [];
  let stem: string[] = [];
  let bare: string[] = [];
  let literalTerms: string[] = [];
  const finishClause = () => {
    if (!stem.length) invalidQuery();
    stemClauses.push(stem.join(' AND '));
    clauses.push({
      bare: bare.join(' AND '),
      literal: literalTerms.join(' AND '),
    });
    stem = [];
    bare = [];
    literalTerms = [];
  };
  let remaining = query.trim();
  while (remaining) {
    const phrase = /^"([^"]+)"(?=\s|$)/u.exec(remaining);
    const word = /^[\p{L}\p{N}\p{M}]+(?:['’‐-][\p{L}\p{N}\p{M}]+)*\*?(?=\s|$)/u.exec(remaining);
    const token = phrase ?? word;
    if (!token) invalidQuery();
    const literal = token[0];
    remaining = remaining.slice(literal.length).trimStart();
    if (literal === 'OR') {
      finishClause();
    } else if (phrase) {
      const text = phrase[1];
      if (!text || !/[\p{L}\p{N}]/u.test(text) || text.includes('*')) invalidQuery();
      stem.push(`"${text}"`);
      literalTerms.push(`"${text}"`);
    } else {
      const prefix = literal.endsWith('*');
      const text = prefix ? literal.slice(0, -1) : literal;
      if (!/[\p{L}\p{N}]/u.test(text) || (prefix && !/^[\p{L}\p{N}\p{M}]+$/u.test(text)))
        invalidQuery();
      const expression = `"${text}"${prefix ? '*' : ''}`;
      stem.push(expression);
      bare.push(expression);
    }
  }
  finishClause();
  return { stem: stemClauses.join(' OR '), clauses };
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
