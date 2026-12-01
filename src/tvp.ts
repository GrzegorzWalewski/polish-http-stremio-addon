/**
 * TVP-native catalog/meta/stream surface — vod.tvp.pl's own ids (`tvp:`).
 *
 * TVP numbers seasons/episodes differently than TMDB (daily soaps count
 * episodes continuously, e.g. "Na sygnale" S10E961), so the TVP Seriale /
 * TVP Filmy catalogs keep TVP's numbering end-to-end: catalog → meta
 * videos → stream ids. tvp: ids carry no TMDB identity — streams resolve
 * straight to one pre-signed HLS/DASH row, no provider sweep.
 *
 * Every handler fail-softs: geo-403 abroad (some titles are PL-only),
 * malformed JSON and network errors all degrade to empty metas / empty
 * videos / no stream — never a 5xx. Payable / login-locked items come
 * back as their vod.tvp.pl page URL and surface an external row instead
 * of a dead-end [].
 */

import {
  TVP_CATEGORY_MOVIES,
  TVP_CATEGORY_SERIES,
  parseTvpPlaylist,
  tvpCatalogUrl,
  tvpEpisodesUrl,
  tvpPlaylistUrl,
  tvpProductUrl,
  tvpSearchUrl,
  tvpSeasonsUrl,
  type TvpEpisode,
  type TvpSearchItem,
  type TvpSeason,
} from 'movies-series-fetcher/lib';
import { TtlCache, SingleFlight } from './cache.js';
import type { StremioType } from './stremio.js';

/** browser UA — the TVP API's only requirement (fetchPage's default) */
const TVP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

/** per-attempt fetch timeout — 2 attempts ≈ the old single 10s worst case */
const TVP_ATTEMPT_TIMEOUT_MS = 5_000;
/** attempts per tvpFetchText call: 1 try + 1 retry on transient blips */
const TVP_MAX_ATTEMPTS = 2;

/** catalog page size — the API's default and maximum */
const TVP_PAGE_SIZE = 100;

const CATALOG_TTL_MS = 30 * 60 * 1000;
const CATALOG_EMPTY_TTL_MS = 5 * 60 * 1000;
/** a series meta costs 1 + nSeasons API calls — cache shaped details 6h */
const META_TTL_MS = 6 * 60 * 60 * 1000;

// --- id scheme ---------------------------------------------------------------

export interface TvpMovieId {
  kind: 'movie';
  productId: number;
}

export interface TvpSeriesId {
  kind: 'series';
  serialId: number;
  season: number;
  episode: number;
}

export type ParsedTvpStreamId = TvpMovieId | TvpSeriesId;

/** True for ids in this addon's TVP-native namespace. */
export function isTvpId(id: string): boolean {
  return id.startsWith('tvp:');
}

/**
 * `tvp:{vodId}` → movie, `tvp:{serialId}:{season}:{episode}` → series.
 * Tolerates the `.json` suffix and Stremio's percent-encoded colons,
 * mirroring parseStreamId; anything else → null.
 */
export function parseTvpStreamId(raw: string): ParsedTvpStreamId | null {
  let rest = raw.replace(/\.json$/i, '');
  try {
    rest = decodeURIComponent(rest);
  } catch {
    /* keep raw */
  }
  if (!isTvpId(rest)) return null;
  const body = rest.slice('tvp:'.length);
  const movie = /^(\d+)$/.exec(body);
  if (movie) return { kind: 'movie', productId: Number(movie[1]) };
  const series = /^(\d+):(\d+):(\d+)$/.exec(body);
  if (series) {
    return {
      kind: 'series',
      serialId: Number(series[1]),
      season: Number(series[2]),
      episode: Number(series[3]),
    };
  }
  return null;
}

// --- fetch plumbing ----------------------------------------------------------

/**
 * GET a TVP API url as text — null on any failure (never throws).
 * Transient failures (network error, timeout, 429, 5xx) get exactly one
 * retry; deterministic 4xx (geo-403, expired ids) fail fast — retrying
 * can't change a verdict.
 */
async function tvpFetchText(url: string): Promise<string | null> {
  for (let attempt = 1; attempt <= TVP_MAX_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': TVP_UA, Accept: 'application/json' },
        redirect: 'follow',
        signal: AbortSignal.timeout(TVP_ATTEMPT_TIMEOUT_MS),
      });
      if (res.ok) return await res.text();
      // geo-403 / expired id / other 4xx — deterministic, fail fast
      if (res.status !== 429 && res.status < 500) return null;
    } catch {
      /* network / timeout — transient, fall through to the retry */
    }
  }
  return null; // transient on every attempt — callers fail-soft
}

/** GET a TVP API url → parsed JSON, or null on any failure. */
async function tvpFetchJson(url: string): Promise<unknown> {
  const text = await tvpFetchText(url);
  if (text == null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// --- shaping helpers ---------------------------------------------------------

/**
 * First templateUrl of `item[collection][shape]` — TVP ships every image
 * group as an ARRAY of `{url, templateUrl, source, alt}` entries, not a
 * single object (probed live, 2026-11-30).
 */
function tvpImageTemplate(
  item: Record<string, unknown>,
  collection: 'images' | 'artworks',
  shape: '3x4' | '16x9'
): string | undefined {
  const groups = item[collection];
  if (typeof groups !== 'object' || groups === null) return undefined;
  const list = (groups as Record<string, unknown>)[shape];
  if (!Array.isArray(list)) return undefined;
  for (const entry of list) {
    const tpl = (entry as { templateUrl?: unknown } | null)?.templateUrl;
    if (typeof tpl === 'string' && tpl.length > 0) return tpl;
  }
  return undefined;
}

/**
 * Materialize a TVP image template: tokens embed their default size
 * (`{width:560}` / `{height:746}` — the embedded default is kept) and the
 * URLs are scheme-relative (`//s.tvp.pl/…`) → absolute https.
 */
function tvpImageUrl(tpl: string | undefined): string | undefined {
  if (tpl == null || tpl.length === 0) return undefined;
  const url = tpl.replace(/\{width:(\d+)\}/g, '$1').replace(/\{height:(\d+)\}/g, '$1');
  return url.startsWith('//') ? `https:${url}` : url;
}

/** portrait poster (images['3x4'] preferred, images['16x9'] fallback) */
function tvpPoster(item: Record<string, unknown>): string | undefined {
  return (
    tvpImageUrl(tvpImageTemplate(item, 'images', '3x4')) ??
    tvpImageUrl(tvpImageTemplate(item, 'images', '16x9'))
  );
}

/** wide background (artworks['16x9'] preferred — width_1920 variants) */
function tvpBackground(item: Record<string, unknown>): string | undefined {
  return (
    tvpImageUrl(tvpImageTemplate(item, 'artworks', '16x9')) ??
    tvpImageUrl(tvpImageTemplate(item, 'images', '16x9'))
  );
}

/** episode thumbnail — the listing's images['16x9'] entry */
function tvpThumbnail(item: Record<string, unknown>): string | undefined {
  return tvpImageUrl(tvpImageTemplate(item, 'images', '16x9'));
}

/** TVP durations are SECONDS (Ad Astra: 7079 → '118 min') */
function tvpRuntime(duration: unknown): string | undefined {
  if (typeof duration !== 'number' || !Number.isFinite(duration) || duration <= 0) return undefined;
  return `${Math.round(duration / 60)} min`;
}

/** TVP titles drift with leading spaces (' Ad Astra') — trim before emitting */
function tvpTitle(title: string | undefined | null): string | undefined {
  const t = title?.trim();
  return t != null && t.length > 0 ? t : undefined;
}

/** genre names — the detail's mainCategory name is the fallback */
function tvpGenres(it: {
  genres?: Array<{ name?: string } | undefined>;
  mainCategory?: { name?: string };
}): string[] {
  const names = (it.genres ?? [])
    .map((g) => g?.name)
    .filter((n): n is string => typeof n === 'string' && n.length > 0);
  if (names.length > 0) return names;
  const main = it.mainCategory?.name;
  return typeof main === 'string' && main.length > 0 ? [main] : [];
}

/** detail HTML (lead/description) → plain text */
function stripHtml(s: string | undefined): string | undefined {
  if (typeof s !== 'string' || s.length === 0) return undefined;
  const text = s
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > 0 ? text : undefined;
}

/** cast names from actors/persons — skipped when the shapes don't fit */
function tvpCast(d: Record<string, unknown>): string[] | undefined {
  for (const key of ['actors', 'persons'] as const) {
    const arr = d[key];
    if (!Array.isArray(arr)) continue;
    const names = arr
      .map((p) => (typeof p === 'object' && p !== null ? (p as { name?: unknown }).name : undefined))
      .filter((n): n is string => typeof n === 'string' && n.length > 0);
    if (names.length > 0) return names;
  }
  return undefined;
}

/** search/listing type drift: detail bodies use `type_`, some lists `type` */
function tvpItemIsType(it: TvpSearchItem, type: StremioType): boolean {
  const want = type === 'series' ? 'SERIAL' : 'VOD';
  return (it.type_ ?? it.type ?? '') === want;
}

/** catalog item narrowed to the fields every meta needs */
type TvpCatalogItem = TvpSearchItem & { id: number | string; title: string };

function isUsableItem(it: TvpSearchItem): it is TvpCatalogItem {
  return it.id != null && typeof it.title === 'string' && it.title.trim().length > 0;
}

// --- catalog -----------------------------------------------------------------

export interface TvpCatalogOptions {
  /** items to skip: paging offset for listings, local slice for search */
  skip?: number;
  search?: string;
}

export interface TvpMetaPreview {
  id: string;
  type: StremioType;
  name: string;
  poster?: string;
  description?: string;
  genres?: string[];
  releaseInfo?: string;
  runtime?: string;
  /**
   * Non-standard extra — Stremio ignores unknown JSON fields. True when
   * TVP flags the item payable (paid premiere) or loginRequired (needs a
   * TVP account): "not watchable for free". The companion website renders
   * its paid badge from this.
   */
  paid?: boolean;
}

const catalogCache = new TtlCache<{ metas: TvpMetaPreview[] }>();
const catalogFlight = new SingleFlight();

/**
 * TVP Seriale / TVP Filmy listing as Stremio preview metas. Search hits
 * the unpaginated search endpoint (skip is a local slice; serials only
 * ever surface in /search/SERIAL, movies in /search/VOD); without one it
 * pages the category listing (18 seriale / 136 filmy). Payable items
 * stay browsable — their streams fail soft to an external row.
 */
export async function getTvpCatalog(
  type: StremioType,
  opts: TvpCatalogOptions = {}
): Promise<{ metas: TvpMetaPreview[] }> {
  const skip = Math.max(0, opts.skip ?? 0);
  const search = opts.search?.trim() || undefined;
  const key = `catalog:${type}:${search ?? '-'}:${skip}`;

  const cached = catalogCache.get(key);
  if (cached) return cached;

  return await catalogFlight.run(key, async () => {
    const metas = await fetchTvpCatalog(type, skip, search);
    const out = { metas };
    catalogCache.set(key, out, metas.length > 0 ? CATALOG_TTL_MS : CATALOG_EMPTY_TTL_MS);
    return out;
  });
}

async function fetchTvpCatalog(
  type: StremioType,
  skip: number,
  search: string | undefined
): Promise<TvpMetaPreview[]> {
  let items: TvpSearchItem[];
  if (search) {
    // search endpoint has no server paging — skip is a local slice.
    // Serials NEVER appear in /search/VOD — series search must hit
    // /search/SERIAL; movies stay on /search/VOD.
    const data = await tvpFetchJson(tvpSearchUrl(search, type === 'series' ? 'SERIAL' : 'VOD'));
    const arr = (data as { items?: unknown } | null)?.items;
    items = Array.isArray(arr) ? (arr as TvpSearchItem[]) : [];
  } else {
    const data = await tvpFetchJson(
      tvpCatalogUrl(
        type === 'series' ? TVP_CATEGORY_SERIES : TVP_CATEGORY_MOVIES,
        skip,
        TVP_PAGE_SIZE
      )
    );
    const arr = (data as { items?: unknown } | null)?.items;
    items = Array.isArray(arr) ? (arr as TvpSearchItem[]) : [];
  }

  const usable = items
    .filter((it) => tvpItemIsType(it, type))
    .filter(isUsableItem);
  return (search ? usable.slice(skip) : usable).map((it) => toMetaPreview(it, type));
}

function toMetaPreview(it: TvpCatalogItem, type: StremioType): TvpMetaPreview {
  return {
    id: `tvp:${it.id}`,
    type,
    name: it.title.trim(),
    poster: tvpPoster(it),
    description: typeof it.lead === 'string' ? it.lead : undefined,
    genres: tvpGenres(it),
    releaseInfo: it.year != null ? String(it.year) : undefined,
    runtime: tvpRuntime(it.duration),
    paid: it.payable === true || it.loginRequired === true,
  };
}

// --- meta ---------------------------------------------------------------------

export interface TvpVideo {
  id: string;
  season: number;
  episode: number;
  title?: string;
  thumbnail?: string;
  released?: string;
  /** non-standard extra — this episode is payable/loginRequired */
  paid?: boolean;
}

export interface TvpMetaDetail {
  id: string;
  type: StremioType;
  name: string;
  poster?: string;
  background?: string;
  description?: string;
  year?: string;
  releaseInfo?: string;
  runtime?: string;
  genres?: string[];
  cast?: string[];
  /** series only: seasons → episodes, TVP-native numbering (incl. payable) */
  videos?: TvpVideo[];
  /** non-standard extra — same paid semantics as preview metas */
  paid?: boolean;
}

const metaCache = new TtlCache<TvpMetaDetail>();
const metaFlight = new SingleFlight();

/**
 * Meta detail for a tvp: id — series ids are serial ids, movie ids are VOD
 * product ids. Series metas enumerate every season's episodes with TVP's
 * own numbering (daily soaps count continuously — S10E961 is number 961),
 * payable episodes included: numbering completeness is the point of the
 * TVP catalogs. Enumeration failures degrade to videos: []; a failed
 * detail is a miss (null) — the route serves it as an empty meta.
 */
export async function getTvpMeta(
  type: StremioType,
  tvpId: string
): Promise<TvpMetaDetail | null> {
  let id: string;
  const raw = tvpId.replace(/\.json$/i, '');
  try {
    id = decodeURIComponent(raw);
  } catch {
    id = raw;
  }
  const productId = /^tvp:(\d+)/.exec(id)?.[1];
  if (!productId) return null;

  const key = `meta:${type}:${productId}`;
  const cached = metaCache.get(key);
  if (cached) return cached;

  return await metaFlight.run(key, async () => {
    const detail = await fetchTvpMetaDetail(type, productId);
    if (detail) metaCache.set(key, detail, META_TTL_MS);
    return detail; // misses are not cached — single flight still collapses them
  });
}

async function fetchTvpMetaDetail(
  type: StremioType,
  productId: string
): Promise<TvpMetaDetail | null> {
  const data = await tvpFetchJson(tvpProductUrl(productId));
  const d = data as TvpSearchItem | null;
  const name = tvpTitle(typeof d?.title === 'string' ? d.title : undefined);
  if (!d || !name) return null;

  const meta: TvpMetaDetail = {
    id: `tvp:${productId}`,
    type,
    name,
    poster: tvpPoster(d),
    background: tvpBackground(d),
    description: stripHtml(
      typeof d.lead === 'string' && d.lead.length > 0 ? d.lead : d.description
    ),
    genres: tvpGenres(d),
    year: d.year != null ? String(d.year) : undefined,
    releaseInfo: d.year != null ? String(d.year) : undefined,
    runtime: tvpRuntime(d.duration),
    cast: tvpCast(d),
    paid: d.payable === true || d.loginRequired === true,
  };
  if (type === 'series') {
    meta.videos = await fetchTvpVideos(productId);
  }
  return meta;
}

/**
 * Seasons → episodes. Listings arrive NEWEST-FIRST (S10 of serial 277715
 * opens at odc. 965), so the result is sorted ascending by season then
 * episode for Stremio. Entries missing an id or number are skipped —
 * they cannot be addressed by stream ids.
 */
async function fetchTvpVideos(serialId: string): Promise<TvpVideo[]> {
  const videos: TvpVideo[] = [];
  const seasonsData = await tvpFetchJson(tvpSeasonsUrl(serialId));
  const seasons = Array.isArray(seasonsData) ? (seasonsData as TvpSeason[]) : [];
  for (const season of seasons) {
    if (season.id == null || season.number == null) continue;
    const epsData = await tvpFetchJson(tvpEpisodesUrl(serialId, season.id));
    const episodes = Array.isArray(epsData) ? (epsData as TvpEpisode[]) : [];
    for (const ep of episodes) {
      if (ep.id == null || ep.number == null) continue;
      videos.push({
        id: `tvp:${serialId}:${season.number}:${ep.number}`,
        season: season.number,
        episode: ep.number,
        title: tvpTitle(ep.title),
        thumbnail: tvpThumbnail(ep),
        released: tvpReleased(ep),
        paid: ep.payable === true || ep.loginRequired === true,
      });
    }
  }
  videos.sort((a, b) => a.season - b.season || a.episode - b.episode);
  return videos;
}

/** episode.since (air date) when parseable, else absent */
function tvpReleased(ep: TvpEpisode): string | undefined {
  const since = ep.since;
  if (typeof since !== 'string' || since.length === 0) return undefined;
  return Number.isNaN(Date.parse(since)) ? undefined : since;
}

// --- stream resolve -----------------------------------------------------------

export interface TvpResolvedStream {
  /** pre-signed direct HLS/DASH src (bare-playable, ~1 day validity) */
  url?: string;
  /**
   * vod.tvp.pl page URL of the matched item, emitted alone when playback
   * is blocked (payable / loginRequired / source-less playlist) so the
   * surface can fail-soft to an external row instead of a dead-end [].
   * Series episodes carry it in the listing; movies fetch it from the
   * product detail — one request, made on the failure path only.
   */
  webUrl?: string;
}

/**
 * tvp: stream id → direct source. Movies resolve by product id; series go
 * seasons → episode (TVP-native numbers, exact match against the same
 * listing that produced them) → playlist. Blocked items (payable,
 * loginRequired, source-less playlist) come back as {webUrl} — the
 * item's vod.tvp.pl page. Hard misses (missing season/episode, and
 * geo-403s that hide even the page URL) → null.
 */
export async function resolveTvpStream(
  parsed: ParsedTvpStreamId
): Promise<TvpResolvedStream | null> {
  try {
    if (parsed.kind === 'movie') {
      const url = await playlistSrc(parsed.productId);
      if (url) return { url };
      // payable / geo-locked / expired: the detail still names the page
      const webUrl = await tvpMovieWebUrl(parsed.productId);
      return webUrl ? { webUrl } : null;
    }

    const season = await findTvpSeason(parsed.serialId, parsed.season);
    if (!season?.id) return null;
    const epsData = await tvpFetchJson(tvpEpisodesUrl(parsed.serialId, season.id));
    const episodes = Array.isArray(epsData) ? (epsData as TvpEpisode[]) : [];
    const ep = pickTvpEpisode(episodes, parsed);
    if (!ep || ep.id == null) return null;
    if (ep.payable === true || ep.loginRequired === true) {
      // locked episodes never touch the playlist — the page URL is in hand
      return ep.webUrl ? { webUrl: ep.webUrl } : null;
    }
    const url = await playlistSrc(ep.id);
    if (url) return ep.webUrl ? { url, webUrl: ep.webUrl } : { url };
    // source-less / geo-blocked playlist: still a known page
    return ep.webUrl ? { webUrl: ep.webUrl } : null;
  } catch {
    return null; // defensive — nothing above is expected to throw
  }
}

/** product detail → the item's vod.tvp.pl page URL (failure path only) */
async function tvpMovieWebUrl(productId: number | string): Promise<string | null> {
  const data = await tvpFetchJson(tvpProductUrl(productId));
  const webUrl = (data as { webUrl?: unknown } | null)?.webUrl;
  return typeof webUrl === 'string' && webUrl.length > 0 ? webUrl : null;
}

async function findTvpSeason(
  serialId: number,
  seasonNumber: number
): Promise<TvpSeason | undefined> {
  const data = await tvpFetchJson(tvpSeasonsUrl(serialId));
  const seasons = Array.isArray(data) ? (data as TvpSeason[]) : [];
  return seasons.find((s) => s.number === seasonNumber && s.id != null);
}

/**
 * Exact number match (the request numbers come from this same listing).
 * When two episodes share the number (numbering-convention collision), the
 * webUrl S/E label ("…,S10E961,…") picks the right one.
 */
function pickTvpEpisode(
  episodes: TvpEpisode[],
  target: { season: number; episode: number }
): TvpEpisode | undefined {
  const matches = episodes.filter((e) => e.number === target.episode && e.id != null);
  if (matches.length <= 1) return matches[0];
  return (
    matches.find((e) => {
      const label = /S(\d+)E(\d+)/.exec(e.webUrl ?? '');
      return (
        !!label && Number(label[1]) === target.season && Number(label[2]) === target.episode
      );
    }) ?? matches[0]
  );
}

/** playlist → signed HLS/DASH src (HLS first, DASH fallback) */
async function playlistSrc(productId: number | string): Promise<string | null> {
  const text = await tvpFetchText(tvpPlaylistUrl(productId));
  return text == null ? null : parseTvpPlaylist(text);
}
