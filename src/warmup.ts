import {
  providers,
  safeProviderSearch,
  type Provider,
  type ProviderSearchParams,
} from 'movies-series-fetcher/lib';

/**
 * Startup warm-up for the Cloudflare-walled providers.
 *
 * cda-hd.cc, zaluknij.cc and filmyonline.cc sit behind a Cloudflare
 * challenge. The fetcher solves it via FlareSolverr (cold solve 12-36s on
 * a dev box, 75-80s on the server CPU) and caches cf_clearance per host,
 * but solves run SERIALLY in a global solver queue. On a cold start the
 * first user request can therefore blow the handler's 40s
 * PROVIDER_TIMEOUT_MS ceiling while its solve is queued behind the other
 * providers' solves (live incident: cda-hd + zaluknij solved in-request,
 * filmyonline timed out and only recovered on the next request).
 *
 * Right after the server starts listening we fire-and-forget a cheap
 * search ("Incepcja" — a certain hit on Polish sites) against each walled
 * provider, one at a time, so the solves complete in the background and
 * the cookie cache is warm before the first user request arrives. Each
 * warm call goes through safeProviderSearch with a generous 3-minute
 * ceiling — warm-up is background work, not bound by the 40s in-request
 * budget — and only runs the site search: no TMDB call, and the only
 * disk write is the existing per-host FlareSolverr cookie cache.
 *
 * It never blocks or delays server startup (kicked off via setTimeout(0)
 * from the listen callback) and can never crash the server: every failure
 * is caught and logged as a single `warmup <provider> failed: <msg>` line;
 * success logs `warmup <provider> done in <n>ms`.
 *
 * Disable with WARMUP_DISABLED=1 (also accepts true/yes/on,
 * case-insensitive) — e.g. in tests or on a box without FlareSolverr.
 */

/** Walled providers, in warm-up priority order. */
const CF_WARMUP_PROVIDERS = ['cda-hd.cc', 'zaluknij.cc', 'filmyonline.cc'] as const;

/**
 * Per-provider ceiling for warm calls. Cold solves take 75-80s on the
 * server CPU — far above the handler's 40s in-request ceiling — so give
 * each solve up to 3 minutes; warm-up is background work.
 */
const WARMUP_TIMEOUT_MS = 180_000;

/** A genuinely cheap, certain-hit query: one known movie by its Polish title. */
const WARMUP_QUERY: ProviderSearchParams = {
  imdbId: 'tt1375666', // Inception — real id so nothing downstream can choke on it
  type: 'movie',
  title: 'Incepcja',
  originalTitle: 'Inception',
  year: '2010',
};

/** True when warm-up is switched off via WARMUP_DISABLED=1|true|yes|on. */
export function warmupDisabled(): boolean {
  const v = (process.env.WARMUP_DISABLED ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

/**
 * Warms every CF-walled provider, one at a time. Never throws: each
 * failure is logged and the next provider is still attempted.
 */
export async function runWarmup(): Promise<void> {
  const byName = new Map(providers.map((p): [string, Provider] => [p.name, p]));
  for (const name of CF_WARMUP_PROVIDERS) {
    const prov = byName.get(name);
    if (!prov) {
      // the fetcher renamed/dropped the site — make the drift visible
      console.log(`warmup ${name} skipped: provider not found in the registry`);
      continue;
    }
    const t0 = Date.now();
    try {
      const attempt = await safeProviderSearch(
        prov.name,
        () => prov.search(WARMUP_QUERY),
        WARMUP_TIMEOUT_MS
      );
      const ms = Date.now() - t0;
      if (attempt.warning) {
        console.log(`warmup ${prov.name} failed: ${attempt.warning}`);
      } else {
        console.log(`warmup ${prov.name} done in ${ms}ms`);
      }
    } catch (err) {
      // safeProviderSearch already converts every failure into a warning,
      // but a warm-up failure must never reach the caller
      console.log(
        `warmup ${prov.name} failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
}

/**
 * Fire-and-forget entry point, called from the server's listen callback:
 * schedules the warm-up on the next tick so startup is never blocked, and
 * swallows everything — a warm-up problem must never leak into request
 * handling.
 */
export function startWarmup(): void {
  if (warmupDisabled()) {
    console.log('warmup skipped: WARMUP_DISABLED is set');
    return;
  }
  setTimeout(() => {
    runWarmup().catch((err) => {
      console.log(`warmup failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  }, 0);
}
