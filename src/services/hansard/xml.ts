/** Ordered XML with literal text and no DTD or external resolution. */
import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { XMLParser } from 'fast-xml-parser';
import { SyntaxValidator } from 'fast-xml-validator';
import { z } from 'zod';

export type Element = { tag: string; attributes: Record<string, string>; children: Node[] };
export type Node = Element | string;

const orderedNode = z.array(z.record(z.string(), z.unknown()));
const attributes = z.record(z.string(), z.string());
const textNode = z.string();
const syntax = new SyntaxValidator({ multipleRoots: false });
const parser = new XMLParser({
  preserveOrder: true,
  ignoreAttributes: false,
  attributeNamePrefix: '',
  parseTagValue: false,
  trimValues: false,
  commentPropName: '#comment',
  cdataPropName: '#cdata',
  processEntities: false,
});

const namedReferences = new Map([
  ['amp', '&'],
  ['quot', '"'],
  ['apos', "'"],
  ['lt', '<'],
  ['gt', '>'],
]);

function decodeReferences(text: string): string {
  return text.replace(/&([^;\s<&]*);|&/gu, (_reference, entity: string | undefined) => {
    if (!entity) sourceFormat('The Hansard document contains an invalid XML reference.');
    const named = namedReferences.get(entity);
    if (named) return named;
    const numeric = /^#(?:(\d+)|x([0-9a-f]+))$/i.exec(entity);
    if (!numeric) sourceFormat('The Hansard document contains an undeclared XML entity.');
    const code =
      numeric[1] !== undefined ? Number(numeric[1]) : Number.parseInt(numeric[2] ?? '', 16);
    if (
      code === 9 ||
      code === 10 ||
      code === 13 ||
      (code >= 32 && code <= 0xd7ff) ||
      (code >= 0xe000 && code <= 0xfffd) ||
      (code >= 0x10000 && code <= 0x10ffff)
    )
      return String.fromCodePoint(code);
    sourceFormat('The Hansard document contains an invalid numeric XML reference.');
  });
}

/** Reports an unusable upstream document without embedding source payloads. */
export function sourceFormat(message: string): never {
  throw serviceUnavailable(message, { reason: 'upstream_format', retryable: false });
}

function orderedNodes(value: unknown): Node[] {
  return orderedNode.parse(value).flatMap((node): Node[] => {
    const tag = Object.keys(node).find((key) => key !== ':@');
    if (!tag || tag.startsWith('?') || tag === '#comment') return [];
    if (tag === '#text') return [decodeReferences(textNode.parse(node[tag]))];
    if (tag === '#cdata') {
      return orderedNode.parse(node[tag]).map((text) => textNode.parse(text['#text']));
    }
    return [
      {
        tag,
        attributes:
          node[':@'] === undefined
            ? {}
            : Object.fromEntries(
                Object.entries(attributes.parse(node[':@'])).map(([name, value]) => [
                  name,
                  decodeReferences(value),
                ]),
              ),
        children: orderedNodes(node[tag]),
      },
    ];
  });
}

/** Reads one validated XML document element. */
export function xmlRoot(xml: string, expectedTag: string): Element {
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(xml)) {
    sourceFormat('The Hansard archive returned invalid XML.');
  }
  try {
    syntax.validate(xml);
  } catch (error) {
    // The validator's ESM entry does not export its ValidationError class.
    if (!(error instanceof Error) || error.name !== 'ValidationError') throw error;
    sourceFormat('The Hansard archive returned invalid XML.');
  }
  let parsed: unknown;
  try {
    parsed = parser.parse(xml);
  } catch (error) {
    // fast-xml-parser uses plain Errors for source violations, including its depth limit.
    if (!(error instanceof Error) || error.constructor !== Error) throw error;
    sourceFormat('The Hansard archive returned XML the parser could not read.');
  }
  let roots: Element[];
  try {
    roots = elements(orderedNodes(parsed));
  } catch (error) {
    if (!(error instanceof z.ZodError)) throw error;
    sourceFormat('The Hansard archive returned an unexpected XML structure.');
  }
  const root = roots[0];
  if (roots.length !== 1 || root?.tag !== expectedTag) {
    sourceFormat('The Hansard archive returned an unexpected XML root.');
  }
  return root;
}

/** Selects only direct child elements in source order. */
export function elements(nodes: Node[], tag?: string): Element[] {
  return nodes.filter(
    (node): node is Element => typeof node !== 'string' && (tag === undefined || node.tag === tag),
  );
}

/** Reads decoded XML text in source order. */
export function xmlText(nodes: Node[]): string {
  return nodes.map((node) => (typeof node === 'string' ? node : xmlText(node.children))).join('');
}

/** Keeps only HTTP(S) links with no embedded credentials. */
export function sourceLink(value: string | undefined): string | null {
  if (!value || !/^https?:\/\//i.test(value) || /[\s<>]/u.test(value)) return null;
  const url = URL.parse(value);
  return url && !url.username && !url.password ? value : null;
}
