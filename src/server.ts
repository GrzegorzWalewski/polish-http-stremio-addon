import * as http from 'node:http';
import { loadEnvFile } from 'movies-series-fetcher/lib';
import { MANIFEST, parseStreamId, StreamIdError, streamResponse, TVP_CATALOGS } from './stremio.js';
import { getStreams, lastWarnings, streamCacheSize, UpstreamNotFoundError } from './handler.js';
import { getTvpCatalog, getTvpMeta, isTvpId, parseTvpStreamId } from './tvp.js';
import { landingHtml } from './landing.js';
import { handleProxy } from './proxy.js';
import { startWarmup } from './warmup.js';

loadEnvFile();

const PORT = Number(process.env.PORT ?? 7777);
const startedAt = Date.now();

function setCors(res: http.ServerResponse): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  setCors(res);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function sendHtml(res: http.ServerResponse, html: string): void {
  setCors(res);
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
}

function sendError(res: http.ServerResponse, status: number, message: string): void {
  sendJson(res, status, { error: message });
}

function requiresTmdb(res: http.ServerResponse): boolean {
  if (process.env.TMDB_READ_TOKEN) return false;
  sendError(
    res,
    503,
    'TMDB_READ_TOKEN is not set. Copy .env.example to .env and add a Read Access Token (JWT) from themoviedb.org.'
  );
  return true;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://localhost:${PORT}`);
  const path = url.pathname;

  if (req.method === 'OPTIONS') {
    setCors(res);
    res.writeHead(204);
    res.end();
    return;
  }

  if (path !== '/proxy') {
    console.log(`${new Date().toISOString()} ${req.method} ${path}${url.search}`);
  }

  try {
    if (path === '/proxy') {
      await handleProxy(req, res, url);
      return;
    }

    if (path === '/' || path === '/landing') {
      sendHtml(res, landingHtml(`http://localhost:${PORT}`));
      return;
    }

    if (path === '/healthz') {
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 10, 0), 50);
      sendJson(res, 200, {
        status: 'ok',
        uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
        tmdbConfigured: !!process.env.TMDB_READ_TOKEN,
        flaresolverrConfigured: !!process.env.FLARESOLVERR_URL,
        cachedStreams: streamCacheSize(),
        lastWarnings: lastWarnings
          .slice(0, limit)
          .map((w) => ({ at: new Date(w.at).toISOString(), text: w.text })),
      });
      return;
    }

    const manifestMatch = path === '/manifest.json';
    if (manifestMatch) {
      sendJson(res, 200, MANIFEST);
      return;
    }

    // /catalog/{type}/{catalogId}.json — TVP-native catalogs. Stremio passes
    // extras as a path segment (/catalog/series/tvp-seriale/skip=100.json);
    // plain query params are honored too. Only the TVP catalogs are served.
    const cm = /^\/catalog\/(movie|series)\/([^/]+?)(?:\/([^/]+))?\.json$/.exec(path);
    if (cm) {
      const type = cm[1] === 'series' ? 'series' : 'movie';
      const wanted = TVP_CATALOGS.find((c) => c.type === type)?.id;
      if (cm[2] !== wanted) {
        sendError(res, 404, `Unknown catalog ${cm[2]} for type ${type}`);
        return;
      }
      const extras = new URLSearchParams(cm[3] ?? '');
      const skip = Math.max(0, Number(extras.get('skip') ?? url.searchParams.get('skip')) || 0);
      const search = extras.get('search') ?? url.searchParams.get('search') ?? undefined;
      sendJson(res, 200, await getTvpCatalog(type, { skip, search }));
      return;
    }

    // /meta/{type}/{tvpId}.json — TVP-native meta only (tt: metas stay
    // with Cinemeta). A detail that fails to load is a normal meta miss.
    const mm = /^\/meta\/(movie|series)\/([^/]+?)(?:\.json)?$/.exec(path);
    if (mm) {
      let rawId = mm[2];
      try {
        rawId = decodeURIComponent(rawId);
      } catch {
        /* keep raw */
      }
      if (!isTvpId(rawId)) {
        sendError(res, 404, `Not a TVP id: ${rawId}`);
        return;
      }
      const meta = await getTvpMeta(mm[1] === 'series' ? 'series' : 'movie', rawId);
      sendJson(res, 200, { meta }); // null on miss — like empty stream lists
      return;
    }

    // /stream/{movie|series}/{id}.json — tt: (TMDB pipeline) or tvp: (TVP-native)
    const m = /^\/stream\/(movie|series)\/([^/]+)$/.exec(path);
    if (m) {
      // tvp: ids carry no TMDB identity — resolve direct, fail soft to [];
      // malformed tvp: ids answer [] without any upstream call
      const tvpParsed = parseTvpStreamId(m[2]);
      if (tvpParsed || isTvpId(m[2])) {
        const outcome = tvpParsed ? await getStreams(tvpParsed) : { streams: [], warnings: [] };
        sendJson(res, 200, streamResponse(outcome.streams));
        return;
      }
      if (requiresTmdb(res)) return;
      const parsed = parseStreamId(m[1], m[2]);
      const outcome = await getStreams(parsed);
      sendJson(res, 200, streamResponse(outcome.streams));
      return;
    }

    sendError(res, 404, `Unknown path ${path}`);
  } catch (err) {
    if (err instanceof StreamIdError) {
      sendError(res, 400, err.message);
    } else if (err instanceof UpstreamNotFoundError) {
      // valid id, nothing on TMDB — Stremio convention: empty stream list
      sendJson(res, 200, { streams: [] });
    } else if (err instanceof Error && err.name === 'TmdbAuthError') {
      sendError(res, 503, err.message);
    } else {
      console.error(`${new Date().toISOString()} ${path}:`, err);
      sendError(res, 500, 'Internal error');
    }
  }
});

server.listen(PORT, () => {
  console.log(`polish-http-stremio-addon listening on http://localhost:${PORT}`);
  console.log(`Manifest: http://localhost:${PORT}/manifest.json`);
  if (!process.env.TMDB_READ_TOKEN) {
    console.warn('TMDB_READ_TOKEN is not set — stream requests will return 503.');
  }
  // CF solve warm-up: fire-and-forget, never blocks startup (src/warmup.ts)
  startWarmup();
});
