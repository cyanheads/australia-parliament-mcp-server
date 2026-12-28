/** Common paging, attribution, and lossless display of parliamentary records. */
import { z } from '@cyanheads/mcp-ts-core';
import { markdown, markdownLink } from '@cyanheads/mcp-ts-core/utils';

export const annotations = {
  readOnlyHint: true,
  idempotentHint: true,
  openWorldHint: true,
} as const;

/** Optional form fields may arrive blank, including when a selector takes precedence. */
export function optionalField<T extends z.ZodType>(schema: T) {
  return z
    .union([
      z
        .string()
        .regex(/^\s*$/u)
        .transform(() => undefined)
        .describe('Blank form value.'),
      schema.describe(schema.description ?? 'Supplied value.'),
    ])
    .optional();
}

export const pageFields = {
  offset: z
    .number()
    .int()
    .nonnegative()
    .default(0)
    .describe('Zero-based result offset. Follow next_offset for the next page.'),
  limit: z
    .number()
    .int()
    .positive()
    .default(25)
    .describe(
      'Number of results, default 25, maximum 100. Larger requests return 100 and a notice.',
    ),
};
export const pageResultFields = {
  total: z
    .number()
    .int()
    .nonnegative()
    .describe('Number of records matching all filters before pagination.'),
  next_offset: z
    .number()
    .int()
    .nonnegative()
    .nullable()
    .describe('First offset on the next page, or null on the last page.'),
  notices: z
    .array(z.string())
    .describe('Coverage, freshness and pagination details relevant to this call.'),
};

export const hansardCredit =
  'Parliament of Australia Hansard, converted from XML published by the OpenAustralia Foundation. Parliament of Australia cites CC BY-NC-ND 4.0 and OpenAustralia cites CC BY-NC-ND 3.0 for parliamentary material. OpenAustralia member lists are CC BY-SA 2.5. Excerpts are identified where cut.';
export const memberCredit =
  'Parliamentary Handbook, Parliament of Australia (CC BY-NC-ND 4.0). OpenAustralia Foundation member lists (CC BY-SA 2.5).';
/** The postcode crosswalk is published separately from the membership files. */
export const postcodeCredit = `${memberCredit} Postcode mapping via OpenAustralia, Australian Electoral Commission © Commonwealth of Australia 2017 (CC BY 4.0).`;
export const creditSchema = z
  .string()
  .describe('Source attribution, applicable licenses, and any format conversion.');

/** The JSON block round-trips multiline speech and table values. Source URLs also render as links. */
export function formatRecords(result: object, { compact = false } = {}) {
  const urls = new Set<string>();
  const json = JSON.stringify(
    result,
    (_key, value: unknown) => {
      if (typeof value === 'string' && /^https?:\/\/[^\s]+$/u.test(value)) urls.add(value);
      return value;
    },
    compact ? undefined : 2,
  );
  const content = markdown().codeBlock(json, 'json');
  for (const url of urls) content.paragraph(markdownLink(url, url));
  return [{ type: 'text' as const, text: content.build() }];
}

export function pageNotices(limit: number, offset: number, total: number): string[] {
  const notices: string[] = [];
  if (limit > 100)
    notices.push(
      offset + 100 < total
        ? 'This page is limited to 100 records. Follow the continuation for additional records.'
        : 'This page is limited to 100 records.',
    );
  if (offset > 0 && offset >= total)
    notices.push(`Offset ${offset} is past the last record. The filtered total is ${total}.`);
  return notices;
}
