/**
 * @fileoverview Error contracts for Hansard documents rejected during parsing.
 * @module tests/hansard/source-errors.test
 */
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, expect, it, vi } from 'vitest';
import { getSittingTool } from '@/mcp-server/tools/definitions/get-sitting.tool.js';

afterEach(() => vi.unstubAllGlobals());

it('reports a document beyond the parser nesting limit as a source-format failure', async () => {
  const xml = `<publicwhip>${'<section>'.repeat(103)}Text${'</section>'.repeat(103)}</publicwhip>`;
  const url = 'https://data.openaustralia.org.au/scrapedxml/senate_debates/2025-03-03.xml';
  vi.stubGlobal('fetch', async (request: URL) => {
    expect(request.href).toBe(url);
    return new Response(xml);
  });
  const result = await runToolContract(getSittingTool, { house: 'senate', date: '2025-03-03' });
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toMatchObject({
    error: {
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'upstream_format', retryable: false },
    },
  });
  expect(result.content).toContainEqual({
    type: 'text',
    text: expect.stringContaining('upstream_format'),
  });
});
