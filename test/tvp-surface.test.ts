import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The TVP URL builders from the sibling lib are pure/offline — import the
// real ones so assertions compare against the exact URLs the fetcher's
// TVP API module produces (including the two-arg tvpSearchUrl that
// splits /search/VOD from /search/SERIAL). Network is fully stubbed via
// global fetch.
import {
  TVP_CATEGORY_MOVIES,
  TVP_CATEGORY_SERIES,
  tvpCatalogUrl,
  tvpEpisodesUrl,
  tvpPlaylistUrl,
  tvpProductUrl,
  tvpSearchUrl,
  tvpSeasonsUrl,
} from 'movies-series-fetcher/lib';

import {
  getTvpCatalog,
  getTvpMeta,
  isTvpId,
  parseTvpStreamId,
  resolveTvpStream,
} from '../src/tvp.js';
import { getStreams } from '../src/handler.js';

const fetchMock = vi.fn();

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const mediaResponse = (): Response =>
  new Response('media-bytes', {
    status: 206,
    headers: { 'content-type': 'video/mp4' },
  });

/** route stubbed fetch responses by URL substring (first match wins) */
function route(responses: Array<[string | RegExp, () => Response]>): void {
  fetchMock.mockImplementation(async (input: unknown) => {
    const url = String(input);
    for (const [match, make] of responses) {
      if (typeof match === 'string' ? url.includes(match) : match.test(url)) {
        return make();
      }
    }
    return jsonResponse({ unexpected: url }, 404);
  });
}

/** every URL fetched so far */
const fetchedUrls = (): string[] => fetchMock.mock.calls.map((c) => String(c[0]));

// --- fixtures: real vod.tvp.pl shapes (probed live, 2026-11-30) ----------------
//
// images/artworks groups are ARRAYS of {url, templateUrl, source, alt};
// templates carry embedded default sizes ({width:560}/{height:746}) on
// scheme-relative URLs.

const SERIAL_ID = 277715; // serial id ('Na sygnale')
const SEASON_ID = 2961927; // season 10
const EPISODE_ID = 3541283; // episode 961 (S10E961)
const EPISODE_WEBURL = `https://vod.tvp.pl/seriale,18/na-sygnale-odcinki,${SERIAL_ID}/odcinek-961,S10E961,${EPISODE_ID}`;
const HLS_SRC = `https://rgrg-i-kat-tvpwww.sdtv.pl/token/video/vod/${EPISODE_ID}/20261130/token/video.ism/video-fmp4.m3u8`;

const AD_ASTRA_ID = 3559441; // payable movie from the live catalog
const MOVIE_WEBURL = `https://vod.tvp.pl/filmy,fantastyka/ad-astra,${AD_ASTRA_ID}`;

// the live 3x4 template for uid_4098198… — note {width:560}/{height:746}
const POSTER_TPL =
  '//s.tvp.pl/images/4/0/9/uid_409819845d43447985c363211c4e015d_width_{width:560}_play_0_pos_0_gs_0_height_{height:746}.jpg';
const POSTER_URL =
  'https://s.tvp.pl/images/4/0/9/uid_409819845d43447985c363211c4e015d_width_560_play_0_pos_0_gs_0_height_746.jpg';
const WIDE_TPL =
  '//s.tvp.pl/images/1/6/9/uid_16x9_width_{width:1280}_play_0_pos_0_gs_0_height_{height:720}.jpg';
const WIDE_URL =
  'https://s.tvp.pl/images/1/6/9/uid_16x9_width_1280_play_0_pos_0_gs_0_height_720.jpg';
const ART_TPL =
  '//s.tvp.pl/images/2/8/0/uid_280_width_{width:1920}_play_0_pos_0_gs_0_height_{height:1080}.jpg';
const ART_URL =
  'https://s.tvp.pl/images/2/8/0/uid_280_width_1920_play_0_pos_0_gs_0_height_1080.jpg';

const playlistBody = {
  sources: {
    HLS: [{ src: HLS_SRC }],
    DASH: [{ src: `https://rgrg-i-kat-tvpwww.sdtv.pl/token/video/vod/${EPISODE_ID}/video.mpd` }],
  },
};

const episode = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: EPISODE_ID,
  title: 'Odcinek 961',
  number: 961, // TVP's own numbering — continuous on this daily soap
  since: '2026-11-24T19:10:00.000Z',
  payable: false,
  loginRequired: false,
  webUrl: EPISODE_WEBURL,
  images: {
    '16x9': [{ url: WIDE_URL, source: 'TVP', alt: '', templateUrl: WIDE_TPL }],
  },
  ...over,
});

const serialItem = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: SERIAL_ID,
  title: ' Na sygnale', // live drift: leading space — names must be trimmed
  type_: 'SERIAL',
  year: 2017,
  duration: 2700, // seconds → '45 min'
  lead: 'Lekarsko-ratownicze serie.',
  payable: false,
  mainCategory: { id: 18, name: 'Seriale' },
  images: {
    '3x4': [{ url: POSTER_URL, source: 'TVP', alt: '', templateUrl: POSTER_TPL }],
    '16x9': [{ url: WIDE_URL, source: 'TVP', alt: '', templateUrl: WIDE_TPL }],
  },
  artworks: {
    // serials carry rich 16x9 artworks — good background source
    '16x9': [{ url: ART_URL, source: 'TVP', alt: '', templateUrl: ART_TPL }],
  },
  titleImages: [{ url: 'https://s.tvp.pl/title.png' }], // present live — ignored
  ...over,
});

// --- id scheme ---------------------------------------------------------------

describe('parseTvpStreamId / isTvpId', () => {
  it('parses movie ids (with/without .json, percent-encoded)', () => {
    expect(parseTvpStreamId('tvp:5001')).toEqual({ kind: 'movie', productId: 5001 });
    expect(parseTvpStreamId('tvp:5001.json')).toEqual({ kind: 'movie', productId: 5001 });
    expect(parseTvpStreamId('tvp%3A5001.json')).toEqual({ kind: 'movie', productId: 5001 });
  });

  it('parses series ids with TVP-native season/episode', () => {
    expect(parseTvpStreamId('tvp:277715:10:961')).toEqual({
      kind: 'series',
      serialId: SERIAL_ID,
      season: 10,
      episode: 961,
    });
    expect(parseTvpStreamId('tvp%3A277715%3A10%3A961.json')).toEqual({
      kind: 'series',
      serialId: SERIAL_ID,
      season: 10,
      episode: 961,
    });
  });

  it('rejects malformed ids without throwing', () => {
    for (const bad of ['tvp:', 'tvp:abc', 'tvp:12:34', 'tvp:1:2:3:4', 'tt123', '3541283', '']) {
      expect(parseTvpStreamId(bad)).toBeNull();
    }
  });

  it('isTvpId matches only the tvp: prefix', () => {
    expect(isTvpId('tvp:277715')).toBe(true);
    expect(isTvpId('tvp:')).toBe(true);
    expect(isTvpId('tt123')).toBe(false);
    expect(isTvpId('tvp')).toBe(false);
  });
});

// --- catalog -----------------------------------------------------------------

describe('getTvpCatalog', () => {
  it('lists the series category via the exact tvpCatalogUrl(18) and shapes preview metas', async () => {
    route([[tvpCatalogUrl(TVP_CATEGORY_SERIES, 0, 100), () => jsonResponse({ items: [serialItem()] })]]);

    const { metas } = await getTvpCatalog('series');

    expect(metas).toEqual([
      {
        id: 'tvp:277715',
        type: 'series',
        name: 'Na sygnale', // leading space trimmed
        poster: POSTER_URL, // {width:560}/{height:746} defaults kept, https: prefix
        description: 'Lekarsko-ratownicze serie.',
        genres: ['Seriale'],
        releaseInfo: '2017',
        runtime: '45 min', // 2700 seconds → Math.round(2700/60)
        paid: false, // payable: false → free
      },
    ]);
    expect(metas[0].poster).toMatch(/^https:\/\//); // no scheme-relative leak
    expect(fetchedUrls()).toEqual([tvpCatalogUrl(TVP_CATEGORY_SERIES, 0, 100)]);
  });

  it('maps skip to firstResult for paged listings', async () => {
    route([[tvpCatalogUrl(TVP_CATEGORY_MOVIES, 200, 100), () => jsonResponse({ items: [] })]]);

    await getTvpCatalog('movie', { skip: 200 });

    expect(fetchedUrls()).toEqual([tvpCatalogUrl(TVP_CATEGORY_MOVIES, 200, 100)]);
  });

  it('lists the movie category via tvpCatalogUrl(136) and drops SERIAL items', async () => {
    route([
      [
        tvpCatalogUrl(TVP_CATEGORY_MOVIES, 0, 100),
        () =>
          jsonResponse({
            items: [
              { id: 5001, title: 'Seksmisja', type_: 'VOD', year: 1984 },
              serialItem(), // SERIAL — not a movie listing item
            ],
          }),
      ],
    ]);

    const { metas } = await getTvpCatalog('movie');

    expect(metas.map((m) => m.id)).toEqual(['tvp:5001']);
  });

  it('searches serials via /search/SERIAL, filters types (type_/type drift) and keeps payable items', async () => {
    route([
      [
        tvpSearchUrl('sygnale', 'SERIAL'),
        () =>
          jsonResponse({
            items: [
              serialItem(),
              { id: 3541283, title: 'Na sygnale — odc. 961', type: 'EPISODE' }, // `type` spelling, wrong type
              serialItem({ id: 999, title: ' Płatny serial', payable: true, type_: undefined, type: 'SERIAL' }), // `type` spelling, paid — stays
              serialItem({ id: 1212, title: ' Serial z logowaniem', loginRequired: true, type_: undefined, type: 'SERIAL' }), // account-gated — also paid
              { title: 'no id item' }, // dropped
              { id: 123, type_: 'VOD', title: 'Film o sygnale' }, // VOD — dropped in a serial search
            ],
          }),
      ],
    ]);

    const { metas } = await getTvpCatalog('series', { search: 'sygnale' });

    expect(metas.map((m) => m.id)).toEqual(['tvp:277715', 'tvp:999', 'tvp:1212']);
    expect(metas.map((m) => m.name)).toEqual(['Na sygnale', 'Płatny serial', 'Serial z logowaniem']); // trimmed
    // paid = payable || loginRequired — free serial false, both gated ones true
    expect(metas.map((m) => m.paid)).toEqual([false, true, true]);
    expect(fetchedUrls()).toEqual([tvpSearchUrl('sygnale', 'SERIAL')]); // serials NEVER come from /search/VOD
    expect(fetchedUrls()[0]).toContain('/search/SERIAL');
  });

  it('searches movies via /search/VOD (movies stay on the VOD endpoint)', async () => {
    route([
      [
        tvpSearchUrl('loft', 'VOD'),
        () =>
          jsonResponse({
            items: [
              {
                id: 3541301, // free movie found by the live smoke test
                title: ' Loft: cena zdrady', // live drift: leading space
                type_: 'VOD',
                year: 2024,
                duration: 5400, // seconds → '90 min'
                images: {
                  '3x4': [{ url: POSTER_URL, source: 'TVP', alt: '', templateUrl: POSTER_TPL }],
                },
              },
              serialItem(), // SERIAL — dropped in a movie search
            ],
          }),
      ],
    ]);

    const { metas } = await getTvpCatalog('movie', { search: 'loft' });

    expect(metas).toEqual([
      {
        id: 'tvp:3541301',
        type: 'movie',
        name: 'Loft: cena zdrady', // trimmed
        poster: POSTER_URL,
        genres: [],
        releaseInfo: '2024',
        runtime: '90 min',
        paid: false, // no payable flags → free
      },
    ]);
    expect(fetchedUrls()).toEqual([tvpSearchUrl('loft', 'VOD')]);
    expect(fetchedUrls()[0]).toContain('/search/VOD');
  });

  it('slices search results locally by skip (search endpoint has no paging)', async () => {
    route([
      [
        tvpSearchUrl('serial', 'SERIAL'),
        () =>
          jsonResponse({
            items: [
              serialItem({ id: 1, title: 'A' }),
              serialItem({ id: 2, title: 'B' }),
              serialItem({ id: 3, title: 'C' }),
            ],
          }),
      ],
    ]);

    const { metas } = await getTvpCatalog('series', { search: 'serial', skip: 2 });

    expect(metas.map((m) => m.id)).toEqual(['tvp:3']);
    expect(fetchedUrls()).toEqual([tvpSearchUrl('serial', 'SERIAL')]);
  });

  it('fails soft to { metas: [] } on geo-403 and malformed JSON', async () => {
    route([
      ['/api/products/vods?', () => new Response('{"code":"GEOIP_FILTER_FAILED"}', { status: 403 })],
    ]);
    expect(await getTvpCatalog('series', { skip: 300 })).toEqual({ metas: [] });

    route([['/api/products/vods/search', () => new Response('not json{', { status: 200 })]]);
    expect(await getTvpCatalog('movie', { search: 'xyz' })).toEqual({ metas: [] });
    expect(await getTvpCatalog('series', { search: 'xyz' })).toEqual({ metas: [] });
  });
});

// --- meta ---------------------------------------------------------------------

describe('getTvpMeta', () => {
  it('shapes a movie meta (seconds→minutes runtime, array images, trimmed name, paid flag)', async () => {
    route([
      [
        tvpProductUrl(AD_ASTRA_ID),
        () =>
          jsonResponse({
            id: AD_ASTRA_ID,
            title: ' Ad Astra', // live drift: leading space
            type_: 'VOD',
            payable: true, // the payable movie from the live catalog
            lead: '<p>Fantastyka <b>naukowa</b> z Bradem Pittem.</p>',
            description: '<p>Full description, unused when lead is set.</p>',
            year: 2019,
            duration: 7079, // SECONDS — the live value for Ad Astra
            genres: [{ name: 'Dramat' }],
            actors: [{ name: 'Brad Pitt' }, { name: 'Tommy Lee Jones' }],
            images: {
              '3x4': [{ url: POSTER_URL, source: 'TVP', alt: '', templateUrl: POSTER_TPL }],
              '16x9': [{ url: WIDE_URL, source: 'TVP', alt: '', templateUrl: WIDE_TPL }],
            },
          }),
      ],
    ]);

    const meta = await getTvpMeta('movie', `tvp:${AD_ASTRA_ID}`);

    expect(meta).toEqual({
      id: `tvp:${AD_ASTRA_ID}`,
      type: 'movie',
      name: 'Ad Astra', // trimmed
      poster: POSTER_URL,
      background: WIDE_URL, // no artworks on this detail → images['16x9']
      description: 'Fantastyka naukowa z Bradem Pittem.',
      genres: ['Dramat'],
      year: '2019',
      releaseInfo: '2019',
      runtime: '118 min', // Math.round(7079 / 60)
      cast: ['Brad Pitt', 'Tommy Lee Jones'],
      paid: true, // payable → paid badge
    });
    expect(meta?.videos).toBeUndefined();
    expect(meta?.poster).toMatch(/^https:\/\//);
    expect(fetchedUrls()).toEqual([tvpProductUrl(AD_ASTRA_ID)]);
  });

  it('enumerates series videos ascending by season then episode (listings are newest-first)', async () => {
    route([
      [
        tvpProductUrl(SERIAL_ID),
        () =>
          jsonResponse({
            id: SERIAL_ID,
            title: ' Na sygnale',
            type_: 'SERIAL',
            year: 2017,
            images: {
              '16x9': [{ url: WIDE_URL, source: 'TVP', alt: '', templateUrl: WIDE_TPL }],
            },
            artworks: {
              '16x9': [{ url: ART_URL, source: 'TVP', alt: '', templateUrl: ART_TPL }],
            },
          }),
      ],
      [
        tvpSeasonsUrl(SERIAL_ID),
        () => jsonResponse([{ id: 111, number: 10 }, { id: 222, number: 1 }]), // unsorted seasons
      ],
      // per-season listings arrive NEWEST-FIRST
      [
        tvpEpisodesUrl(SERIAL_ID, 111),
        () =>
          jsonResponse([
            // payable prapremiera — stays in the numbering
            episode({
              id: 3541284,
              number: 962,
              title: ' Odcinek 962',
              payable: true,
              webUrl: `https://vod.tvp.pl/seriale,18/na-sygnale-odcinki,${SERIAL_ID}/odcinek-962,S10E962,3541284`,
            }),
            episode(),
          ]),
      ],
      [
        tvpEpisodesUrl(SERIAL_ID, 222),
        () =>
          jsonResponse([
            episode({ id: 3300003, number: 3, title: 'Odcinek 3', webUrl: 'https://vod.tvp.pl/x,S01E03,3300003' }),
            episode({ id: 3300001, number: 1, title: 'Odcinek 1', webUrl: 'https://vod.tvp.pl/x,S01E01,3300001' }),
          ]),
      ],
    ]);

    const meta = await getTvpMeta('series', 'tvp:277715');

    expect(meta?.name).toBe('Na sygnale');
    expect(meta?.paid).toBe(false); // free serial — no payable/loginRequired
    expect(meta?.poster).toBe(WIDE_URL); // no 3x4 on this detail → 16x9 fallback
    expect(meta?.background).toBe(ART_URL); // artworks['16x9'] preferred over images['16x9']
    expect(meta?.videos).toEqual([
      {
        id: 'tvp:277715:1:1',
        season: 1,
        episode: 1,
        title: 'Odcinek 1',
        thumbnail: WIDE_URL,
        released: '2026-11-24T19:10:00.000Z',
        paid: false,
      },
      {
        id: 'tvp:277715:1:3',
        season: 1,
        episode: 3,
        title: 'Odcinek 3',
        thumbnail: WIDE_URL,
        released: '2026-11-24T19:10:00.000Z',
        paid: false,
      },
      {
        id: 'tvp:277715:10:961',
        season: 10,
        episode: 961,
        title: 'Odcinek 961',
        thumbnail: WIDE_URL,
        released: '2026-11-24T19:10:00.000Z',
        paid: false,
      },
      {
        id: 'tvp:277715:10:962',
        season: 10,
        episode: 962,
        title: 'Odcinek 962', // trimmed
        thumbnail: WIDE_URL,
        released: '2026-11-24T19:10:00.000Z',
        paid: true, // the payable prapremiera
      },
    ]);
    expect(meta?.videos?.[0].thumbnail).toMatch(/^https:\/\//);
    expect(fetchedUrls()).toEqual([
      tvpProductUrl(SERIAL_ID),
      tvpSeasonsUrl(SERIAL_ID),
      tvpEpisodesUrl(SERIAL_ID, 111),
      tvpEpisodesUrl(SERIAL_ID, 222),
    ]);
  });

  it('returns meta with videos: [] when season enumeration fails (geo-403)', async () => {
    route([
      [tvpProductUrl(111222), () => jsonResponse({ id: 111222, title: 'Inny serial', type_: 'SERIAL' })],
      [tvpSeasonsUrl(111222), () => new Response('{"code":"GEOIP_FILTER_FAILED"}', { status: 403 })],
    ]);

    const meta = await getTvpMeta('series', 'tvp:111222');

    expect(meta?.name).toBe('Inny serial');
    expect(meta?.videos).toEqual([]);
  });

  it('returns null when the detail itself fails', async () => {
    route([[tvpProductUrl(4242), () => new Response('{}', { status: 403 })]]);
    expect(await getTvpMeta('movie', 'tvp:4242')).toBeNull();
  });

  it('returns null for non-tvp or malformed ids, without fetching', async () => {
    expect(await getTvpMeta('movie', 'tt0083564')).toBeNull();
    expect(await getTvpMeta('movie', 'tvp:abc')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// --- stream resolve -----------------------------------------------------------

describe('resolveTvpStream', () => {
  it('resolves a movie to the playlist HLS src (HLS first, DASH ignored)', async () => {
    route([[tvpPlaylistUrl(5001), () => jsonResponse(playlistBody)]]);

    const resolved = await resolveTvpStream({ kind: 'movie', productId: 5001 });

    expect(resolved).toEqual({ url: HLS_SRC });
    expect(fetchedUrls()).toEqual([tvpPlaylistUrl(5001)]);
  });

  it('resolves a series episode through seasons → episodes → playlist', async () => {
    route([
      [tvpSeasonsUrl(SERIAL_ID), () => jsonResponse([{ id: SEASON_ID, number: 10 }])],
      [tvpEpisodesUrl(SERIAL_ID, SEASON_ID), () => jsonResponse([episode()])],
      [tvpPlaylistUrl(EPISODE_ID), () => jsonResponse(playlistBody)],
    ]);

    const resolved = await resolveTvpStream({
      kind: 'series',
      serialId: SERIAL_ID,
      season: 10,
      episode: 961,
    });

    expect(resolved).toEqual({ url: HLS_SRC, webUrl: EPISODE_WEBURL });
    expect(fetchedUrls()).toEqual([
      tvpSeasonsUrl(SERIAL_ID),
      tvpEpisodesUrl(SERIAL_ID, SEASON_ID),
      tvpPlaylistUrl(EPISODE_ID),
    ]);
  });

  it('resolves a payable episode to its webUrl, without touching the playlist', async () => {
    route([
      [tvpSeasonsUrl(99001), () => jsonResponse([{ id: 99002, number: 2 }])],
      [
        tvpEpisodesUrl(99001, 99002),
        () => jsonResponse([episode({ id: 777, number: 5, payable: true, webUrl: 'https://vod.tvp.pl/x,S02E05,777' })]),
      ],
    ]);

    const resolved = await resolveTvpStream({ kind: 'series', serialId: 99001, season: 2, episode: 5 });

    expect(resolved).toEqual({ webUrl: 'https://vod.tvp.pl/x,S02E05,777' }); // blocked-but-known
    expect(fetchedUrls()).toHaveLength(2); // seasons + episodes only
  });

  it('resolves a free episode with a source-less playlist to its webUrl', async () => {
    route([
      [tvpSeasonsUrl(99011), () => jsonResponse([{ id: 99012, number: 3 }])],
      [
        tvpEpisodesUrl(99011, 99012),
        () => jsonResponse([episode({ id: 990, number: 7, webUrl: 'https://vod.tvp.pl/x,S03E07,990' })]),
      ],
      [tvpPlaylistUrl(990), () => jsonResponse({ sources: {} })], // 200 OK, no HLS/DASH
    ]);

    const resolved = await resolveTvpStream({ kind: 'series', serialId: 99011, season: 3, episode: 7 });

    expect(resolved).toEqual({ webUrl: 'https://vod.tvp.pl/x,S03E07,990' });
  });

  it('resolves a movie with a source-less playlist to the detail webUrl (failure-path fetch)', async () => {
    route([
      [tvpPlaylistUrl(5002), () => jsonResponse({ sources: {} })],
      [
        tvpProductUrl(5002),
        () => jsonResponse({ id: 5002, title: ' Film płatny', type_: 'VOD', webUrl: 'https://vod.tvp.pl/filmy/x,5002' }),
      ],
    ]);

    const resolved = await resolveTvpStream({ kind: 'movie', productId: 5002 });

    expect(resolved).toEqual({ webUrl: 'https://vod.tvp.pl/filmy/x,5002' });
    expect(fetchedUrls()).toEqual([tvpPlaylistUrl(5002), tvpProductUrl(5002)]); // detail only on failure
  });

  it('resolves null for a missing season', async () => {
    route([[tvpSeasonsUrl(99003), () => jsonResponse([{ id: 99004, number: 1 }])]]);

    const resolved = await resolveTvpStream({ kind: 'series', serialId: 99003, season: 99, episode: 1 });

    expect(resolved).toBeNull();
    expect(fetchedUrls()).toEqual([tvpSeasonsUrl(99003)]);
  });

  it('resolves null on a geo-403 playlist and on a malformed one (no known page URL)', async () => {
    route([[tvpPlaylistUrl(8787), () => new Response('{"code":"GEOIP_FILTER_FAILED"}', { status: 403 })]]);
    // the detail is geo-blocked too (default 404) → nothing known → null
    expect(await resolveTvpStream({ kind: 'movie', productId: 8787 })).toBeNull();

    route([[tvpPlaylistUrl(8788), () => jsonResponse({ nope: true })]]);
    // malformed playlist + unknown detail (default 404) → null
    expect(await resolveTvpStream({ kind: 'movie', productId: 8788 })).toBeNull();
  });

  it('breaks numbering collisions with the webUrl S/E label', async () => {
    route([
      [tvpSeasonsUrl(99007), () => jsonResponse([{ id: 99008, number: 2 }])],
      [
        tvpEpisodesUrl(99007, 99008),
        () =>
          jsonResponse([
            episode({ id: 901, number: 5, webUrl: 'https://vod.tvp.pl/x,S05E305,901' }), // absolute-numbered stray
            episode({ id: 902, number: 5, webUrl: 'https://vod.tvp.pl/x,S02E05,902' }), // the season 2 episode 5
          ]),
      ],
      [tvpPlaylistUrl(902), () => jsonResponse(playlistBody)],
    ]);

    const resolved = await resolveTvpStream({ kind: 'series', serialId: 99007, season: 2, episode: 5 });

    expect(fetchedUrls()).toContain(tvpPlaylistUrl(902)); // label picked the right episode
    expect(resolved?.url).toBe(HLS_SRC);
  });
});

// --- getStreams integration ---------------------------------------------------

describe('getStreams — tvp: branch', () => {
  it('resolves a tvp series id to a direct proxied row with NO TMDB/provider traffic', async () => {
    route([
      [tvpSeasonsUrl(SERIAL_ID), () => jsonResponse([{ id: SEASON_ID, number: 10 }])],
      [tvpEpisodesUrl(SERIAL_ID, SEASON_ID), () => jsonResponse([episode()])],
      [tvpPlaylistUrl(EPISODE_ID), () => jsonResponse(playlistBody)],
      [HLS_SRC, mediaResponse], // the probe of the resolved direct URL
    ]);

    const outcome = await getStreams({
      kind: 'series',
      serialId: SERIAL_ID,
      season: 10,
      episode: 961,
    });

    expect(outcome.warnings).toEqual([]);
    expect(outcome.streams).toHaveLength(1);
    const s = outcome.streams[0];
    expect(s.url).toContain('/proxy?u=');
    expect(s.externalUrl).toBeUndefined();
    expect(s.name).toBe('PolHTTP\n—\ntvp');
    expect(s.title).toContain('TVP VOD (S10E961)'); // TVP-native S/E surfaced
    // stable group across episodes → Stremio's Next button loads the next
    // episode's matching row without dropping to the sources screen
    expect(s.behaviorHints?.bingeGroup).toBe('polhttp-tvp-na-pl');
    // TVP-only traffic: seasons + episodes + playlist + the media probe
    expect(fetchedUrls()).toEqual([
      tvpSeasonsUrl(SERIAL_ID),
      tvpEpisodesUrl(SERIAL_ID, SEASON_ID),
      tvpPlaylistUrl(EPISODE_ID),
      HLS_SRC,
    ]);
    expect(fetchedUrls().some((u) => /tmdb|themoviedb|cda\.pl|filman|ekino|seriale\.vip/i.test(u))).toBe(false);
  });

  it('fail-softs a payable movie to an external vod.tvp.pl row (webUrl via the failure-path detail fetch)', async () => {
    route([
      [tvpPlaylistUrl(AD_ASTRA_ID), () => jsonResponse({ sources: {} })], // payable → no sources
      [
        tvpProductUrl(AD_ASTRA_ID),
        () => jsonResponse({ id: AD_ASTRA_ID, title: ' Ad Astra', type_: 'VOD', webUrl: MOVIE_WEBURL }),
      ],
    ]);

    const outcome = await getStreams({ kind: 'movie', productId: AD_ASTRA_ID });

    expect(outcome.warnings).toEqual([]);
    expect(outcome.streams).toHaveLength(1);
    const s = outcome.streams[0];
    expect(s.externalUrl).toBe(MOVIE_WEBURL);
    expect(s.url).toBeUndefined();
    expect(s.name).toBe('PolHTTP\n—\ntvp');
    expect(s.title).toContain('TVP VOD (płatne)'); // clearly marked as paid
    expect(s.title).toContain('(open in browser)');
    expect(s.behaviorHints?.bingeGroup).toBeUndefined(); // paywall breaks the binge chain
    // playlist first, then the single failure-path detail fetch for the page URL
    expect(fetchedUrls()).toEqual([tvpPlaylistUrl(AD_ASTRA_ID), tvpProductUrl(AD_ASTRA_ID)]);
    expect(fetchedUrls().some((u) => /tmdb|themoviedb/i.test(u))).toBe(false);
  });

  it('fail-softs a payable episode to an external row with the listing webUrl', async () => {
    route([
      [tvpSeasonsUrl(99009), () => jsonResponse([{ id: 99010, number: 2 }])],
      [
        tvpEpisodesUrl(99009, 99010),
        () =>
          jsonResponse([
            episode({ id: 888, number: 5, payable: true, title: ' Prapremiera', webUrl: 'https://vod.tvp.pl/x,S02E05,888' }),
          ]),
      ],
    ]);

    const outcome = await getStreams({ kind: 'series', serialId: 99009, season: 2, episode: 5 });

    expect(outcome.warnings).toEqual([]);
    expect(outcome.streams).toHaveLength(1);
    const s = outcome.streams[0];
    expect(s.externalUrl).toBe('https://vod.tvp.pl/x,S02E05,888');
    expect(s.url).toBeUndefined();
    expect(s.title).toContain('TVP VOD (płatne) (S02E05)'); // S/E kept on the paid row
    expect(s.behaviorHints?.bingeGroup).toBeUndefined(); // paywall breaks the binge chain
    // seasons + episodes only — the locked episode never reaches the playlist
    expect(fetchedUrls()).toEqual([tvpSeasonsUrl(99009), tvpEpisodesUrl(99009, 99010)]);
  });

  it('fail-softs a geo-403 playlist with no known page URL to [] and caches the empty outcome', async () => {
    route([
      [tvpPlaylistUrl(556677), () => new Response('{"code":"GEOIP_FILTER_FAILED"}', { status: 403 })],
      // the detail is geo-blocked too (default 404) — nothing to surface
    ]);

    const outcome = await getStreams({ kind: 'movie', productId: 556677 });

    expect(outcome).toEqual({ streams: [], warnings: [] });
    // the failure path still tried the detail for a page URL before giving up
    expect(fetchedUrls()).toEqual([tvpPlaylistUrl(556677), tvpProductUrl(556677)]);

    // second identical request is served from the stream cache
    const calls = fetchMock.mock.calls.length;
    const again = await getStreams({ kind: 'movie', productId: 556677 });
    expect(again).toEqual({ streams: [], warnings: [] });
    expect(fetchMock.mock.calls.length).toBe(calls);
  });

  it('fail-softs an unresolvable series (missing season) without any provider sweep', async () => {
    route([[tvpSeasonsUrl(99005), () => jsonResponse([{ id: 99006, number: 1 }])]]);

    const outcome = await getStreams({ kind: 'series', serialId: 99005, season: 7, episode: 1 });

    expect(outcome).toEqual({ streams: [], warnings: [] });
    expect(fetchedUrls()).toEqual([tvpSeasonsUrl(99005)]);
  });
});

// --- one tt: regression -------------------------------------------------------

describe('getStreams — tt: regression', () => {
  it('still routes tt: ids down the TMDB pipeline (never the tvp branch)', async () => {
    route([[/api\.themoviedb\.org/, () => new Response('{"not_found": true}', { status: 404 })]]);

    // a tt: id whose TMDB identity misses → the pipeline's id error —
    // never the tvp branch's fail-soft []
    await expect(getStreams({ type: 'movie', imdbId: 'tt0083564' })).rejects.toThrow();

    // the tvp surface never intercepted the id: zero vod.tvp.pl traffic
    expect(fetchedUrls().some((u) => u.includes('vod.tvp.pl'))).toBe(false);
  });
});

// --- tvpFetchText retry ---------------------------------------------------------

describe('tvpFetchText retry (inherited by every tvp surface)', () => {
  it('retries a 5xx once, then resolves — 2 attempts on the same URL', async () => {
    route([[tvpPlaylistUrl(5003), () => jsonResponse(playlistBody)]]);
    fetchMock.mockImplementationOnce(async () => new Response('{"error":"internal"}', { status: 500 }));

    const resolved = await resolveTvpStream({ kind: 'movie', productId: 5003 });

    expect(resolved).toEqual({ url: HLS_SRC });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchedUrls()).toEqual([tvpPlaylistUrl(5003), tvpPlaylistUrl(5003)]);
  });

  it('retries a 429 once, then resolves', async () => {
    route([[tvpPlaylistUrl(5004), () => jsonResponse(playlistBody)]]);
    fetchMock.mockImplementationOnce(async () => new Response('{"error":"rate limited"}', { status: 429 }));

    const resolved = await resolveTvpStream({ kind: 'movie', productId: 5004 });

    expect(resolved).toEqual({ url: HLS_SRC });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchedUrls()).toEqual([tvpPlaylistUrl(5004), tvpPlaylistUrl(5004)]);
  });

  it('retries once when the first attempt throws (network blip)', async () => {
    route([
      [tvpSeasonsUrl(SERIAL_ID), () => jsonResponse([{ id: SEASON_ID, number: 10 }])],
      [tvpEpisodesUrl(SERIAL_ID, SEASON_ID), () => jsonResponse([episode()])],
      [tvpPlaylistUrl(EPISODE_ID), () => jsonResponse(playlistBody)],
    ]);
    fetchMock.mockImplementationOnce(async () => {
      throw new TypeError('fetch failed'); // undici-style network error
    });

    const resolved = await resolveTvpStream({
      kind: 'series',
      serialId: SERIAL_ID,
      season: 10,
      episode: 961,
    });

    expect(resolved).toEqual({ url: HLS_SRC, webUrl: EPISODE_WEBURL });
    expect(fetchedUrls()).toEqual([
      tvpSeasonsUrl(SERIAL_ID), // attempt 1 — threw, transient → retry
      tvpSeasonsUrl(SERIAL_ID), // attempt 2 — ok, pipeline continues
      tvpEpisodesUrl(SERIAL_ID, SEASON_ID),
      tvpPlaylistUrl(EPISODE_ID),
    ]);
  });

  it('fails fast on terminal 4xx — exactly one fetch, empty outcome, no retry', async () => {
    route([[tvpSeasonsUrl(81001), () => new Response('{"code":"GEOIP_FILTER_FAILED"}', { status: 403 })]]);

    const outcome = await getStreams({ kind: 'series', serialId: 81001, season: 1, episode: 1 });

    expect(outcome).toEqual({ streams: [], warnings: [] });
    // geo-403 is deterministic — a retry would just burn another 5s
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchedUrls()).toEqual([tvpSeasonsUrl(81001)]);
  });
});

// --- tvp: stream-cache TTL --------------------------------------------------------

describe('getStreams — tvp: stream-cache TTL', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('negative-caches an empty tvp outcome for ~60s (not 5min), then re-fetches', async () => {
    // a lone seasons 403 → unresolvable series → { streams: [] }, one tvp
    // call per resolve (no detail/meta fetch on this path)
    route([[tvpSeasonsUrl(82001), () => new Response('{"code":"GEOIP_FILTER_FAILED"}', { status: 403 })]]);

    const first = await getStreams({ kind: 'series', serialId: 82001, season: 1, episode: 1 });
    expect(first).toEqual({ streams: [], warnings: [] });
    expect(fetchedUrls()).toEqual([tvpSeasonsUrl(82001)]);
    const afterFirst = fetchMock.mock.calls.length;

    // +59s: still negative-cached — TVP is not re-asked
    vi.advanceTimersByTime(59_000);
    expect(await getStreams({ kind: 'series', serialId: 82001, season: 1, episode: 1 })).toEqual({
      streams: [],
      warnings: [],
    });
    expect(fetchMock.mock.calls.length).toBe(afterFirst);

    // +61s total: the 60s TTL expired — the resolve pipeline runs again
    vi.advanceTimersByTime(2_000);
    expect(await getStreams({ kind: 'series', serialId: 82001, season: 1, episode: 1 })).toEqual({
      streams: [],
      warnings: [],
    });
    expect(fetchMock.mock.calls.length).toBe(afterFirst + 1);
    expect(fetchedUrls()).toEqual([tvpSeasonsUrl(82001), tvpSeasonsUrl(82001)]);
  });

  it('keeps a SUCCESS tvp outcome cached for the full 30min', async () => {
    route([
      [tvpSeasonsUrl(313131), () => jsonResponse([{ id: 313132, number: 10 }])],
      [tvpEpisodesUrl(313131, 313132), () => jsonResponse([episode()])],
      [tvpPlaylistUrl(EPISODE_ID), () => jsonResponse(playlistBody)],
      [HLS_SRC, mediaResponse], // the probe of the resolved direct URL
    ]);

    const first = await getStreams({ kind: 'series', serialId: 313131, season: 10, episode: 961 });
    expect(first.streams).toHaveLength(1);
    const afterFirst = fetchMock.mock.calls.length;

    // +29:59 — inside the 30min SUCCESS TTL: no re-fetch
    vi.advanceTimersByTime(29 * 60 * 1000 + 59_000);
    const cached = await getStreams({ kind: 'series', serialId: 313131, season: 10, episode: 961 });
    expect(cached.streams).toHaveLength(1);
    expect(fetchMock.mock.calls.length).toBe(afterFirst);

    // past 30min: expired — the full pipeline (seasons + episodes + playlist + probe) again
    vi.advanceTimersByTime(2_000);
    const fresh = await getStreams({ kind: 'series', serialId: 313131, season: 10, episode: 961 });
    expect(fresh.streams).toHaveLength(1);
    expect(fetchMock.mock.calls.length).toBe(afterFirst + 4);
  });
});
