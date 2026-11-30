import {
  providers,
  safeProviderSearch,
  resolveMediaDetailsFromImdb,
  resolveAbsoluteEpisode,
  resolveEmbed,
  classifyStreamUrl,
  TmdbAuthError,
  type MediaResult,
  type StreamResult,
} from 'movies-series-fetcher/lib';
import { TtlCache, SingleFlight } from './cache.js';
import { PROBE_TIMEOUT_MS, probeMediaUrl, warmUp } from './proxy.js';
import {
  StreamIdError,
  isDirectUrl,
  type ParsedStreamId,
  type StremioStream,
  type StreamMeta,
  toStremioStreams,
} from './stremio.js';
import { resolveTvpStream, type ParsedTvpStreamId } from './tvp.js';

/**
 * Ceiling per provider. On the server CPU a cold FlareSolverr solve takes
 * 75-80s — it NEVER fits in-request there, but the solve keeps running in
 * the background and its cookies are cached for the next request, so a
 * smaller ceiling only bounds worst-case latency (60s ceiling = every
 * request behind a slow provider stalled a full minute).
 */
const PROVIDER_TIMEOUT_MS = 40_000;
/** Embed resolvers: the byse PoW solve is ~0.7s on a fast CPU but 3-5s on
 * the weak server under concurrent load — a 5s ceiling made warm-cookie
 * byse embeds flaky MISSes (rows degraded to external). */
const EMBED_TIMEOUT_MS = 10_000;
const RESOLVE_STAGE_BUDGET_MS = 16_000;
const ABSOLUTE_EPISODE_TTL_MS = 6 * 60 * 60 * 1000;
const SUCCESS_TTL_MS = 30 * 60 * 1000;
const ALL_WARNED_TTL_MS = 5 * 60 * 1000;
/**
 * Empty tvp: outcomes are usually one transient TVP blip, not a verdict —
 * re-probe after a minute instead of poisoning the episode id for 5 min.
 */
const TVP_EMPTY_TTL_MS = 60_000;

export class UpstreamNotFoundError extends Error {
  constructor(imdbId: string) {
    super(`No TMDB entry found for ${imdbId}`);
    this.name = 'UpstreamNotFoundError';
  }
}

export interface StreamOutcome {
  streams: StremioStream[];
  warnings: string[];
}

const streamCache = new TtlCache<StreamOutcome>();
const flight = new SingleFlight();

/** Rows carrying playback headers are provider/resolver-verified media. */
function hasHeaders(r: StreamResult): boolean {
  return !!r.headers && Object.keys(r.headers).length > 0;
}

/** Recent provider warnings — surfaced by /healthz for debugging. */
export const lastWarnings: { at: number; text: string }[] = [];

function recordWarnings(warnings: string[]): void {
  for (const w of warnings) {
    lastWarnings.unshift({ at: Date.now(), text: w });
  }
  lastWarnings.length = Math.min(lastWarnings.length, 50);
}

/** Number of cached stream outcomes (for /healthz). */
export function streamCacheSize(): number {
  return streamCache.size;
}

/** Absolute episode lookup cached per tmdbId:season:episode for 6h. */
const absEpCache = new TtlCache<number>();

async function absoluteEpisodeFor(
  media: MediaResult,
  season: number,
  episode: number
): Promise<number | undefined> {
  if (season === 1) return episode; // sum of prior seasons is 0
  const key = `${media.tmdbId}:${season}:${episode}`;
  const cached = absEpCache.get(key);
  if (cached !== undefined) return cached;
  const abs = (await resolveAbsoluteEpisode(media.tmdbId, season, episode)) ?? undefined;
  if (abs !== undefined) absEpCache.set(key, abs, ABSOLUTE_EPISODE_TTL_MS);
  return abs;
}

async function runProviders(
  media: MediaResult,
  parsed: ParsedStreamId
): Promise<{ results: StreamResult[]; warnings: string[] }> {
  console.log(
    `${new Date().toISOString()} media: ${media.imdbId} "${media.plTitle}" / "${media.originalTitle}" ${media.year} ${media.type}`
  );
  const absoluteEpisode =
    parsed.season && parsed.episode
      ? await absoluteEpisodeFor(media, parsed.season, parsed.episode)
      : undefined;

  const attempts = await Promise.all(
    providers.map(async (prov) => {
      const t0 = performance.now();
      const a = await safeProviderSearch(
        prov.name,
        () =>
          prov.search({
            imdbId: media.imdbId,
            type: media.type,
            title: media.plTitle,
            originalTitle: media.originalTitle,
            year: media.year,
            runtimeMinutes: media.runtimeMinutes,
            season: parsed.season,
            episode: parsed.episode,
            absoluteEpisode,
          }),
        PROVIDER_TIMEOUT_MS
      );
      console.log(
        `${new Date().toISOString()} provider ${prov.name} -> ${a.results.length} rows ${Math.round(performance.now() - t0)}ms${a.warning ? ` (warn: ${a.warning.slice(0, 80)})` : ''}`
      );
      return a;
    })
  );

  const warnings = attempts.map((a) => a.warning).filter((w): w is string => !!w);
  recordWarnings(warnings);
  return { results: attempts.flatMap((a) => a.results), warnings };
}

/**
 * Resolver stage: known hoster embeds → direct media URLs (concurrently,
 * per-embed timeout, hard stage budget 16s). Unresolved embeds and site
 * pages keep their original URL (the addon maps them to external links).
 *
 * Two gating rules protect the playable set:
 *  1. Rows already carrying playback headers are provider-verified direct
 *     media (signed cda/freedisc CDN links). The host registry may still
 *     classify them as 'embed', but the embed resolver can only fail on
 *     them (resolveCda expects /video/<id> or ebd shapes) — so they skip
 *     the resolver entirely.
 *  2. Extension-matched rows WITHOUT headers and WITHOUT a resolver verdict
 *     look playable, but some hoster download pages use media-looking
 *     filenames (filemoon /d/<file>.mp4 → 206 text/html). A Range
 *     content-type probe verifies them; non-media responses are dropped —
 *     dead weight as a stream (the proxy would hand the player html, and
 *     demoting them to externalUrl would only advertise a junk download
 *     page in the browser).
 */
export async function resolveStage(results: StreamResult[]): Promise<StreamResult[]> {
  const t0 = performance.now();
  const host = (u: string): string => new URL(u).host;
  let resolvedCount = 0;
  let droppedCount = 0;

  // a probe must never push a row past the stage budget guard: cap it to
  // the remaining budget (minus a small margin), with a 1s floor
  const probeBudget = (): number =>
    Math.max(
      1_000,
      Math.min(PROBE_TIMEOUT_MS, RESOLVE_STAGE_BUDGET_MS - (performance.now() - t0) - 500)
    );

  // returns true when the row was dropped (probe says non-media)
  const probeDrop = async (r: StreamResult, note: string): Promise<boolean> => {
    if (await probeMediaUrl(r.url, probeBudget()) !== false) return false;
    droppedCount++;
    console.log(
      `${new Date().toISOString()} probe DROP ${host(r.url)} (${note})`
    );
    return true;
  };

  const tasks = results.map(async (r): Promise<StreamResult | null> => {
    // (1) provider-verified header rows: already-direct — pre-warm (with
    // the headers: cda/freedisc CDNs reject header-less prefetches) and
    // never hand them to the embed resolver
    if (hasHeaders(r)) {
      warmUp(r.url, r.headers);
      return r;
    }
    if (classifyStreamUrl(r.url) !== 'embed') {
      // (2) extension match without headers and without a resolver
      // verdict → confirm media before the row is exposed as playable
      if (isDirectUrl(r.url) && (await probeDrop(r, 'non-media content-type'))) {
        return null;
      }
      warmUp(r.url, r.headers);
      return r;
    }
    const rt0 = performance.now();
    const resolved = await resolveEmbed(r.url, EMBED_TIMEOUT_MS);
    const ms = Math.round(performance.now() - rt0);
    if (!resolved) {
      console.log(
        `${new Date().toISOString()} resolve MISS ${host(r.url)} ${ms}ms (external link)`
      );
      // registry embed on a media-looking filename (filemoon /d/…mp4):
      // same playable trap as above — probe before the player gets it
      if (isDirectUrl(r.url) && (await probeDrop(r, 'non-media after resolve MISS'))) {
        return null;
      }
      warmUp(r.url, r.headers);
      return r;
    }
    resolvedCount++;
    console.log(
      `${new Date().toISOString()} resolve OK   ${host(r.url)} ${ms}ms -> ${host(resolved.url)}`
    );
    // pre-fetch the first bytes now so the player starts on a warm cache
    warmUp(resolved.url, resolved.headers);
    return {
      ...r,
      url: resolved.url,
      quality: resolved.quality ?? r.quality,
      label: `resolved (${r.label ?? r.provider})`,
      headers: resolved.headers,
    };
  });

  // resolveEmbed already enforces the per-embed timeout; the race guard
  // only protects against a stuck resolveEmbed implementation
  const out = await Promise.race([
    Promise.all(tasks).then((rows) =>
      rows.filter((r): r is StreamResult => r !== null)
    ),
    new Promise<StreamResult[]>((resolve) =>
      setTimeout(() => resolve(results), RESOLVE_STAGE_BUDGET_MS)
    ),
  ]);
  // denominator: only rows actually sent to the resolver (header rows skip it)
  const attempted = results.filter(
    (r) => !hasHeaders(r) && classifyStreamUrl(r.url) === 'embed'
  ).length;
  console.log(
    `${new Date().toISOString()} resolve stage: ${resolvedCount}/${attempted} embeds resolved, ${droppedCount} dropped (non-media) in ${Math.round(performance.now() - t0)}ms`
  );
  return out;
}

/** Cache key per stream id — tt: and tvp: ids never collide. */
function streamCacheKey(parsed: ParsedStreamId | ParsedTvpStreamId): string {
  if ('kind' in parsed) {
    return parsed.kind === 'movie'
      ? `movie:tvp:${parsed.productId}`
      : `series:tvp:${parsed.serialId}:${parsed.season}:${parsed.episode}`;
  }
  return `${parsed.type}:${parsed.imdbId}:${parsed.season ?? ''}:${parsed.episode ?? ''}`;
}

/**
 * TVP-native rows: resolve → probe/proxy — the same pipeline other direct
 * rows use. No TMDB identity and no provider sweep: tvp: ids bypass both
 * and map to a single pre-signed adaptive row. Blocked items (payable,
 * loginRequired, source-less playlist) keep their vod.tvp.pl page URL —
 * it becomes an external row through the same mapping every other
 * unplayable row uses. Unknown ids and webUrl-less misses fail-soft to [].
 */
async function tvpStreamOutcome(parsed: ParsedTvpStreamId): Promise<StreamOutcome> {
  const resolved = await resolveTvpStream(parsed);

  const meta: StreamMeta = {
    name: 'TVP VOD',
    season: parsed.kind === 'series' ? parsed.season : undefined,
    episode: parsed.kind === 'series' ? parsed.episode : undefined,
  };

  if (!resolved?.url) {
    const webUrl = resolved?.webUrl;
    if (!webUrl) return { streams: [], warnings: [] };
    // blocked-but-known: external vod.tvp.pl row instead of a dead end.
    // The row skips resolveStage (no probe/warm-up for a browser page) and
    // takes toStremioStreams' external mapping like every unplayable row
    const row: StreamResult = {
      provider: 'tvp',
      quality: null,
      language: 'PL',
      url: webUrl,
      label: 'TVP VOD (płatne)',
    };
    return {
      streams: toStremioStreams([row], { ...meta, name: 'TVP VOD (płatne)' }),
      warnings: [],
    };
  }

  const row: StreamResult = {
    provider: 'tvp',
    quality: null, // adaptive master (224p→1080p) — the addon probe decides
    language: 'PL', // TVP VOD serves Polish audio (native or lektor)
    url: resolved.url,
    label: 'TVP VOD',
  };
  const rows = await resolveStage([row]);
  return { streams: toStremioStreams(rows, meta), warnings: [] };
}

/**
 * Full pipeline: parse → cache → [tvp: direct resolve | TMDB (imdb) →
 * absolute episode → provider sweep] → classify → map. Never rethrows
 * provider errors — they become warnings; only auth/id errors propagate
 * as HTTP errors.
 */
export async function getStreams(
  parsed: ParsedStreamId | ParsedTvpStreamId
): Promise<StreamOutcome> {
  const cacheKey = streamCacheKey(parsed);

  const cached = streamCache.get(cacheKey);
  if (cached) return cached;

  const outcome = await flight.run(cacheKey, async (): Promise<StreamOutcome> => {
    if ('kind' in parsed) {
      const tvpOutcome = await tvpStreamOutcome(parsed);
      streamCache.set(
        cacheKey,
        tvpOutcome,
        // empties are often a transient TVP blip — don't cache them long
        tvpOutcome.streams.length > 0 ? SUCCESS_TTL_MS : TVP_EMPTY_TTL_MS
      );
      return tvpOutcome;
    }

    const media = await resolveMediaDetailsFromImdb(parsed.imdbId, parsed.type === 'movie' ? 'movie' : 'tv');
    if (!media) throw new UpstreamNotFoundError(parsed.imdbId);

    const { results, warnings } = await runProviders(media, parsed);
    const resolved = await resolveStage(results);
    const meta: StreamMeta = {
      name: media.plTitle,
      season: parsed.season,
      episode: parsed.episode,
    };
    const outcome: StreamOutcome = { streams: toStremioStreams(resolved, meta), warnings };

    streamCache.set(cacheKey, outcome, results.length > 0 ? SUCCESS_TTL_MS : ALL_WARNED_TTL_MS);
    return outcome;
  });

  return outcome;
}

export { StreamIdError };
