/** @fileoverview Isolated mirror, member cache and fake archive for SQLite integration tests. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import { initMembersService } from '@/services/members/members-service.js';
import { initMirrorService } from '@/services/mirror/mirror-service.js';
import { createParliamentSources, parliamentFetch } from '../fixtures/parliament-sources.js';
import { originalXml, sittingXml } from '../hansard/fixtures.js';

export const earlyHouse = '2023-06-01';
export const lateHouse = '2024-06-04';
export const senateDay = '2024-06-05';
const archive = 'https://data.openaustralia.org.au/';
export const parsedHouse = `${archive}scrapedxml/representatives_debates/`;
export const parsedSenate = `${archive}scrapedxml/senate_debates/`;
export const originalHouse = `${archive}origxml/representatives_debates/`;
export const modified = '2024-06-06 15:05';

export function listing(dates: Record<string, string>) {
  return new Response(
    Object.entries(dates)
      .map(
        ([date, stamp]) =>
          `<tr><td><a href="${date}.xml">${date}.xml</a></td><td>${stamp}</td></tr>`,
      )
      .join('\n'),
  );
}

function lateSitting(additionalSpeeches: number) {
  const xml = sittingXml(lateHouse, 'representatives', additionalSpeeches)
    .replace('member/20001" speakername=', 'member/20002" speakername=')
    .replace('Opening paragraph.', 'Clean energy investment opened the debate.')
    .replace(/<memberlist vote="aye">.*?<\/memberlist>/u, '')
    .replace(
      '<member>Absent One</member>',
      '<member id="uk.org.publicwhip/member/20002">Ada McKay</member>',
    );
  const division = xml.match(/<division\b[\s\S]*?<\/division>/u)?.[0];
  if (!division) throw new Error('Missing fixture division');
  return xml.replace(
    division,
    `${division}${division
      .replace('.1.4"', '.1.5"')
      .replace('divnumber="9"', 'divnumber="10"')
      .replace(/<pairs>[\s\S]*?<\/pairs>/u, '')}`,
  );
}

let networkNow = Date.now();

export async function setupArchive(additionalSpeeches = 0) {
  const directory = await mkdtemp(join(tmpdir(), 'auparl-mirror-'));
  const path = join(directory, 'hansard.sqlite');
  const mirror = initMirrorService(path);
  initMembersService(join(directory, 'members.json'));
  const routes = createParliamentSources();
  const houseDates = { [earlyHouse]: modified, [lateHouse]: modified };
  routes.set(parsedHouse, () => listing(houseDates));
  routes.set(parsedSenate, () => listing({ [senateDay]: modified }));
  routes.set(originalHouse, () => listing(houseDates));
  routes.set(
    `${parsedHouse}${earlyHouse}.xml`,
    () => new Response(sittingXml(earlyHouse), { headers: { etag: '"early"' } }),
  );
  routes.set(`${parsedHouse}${lateHouse}.xml`, () => new Response(lateSitting(additionalSpeeches)));
  routes.set(
    `${parsedSenate}${senateDay}.xml`,
    () =>
      new Response(
        sittingXml(senateDay, 'senate')
          .replace(
            'member/20001" speakername="Ms McKay"',
            'lord/30001" speakername="Senator McKay"',
          )
          .replace(/<memberlist vote="aye">.*?<\/memberlist>/u, ''),
      ),
  );
  routes.set(`${originalHouse}${earlyHouse}.xml`, () => new Response(originalXml(earlyHouse)));
  routes.set(`${originalHouse}${lateHouse}.xml`, () => new Response(null, { status: 404 }));

  const dispatch = parliamentFetch(routes);
  const requests: { url: string; etag: string | null; modifiedSince: string | null }[] = [];
  // Model a second elapsing at each completed HTTP exchange so the real pacer needs no wall-clock sleeps.
  vi.spyOn(Date, 'now').mockImplementation(() => networkNow);
  vi.stubGlobal('fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    requests.push({
      url,
      etag: headers.get('if-none-match'),
      modifiedSince: headers.get('if-modified-since'),
    });
    try {
      return await dispatch(input, init);
    } finally {
      networkNow += 1000;
    }
  });
  return {
    mirror,
    path,
    routes,
    requests,
    async close() {
      await mirror.close();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
      await rm(directory, { recursive: true, force: true });
    },
  };
}
