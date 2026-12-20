/** Converts speech XML to Markdown while tracking contiguous excerpt boundaries. */
import type { TextSpan } from './types.js';
import { type Element, elements, type Node, sourceFormat, sourceLink } from './xml.js';

type Rendered = { markdown: string; text: string };
type SpeechText = Rendered & { spans: TextSpan[]; final_paragraph: string | null };
type EmphasisOpener = '*' | '**' | '***';

const inlineTags = new Set(['b', 'strong', 'i', 'em', 'span', 'inline']);

const escapeMarkdown = (text: string): string =>
  text
    .replace(/[\\`*_[\]<>#&|~]/gu, '\\$&')
    .replace(/^([ \t]*)([-+=])(?=\s)/gmu, '$1\\$2')
    .replace(/^([ \t]*\d+)([.)])(?=\s)/gmu, '$1\\$2');

function emphasisOpener(node: Element): EmphasisOpener | null {
  const { tag, attributes } = node;
  if (!inlineTags.has(tag)) return null;
  const classes = attributes.class?.split(/\s+/) ?? [];
  const italic =
    tag === 'i' ||
    tag === 'em' ||
    classes.some((name) => /(?:^|[-_])italic(?:$|[-_])/i.test(name)) ||
    attributes['font-style'] === 'italic';
  const bold = tag === 'b' || tag === 'strong' || attributes['font-weight'] === 'bold';
  if (!italic && !bold) return null;
  return italic && bold ? '***' : bold ? '**' : '*';
}

function wrapEmphasis(opener: EmphasisOpener, markdown: string): string {
  const trimmedStart = markdown.trimStart();
  if (!trimmedStart) return markdown;
  const beforeLen = markdown.length - trimmedStart.length;
  const value = trimmedStart.trimEnd();
  const afterStart = beforeLen + value.length;
  return `${markdown.slice(0, beforeLen)}${opener}${value}${opener}${markdown.slice(afterStart)}`;
}

/** True only for empty inline tags that render no text and bypass no structural validation. */
function isEmptyInline(node: Node): boolean {
  if (typeof node === 'string') return false;
  if (!inlineTags.has(node.tag)) return false;
  return node.children.every((child) =>
    typeof child === 'string' ? child.length === 0 : isEmptyInline(child),
  );
}

function renderNodes(nodes: Node[]): Rendered {
  const markdownParts: string[] = [];
  const textParts: string[] = [];
  let index = 0;
  while (index < nodes.length) {
    const node = nodes[index];
    if (node === undefined) break;
    if (typeof node === 'string') {
      markdownParts.push(escapeMarkdown(node));
      textParts.push(node);
      index++;
      continue;
    }
    const opener = emphasisOpener(node);
    if (!opener) {
      const rendered = renderElement(node);
      markdownParts.push(rendered.markdown);
      textParts.push(rendered.text);
      index++;
      continue;
    }
    const runMarkdown: string[] = [];
    const runText: string[] = [];
    while (index < nodes.length) {
      const current = nodes[index];
      if (current === undefined || typeof current === 'string') break;
      if (emphasisOpener(current) === opener) {
        const inner = renderNodes(current.children);
        runMarkdown.push(inner.markdown);
        runText.push(inner.text);
        index++;
        continue;
      }
      if (isEmptyInline(current)) {
        index++;
        continue;
      }
      break;
    }
    textParts.push(runText.join(''));
    markdownParts.push(wrapEmphasis(opener, runMarkdown.join('')));
  }
  return {
    markdown: markdownParts.join(''),
    text: textParts.join(''),
  };
}

function list(node: Element): Rendered {
  let ordinal = 0;
  const rows: Rendered[] = [];
  for (const child of node.children) {
    if (typeof child !== 'string' && child.tag === 'li') {
      ordinal++;
      const item = renderNodes(child.children);
      const text = item.text.trim();
      if (!text) continue;
      const prefix = node.tag === 'ol' ? `${ordinal}. ` : '- ';
      rows.push({
        text,
        markdown: prefix + item.markdown.trim().replaceAll('\n', `\n${' '.repeat(prefix.length)}`),
      });
      continue;
    }
    /** The archive inserts italic removal notices directly in the list. */
    if (typeof child !== 'string' && child.tag !== 'i' && child.tag !== 'em') {
      sourceFormat('A Hansard list contains an unexpected element.');
    }
    const notice = renderNodes([child]);
    const text = notice.text.trim();
    if (text) rows.push({ text, markdown: `\n${notice.markdown.trim()}\n` });
  }
  return joined(rows);
}

function joined(rows: Rendered[]): Rendered {
  if (rows.length === 0) return { markdown: '', text: '' };
  return {
    markdown: `\n\n${rows.map((row) => row.markdown).join('\n')}\n\n`,
    text: `\n${rows.map((row) => row.text).join('\n')}\n`,
  };
}

function definitionList(node: Element): Rendered {
  return joined(
    elements(node.children)
      .map((child) => {
        if (child.tag !== 'dd' && child.tag !== 'dt')
          sourceFormat('A Hansard definition list contains an unexpected element.');
        const item = renderNodes(child.children);
        return {
          text: item.text.trim(),
          markdown: child.tag === 'dt' ? `- ${item.markdown.trim()}` : `  ${item.markdown.trim()}`,
        };
      })
      .filter((item) => item.text),
  );
}

const tableTags = new Set([
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'th',
  'td',
  'caption',
  'colgroup',
  'col',
]);
const tableCellTags = new Set([
  'p',
  'a',
  'b',
  'strong',
  'i',
  'em',
  'ul',
  'ol',
  'li',
  'dl',
  'dd',
  'dt',
  'span',
  'inline',
  'sup',
  'sub',
]);
const htmlText = (text: string): string =>
  text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');

function tableHtml(node: Node): string {
  if (typeof node === 'string') return htmlText(node);
  const { tag, attributes } = node;
  if (tag === 'br' || tag === 'col') return `<${tag}>`;
  const italic =
    attributes.class?.split(/\s+/).includes('italic') || attributes['font-style'] === 'italic';
  const bold = attributes['font-weight'] === 'bold';
  const element = italic ? 'i' : bold ? 'b' : tag;
  if (!tableTags.has(element) && !tableCellTags.has(element))
    sourceFormat('A Hansard table contains unsupported markup.');
  const href = element === 'a' ? sourceLink(attributes.href) : null;
  const content = node.children.map(tableHtml).join('');
  if ((element === 'a' && !href) || element === 'inline') return content;
  const cellAttributes =
    element === 'td' || element === 'th'
      ? ['rowspan', 'colspan']
          .flatMap((key) => {
            const value = attributes[key];
            return value && /^\d+$/.test(value) ? [` ${key}="${value}"`] : [];
          })
          .join('')
      : '';
  return `<${element}${href ? ` href="${htmlText(href)}"` : ''}${cellAttributes}>${content}</${element}>`;
}

function tableText(node: Element): string {
  const row = node.children
    .map((child) =>
      typeof child === 'string'
        ? child
        : tableTags.has(child.tag)
          ? tableText(child)
          : renderElement(child).text,
    )
    .join('');
  if (node.tag === 'td' || node.tag === 'th') return `${row.trim()}\t`;
  if (node.tag === 'tr' || node.tag === 'caption') return `${row.trim()}\n`;
  return row;
}

function renderElement(node: Element): Rendered {
  const { tag, attributes, children } = node;
  if (tag === 'table') {
    const text = tableText(node).trim();
    return text
      ? { text: `\n${text}\n`, markdown: `\n\n${tableHtml(node).replaceAll('\n', '&#10;')}\n\n` }
      : { text: '', markdown: '' };
  }
  if (tag === 'ul' || tag === 'ol') return list(node);
  if (tag === 'dl') return definitionList(node);
  if (tag === 'br') return { text: '\n', markdown: '  \n' };

  const { markdown, text } = renderNodes(children);
  // The archive sometimes turns an angle-bracketed website address into an XML tag.
  if (/^www\.(?:[a-z0-9-]+\.)+[a-z]{2,}$/iu.test(tag)) {
    return { text: tag + text, markdown: escapeMarkdown(tag) + markdown };
  }
  if (!text.trim()) return { markdown, text };
  if (tag === 'p' || tag === 'blockquote')
    return { text: `\n\n${text.trim()}\n\n`, markdown: `\n\n${markdown.trim()}\n\n` };
  if (tag === 'a') {
    const href = sourceLink(attributes.href);
    if (!href) return { markdown, text };
    return { text, markdown: `[${markdown}](<${href}>)` };
  }
  if (tag === 'sup' || tag === 'sub')
    return { text, markdown: `<${tag}>${htmlText(text)}</${tag}>` };
  const opener = emphasisOpener(node);
  if (!opener) return { markdown, text };
  return { text, markdown: wrapEmphasis(opener, markdown) };
}

/** Renders source prose and records block boundaries for formatted excerpts. */
export function renderSpeech(nodes: Node[]): SpeechText {
  let markdown = '';
  let text = '';
  let final_paragraph: string | null = null;
  const spans: TextSpan[] = [];
  for (const node of nodes) {
    const part = typeof node === 'string' ? renderNodes([node]) : renderElement(node);
    const plain = part.text.trim();
    if (!plain) continue;
    if (spans.length > 0) {
      markdown += '\n\n';
      text += '\n\n';
    }
    const text_start = text.length;
    const markdown_start = markdown.length;
    text += plain;
    markdown += part.markdown.trim();
    spans.push({
      text_start,
      text_end: text.length,
      markdown_start,
      markdown_end: markdown.length,
    });
    if (typeof node !== 'string' && node.tag === 'p') final_paragraph = plain;
  }
  return { markdown, text, spans, final_paragraph };
}
