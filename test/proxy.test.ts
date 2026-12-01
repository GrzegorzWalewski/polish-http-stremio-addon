import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as http from 'node:http';
import { filterAudioDescriptionRenditions, handleProxy } from '../src/proxy.js';

/**
 * Master playlist modeled on a real TVP VOD master: the "audio0" group
 * carries a regular and an audio-description rendition, and the video
 * variants reference the group.
 */
const MASTER = [
  '#EXTM3U',
  '',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio0",LANGUAGE="pl",NAME="Polski",AUTOSELECT=YES,DEFAULT=YES,CHANNELS="2",URI="nv-hlsfmp4-index-vod4-f8-a1.m3u8"',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio0",LANGUAGE="pl",NAME="Audiodeskrypcja",AUTOSELECT=NO,DEFAULT=NO,CHANNELS="2",URI="nv-hlsfmp4-index-vod4-f9-a2.m3u8"',
  '',
  '#EXT-X-STREAM-INF:PROGRAM-ID=1,BANDWIDTH=655057,RESOLUTION=400x224,FRAME-RATE=50.000,CODECS="avc1.42c01f,mp4a.40.2",VIDEO-RANGE=SDR,AUDIO="audio0"',
  'nv-hlsfmp4-index-vod4-f1-v1.m3u8',
  '#EXT-X-STREAM-INF:PROGRAM-ID=1,BANDWIDTH=4307107,RESOLUTION=1920x1080,FRAME-RATE=50.000,CODECS="avc1.64002a,mp4a.40.2",VIDEO-RANGE=SDR,AUDIO="audio0"',
  'nv-hlsfmp4-index-vod4-f7-v1.m3u8',
  '',
].join('\n');

/** Re-extract the upstream URL from a rewritten proxy URL. */
const proxied = (line: string): string | null => {
  const m = /u=([^&\s"]+)/.exec(line);
  return m ? decodeURIComponent(m[1]) : null;
};

/** Minimal ServerResponse spy capturing status code and served body. */
function resSpy(): { res: http.ServerResponse; status(): number; body(): string } {
  let status = -1;
  let body = '';
  const res = {
    setHeader: () => undefined,
    writeHead: (s: number) => {
      status = s;
    },
    end: (b?: string) => {
      if (b !== undefined) body += b;
    },
  };
  return { res: res as unknown as http.ServerResponse, status: () => status, body: () => body };
}

describe('filterAudioDescriptionRenditions', () => {
  it('strips the Audiodeskrypcja rendition and keeps every other line byte-identical', () => {
    const out = filterAudioDescriptionRenditions(MASTER);
    expect(out.split('\n')).toEqual(
      MASTER.split('\n').filter((l) => !l.includes('Audiodeskrypcja'))
    );
    expect(out).toContain('NAME="Polski"');
    expect(out).not.toContain('nv-hlsfmp4-index-vod4-f9-a2.m3u8');
  });

  it('keeps an AD-only audio group intact (fail-safe: never empty a group)', () => {
    const adOnly = [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio0",NAME="Audiodeskrypcja",DEFAULT=NO,AUTOSELECT=NO,URI="ad.m3u8"',
      '#EXT-X-STREAM-INF:PROGRAM-ID=1,BANDWIDTH=1,AUDIO="audio0"',
      'v1.m3u8',
      '',
    ].join('\n');
    expect(filterAudioDescriptionRenditions(adOnly)).toBe(adOnly);
  });

  it('leaves SUBTITLES/CLOSED-CAPTIONS renditions and media playlists untouched', () => {
    const pl = [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Audiodeskrypcja",LANGUAGE="pl",URI="subs.m3u8"',
      '#EXT-X-MEDIA:TYPE=CLOSED-CAPTIONS,GROUP-ID="cc",NAME="CC",INSTREAM-ID="CC1"',
      '#EXT-X-KEY:METHOD=AES-128,URI="key.key"',
      '#EXTINF:10.0,',
      'seg_1.ts',
      '',
    ].join('\n');
    expect(filterAudioDescriptionRenditions(pl)).toBe(pl);
  });

  it('returns an AD-free manifest unchanged', () => {
    const clean = [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio0",NAME="Polski",DEFAULT=YES,AUTOSELECT=YES,URI="a.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="audio0"',
      'v.m3u8',
      '',
    ].join('\n');
    expect(filterAudioDescriptionRenditions(clean)).toBe(clean);
  });

  it('keeps AD renditions it cannot confidently parse (missing GROUP-ID/NAME)', () => {
    const dubious = [
      '#EXT-X-MEDIA:TYPE=AUDIO,NAME="Audiodeskrypcja",URI="ad.m3u8"',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio0",URI="ad.m3u8"',
      '',
    ].join('\n');
    expect(filterAudioDescriptionRenditions(dubious)).toBe(dubious);
  });

  it('also matches English "Audio description" rendition names', () => {
    const pl = [
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Audio description",URI="ad.m3u8"',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",URI="en.m3u8"',
      '',
    ].join('\n');
    const out = filterAudioDescriptionRenditions(pl);
    expect(out).toContain('NAME="English"');
    expect(out).not.toContain('Audio description');
  });

  it('cleans a mixed group while an AD-only sibling group stays intact', () => {
    const pl = [
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Polski",DEFAULT=YES,AUTOSELECT=YES,URI="pl.m3u8"',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Audiodeskrypcja",DEFAULT=NO,AUTOSELECT=NO,URI="ad.m3u8"',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="ad0",NAME="Audiodeskrypcja",DEFAULT=NO,AUTOSELECT=NO,URI="ad0.m3u8"',
      '',
    ].join('\n');
    const out = filterAudioDescriptionRenditions(pl);
    expect(out).toContain('URI="pl.m3u8"');
    expect(out).toContain('URI="ad0.m3u8"');
    expect(out).not.toContain('URI="ad.m3u8"');
  });
});

describe('handleProxy — proxied HLS master', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('serves the master without the AD rendition, kept URIs rewritten to /proxy?u=', async () => {
    const fetchMock = vi.fn(async (_url: URL, _init?: RequestInit) =>
      new Response(MASTER, {
        headers: { 'content-type': 'application/vnd.apple.mpegurl' },
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    const served = resSpy();
    const target = 'https://cdn.example/vod/master.m3u8';
    await handleProxy(
      { headers: { host: 'localhost:7777' } } as unknown as http.IncomingMessage,
      served.res,
      new URL(`http://localhost:7777/proxy?u=${encodeURIComponent(target)}`)
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(target);
    expect(served.status()).toBe(200);
    expect(served.body()).not.toContain('Audiodeskrypcja');
    expect(served.body()).not.toContain('f9-a2.m3u8');
    expect(served.body()).toContain('NAME="Polski"');

    const lines = served.body().split('\n');
    const polski = lines.find((l) => l.includes('NAME="Polski"'));
    expect(polski).toBeDefined();
    expect(polski).toContain('http://localhost:7777/proxy?u=');
    expect(proxied(polski ?? '')).toBe(
      'https://cdn.example/vod/nv-hlsfmp4-index-vod4-f8-a1.m3u8'
    );

    const variant = lines.find((l) => l.includes('f1-v1.m3u8'));
    expect(variant).toBeDefined();
    expect(proxied(variant ?? '')).toBe(
      'https://cdn.example/vod/nv-hlsfmp4-index-vod4-f1-v1.m3u8'
    );
  });
});
