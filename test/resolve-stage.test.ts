import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// resolveStage pulls the fetcher lib at runtime; mock the whole module so
// these tests never load the sibling repo's build output and classify /
// resolve behavior is deterministic per test.
vi.mock('movies-series-fetcher/lib', () => ({
  providers: [],
  safeProviderSearch: vi.fn(),
  resolveMediaDetailsFromImdb: vi.fn(),
  resolveAbsoluteEpisode: vi.fn(),
  classifyStreamUrl: vi.fn(),
  resolveEmbed: vi.fn(),
  TmdbAuthError: class TmdbAuthError extends Error {},
}));

import { classifyStreamUrl, resolveEmbed } from 'movies-series-fetcher/lib';
import type { StreamResult } from 'movies-series-fetcher/lib';
import { resolveStage } from '../src/handler.js';
import { toStremioStreams } from '../src/stremio.js';

const row = (over: Partial<StreamResult>): StreamResult => ({
  provider: 'iitv.pl',
  quality: '1080p',
  language: 'Lektor PL',
  url: 'https://example.com/v',
  label: 'Cda',
  ...over,
});

const fetchMock = vi.fn();

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

/** let fire-and-forget warmUp fetches start before asserting on them */
const flush = (): Promise<void> => new Promise((r) => setImmediate(r));

const mediaResponse = (ct: string, status = 206): Response =>
  new Response('media-bytes', { status, headers: { 'content-type': ct } });

const htmlResponse = (status = 206): Response =>
  new Response('<html>download page</html>', {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });

/** the Range header of every fetch call so far */
const ranges = (): string[] => fetchMock.mock.calls.map((c) => c[1].headers.Range);

describe('resolveStage — header rows are already-direct (BUG 2)', () => {
  it('signed cda m3u8 row: no resolver call, unchanged, stays playable', async () => {
    vi.mocked(classifyStreamUrl).mockReturnValue('embed'); // host registry says embed
    vi.mocked(resolveEmbed).mockResolvedValue(null);
    fetchMock.mockImplementation(async () => mediaResponse('video/mp4'));

    const signed = row({
      url: 'https://vcze404.cda.pl/sig/aaa/23274987.m3u8',
      headers: { Referer: 'https://www.cda.pl/' },
    });
    const out = await resolveStage([signed]);
    await flush();

    expect(resolveEmbed).not.toHaveBeenCalled(); // resolver skipped entirely
    expect(fetchMock).not.toHaveBeenCalled(); // m3u8 → no warm-up, exempt from probes
    expect(out).toEqual([signed]);

    const streams = toStremioStreams(out, { name: 'Test' });
    expect(streams).toHaveLength(1);
    expect(streams[0].url).toContain('/proxy?u=');
    expect(streams[0].externalUrl).toBeUndefined();
  });

  it('header-direct mp4 row: unchanged, warm-up prefetch WITH its headers, never probed', async () => {
    vi.mocked(classifyStreamUrl).mockReturnValue('direct');
    fetchMock.mockImplementation(async () => mediaResponse('video/mp4'));

    const signed = row({
      url: 'https://vcze404.cda.pl/sig/aaa/23274987.mp4',
      headers: { Referer: 'https://www.cda.pl/' },
    });
    const out = await resolveStage([signed]);
    await flush();

    expect(out).toEqual([signed]);
    expect(resolveEmbed).not.toHaveBeenCalled();
    // warm-up only — no 2-byte probe for header rows
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(ranges()).toEqual(['bytes=0-3145727']);
    expect(fetchMock.mock.calls[0][1].headers.Referer).toBe('https://www.cda.pl/');
  });
});

describe('resolveStage — content-type probe gating (BUG 1)', () => {
  it('embed-classified /d/…mp4 row (resolver MISS, html probe) is dropped', async () => {
    vi.mocked(classifyStreamUrl).mockReturnValue('embed');
    vi.mocked(resolveEmbed).mockResolvedValue(null); // resolver expects /e/ pages → bails
    fetchMock.mockImplementation(async () => htmlResponse());

    const trap = row({
      url: 'https://filemoon.sx/d/pug7i9p8m41h/G.ot.-s01e01-mp4.mp4',
    });
    const out = await resolveStage([trap]);
    await flush();

    expect(resolveEmbed).toHaveBeenCalledTimes(1);
    expect(resolveEmbed).toHaveBeenCalledWith(trap.url, 10_000);
    expect(fetchMock).toHaveBeenCalledTimes(1); // the probe; row dropped → no warm-up
    expect(ranges()).toEqual(['bytes=0-1']);
    expect(out).toEqual([]);
  });

  it('drops a registry-free extension row that serves html (direct classification)', async () => {
    vi.mocked(classifyStreamUrl).mockReturnValue('direct');
    fetchMock.mockImplementation(async () => htmlResponse(200));

    const out = await resolveStage([
      row({ url: 'https://cdn.unknown.example/files/movie.mkv' }),
    ]);
    await flush();

    expect(resolveEmbed).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(out).toEqual([]);
  });

  it('keeps a header-less extension row that really serves media, and pre-warms it', async () => {
    vi.mocked(classifyStreamUrl).mockReturnValue('direct');
    fetchMock.mockImplementation(async () => mediaResponse('video/mp4'));

    const media = row({ url: 'https://cdn.unknown.example/files/movie.mp4' });
    const out = await resolveStage([media]);
    await flush();

    expect(out).toEqual([media]);
    expect(resolveEmbed).not.toHaveBeenCalled();
    // probe (bytes=0-1) first, then the warm-up prefetch — the prefetch
    // only fires once the probe confirmed media
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(ranges()).toEqual(['bytes=0-1', 'bytes=0-3145727']);
  });

  it('keeps the row when the probe cannot reach the host (no verdict)', async () => {
    vi.mocked(classifyStreamUrl).mockReturnValue('direct');
    fetchMock.mockRejectedValue(new Error('ETIMEDOUT'));

    const flaky = row({ url: 'https://flaky.example/files/movie.mp4' });
    const out = await resolveStage([flaky]);
    await flush();

    expect(out).toEqual([flaky]); // unverifiable → keep, pre-probe behavior
  });
});

describe('resolveStage — resolver verdicts and other rows unaffected', () => {
  it('resolved embed rows are rewritten and never probed', async () => {
    vi.mocked(classifyStreamUrl).mockReturnValue('embed');
    vi.mocked(resolveEmbed).mockResolvedValue({
      url: 'https://cdn.byse.io/hls/xyz/manifest.m3u8',
      headers: { Referer: 'https://byse.tv/' },
      quality: '720p',
    });
    fetchMock.mockImplementation(async () => mediaResponse('video/mp4'));

    const out = await resolveStage([row({ url: 'https://byse.tv/e/abc123', quality: null })]);
    await flush();

    expect(resolveEmbed).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled(); // m3u8 warm-up no-ops; resolver verdict wins
    expect(out).toEqual([
      {
        provider: 'iitv.pl',
        quality: '720p',
        language: 'Lektor PL',
        url: 'https://cdn.byse.io/hls/xyz/manifest.m3u8',
        label: 'resolved (Cda)',
        headers: { Referer: 'https://byse.tv/' },
      },
    ]);
  });

  it('an extension-matched embed that RESOLVES skips the probe (resolver verdict wins)', async () => {
    vi.mocked(classifyStreamUrl).mockReturnValue('embed');
    vi.mocked(resolveEmbed).mockResolvedValue({
      url: 'https://cdn.stream.example/video.mp4',
      headers: { Referer: 'https://stream.example/' },
    });
    fetchMock.mockImplementation(async () => mediaResponse('video/mp4'));

    const out = await resolveStage([
      row({ url: 'https://stream.example/e/xyz/movie.mp4' }),
    ]);
    await flush();

    expect(resolveEmbed).toHaveBeenCalledTimes(1);
    // the only fetch is the warm-up of the RESOLVED url — never a probe
    expect(ranges()).toEqual(['bytes=0-3145727']);
    expect(out[0].url).toBe('https://cdn.stream.example/video.mp4');
  });

  it('embed rows without a media extension keep the MISS → external-link behavior', async () => {
    vi.mocked(classifyStreamUrl).mockReturnValue('embed');
    vi.mocked(resolveEmbed).mockResolvedValue(null);

    const embed = row({ url: 'https://voe.sx/e/abc123' });
    const out = await resolveStage([embed]);
    await flush();

    expect(resolveEmbed).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled(); // no probe: no media extension
    expect(out).toEqual([embed]);
  });

  it('page-classified rows are never probed and stay external links', async () => {
    vi.mocked(classifyStreamUrl).mockReturnValue('page');
    fetchMock.mockImplementation(async () => htmlResponse());

    const pageRow = row({ url: 'https://site.pl/film/seksmisja' });
    const out = await resolveStage([pageRow]);
    await flush();

    expect(resolveEmbed).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(out).toEqual([pageRow]);
    const streams = toStremioStreams(out, { name: 'Test' });
    expect(streams[0].externalUrl).toBe(pageRow.url);
    expect(streams[0].url).toBeUndefined();
  });

  it('mixed batch: the filemoon trap is dropped, signed cda and resolved rows survive', async () => {
    vi.mocked(classifyStreamUrl).mockImplementation((url: string) =>
      /\.cda\.pl\/|filemoon\.sx\/|voe\.sx\//.test(url) ? 'embed' : 'direct'
    );
    vi.mocked(resolveEmbed).mockImplementation(async (url: string) =>
      url.includes('voe.sx')
        ? { url: 'https://voe-cdn.example/v.mp4', headers: { Referer: 'https://voe.sx/' } }
        : null // filemoon /d/ page: resolver expects /e/ → bails
    );
    fetchMock.mockImplementation(async (input: unknown) =>
      String(input).includes('filemoon')
        ? htmlResponse()
        : mediaResponse('video/mp4')
    );

    const out = await resolveStage([
      row({ url: 'https://filemoon.sx/d/pug7i9p8m41h/G.ot.-s01e01-mp4.mp4' }), // trap → dropped
      row({
        url: 'https://vcze404.cda.pl/sig/aaa/23274987.m3u8',
        headers: { Referer: 'https://www.cda.pl/' }, // signed → skipped resolver
      }),
      row({ url: 'https://voe.sx/e/abc123' }), // resolves
    ]);
    await flush();

    // signed cda row skipped the resolver (BUG 2); filemoon and voe hit it
    expect(resolveEmbed).toHaveBeenCalledTimes(2);
    expect(resolveEmbed).toHaveBeenCalledWith(
      'https://filemoon.sx/d/pug7i9p8m41h/G.ot.-s01e01-mp4.mp4',
      10_000
    );
    expect(out).toHaveLength(2);
    expect(out.map((r) => r.url)).toEqual([
      'https://vcze404.cda.pl/sig/aaa/23274987.m3u8',
      'https://voe-cdn.example/v.mp4',
    ]);
    // both survivors are playable
    const streams = toStremioStreams(out, { name: 'Test' });
    expect(streams).toHaveLength(2);
    for (const s of streams) {
      expect(s.url).toContain('/proxy?u=');
      expect(s.externalUrl).toBeUndefined();
    }
  });
});