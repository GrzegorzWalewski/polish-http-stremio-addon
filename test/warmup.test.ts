import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';

// The warm-up drives the fetcher lib; mock the whole module (same style as
// test/resolve-stage.test.ts) so no provider site or FlareSolverr is ever
// touched and behavior is deterministic per test. safeProviderSearch mirrors
// the real one (dist/utils/cloudflare.js): every failure becomes a warning.
vi.mock('movies-series-fetcher/lib', () => {
  const search = () => vi.fn(async () => []);
  const cfProviders = ['cda-hd.cc', 'zaluknij.cc', 'filmyonline.cc'].map((name) => ({
    name,
    baseUrl: `https://${name}`,
    search: search(),
  }));
  const safeProviderSearch = vi.fn(
    async (providerName: string, fn: () => Promise<unknown[]>) => {
      try {
        return { provider: providerName, results: await fn() };
      } catch (err) {
        return {
          provider: providerName,
          results: [],
          warning: `${providerName}: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
  );
  return {
    providers: [
      ...cfProviders,
      { name: 'iitv.info', baseUrl: 'https://iitv.info', search: search() },
    ],
    safeProviderSearch,
    loadEnvFile: vi.fn(),
    resolveMediaDetailsFromImdb: vi.fn(),
    resolveAbsoluteEpisode: vi.fn(),
    classifyStreamUrl: vi.fn(),
    resolveEmbed: vi.fn(),
    TmdbAuthError: class TmdbAuthError extends Error {},
    // insurance for anything else in the server.ts import graph that might
    // reference a runtime export at module load
    CloudflareBlockedError: class CloudflareBlockedError extends Error {},
    ProviderTimeoutError: class ProviderTimeoutError extends Error {},
    searchTmdbCandidates: vi.fn(),
    resolveMediaDetails: vi.fn(),
    mapTmdbDetails: vi.fn(),
  };
});

import * as http from 'node:http';
import { providers, safeProviderSearch } from 'movies-series-fetcher/lib';
import type { StreamResult } from 'movies-series-fetcher/lib';
import { startWarmup, warmupDisabled } from '../src/warmup.js';

/** the CF-walled sites the warm-up must cover, in warm-up priority order */
const CF_NAMES = ['cda-hd.cc', 'zaluknij.cc', 'filmyonline.cc'] as const;

const searchOf = (name: string) =>
  vi.mocked(providers.find((p) => p.name === name)!.search);

/** real-timer flush: lets the deferred setTimeout(0) kick and searches settle */
const flush = (ms = 25): Promise<void> => new Promise((r) => setTimeout(r, ms));

const savedEnv = process.env.WARMUP_DISABLED;
let logSpy: MockInstance;

/** every console.log line starting with "warmup" */
const warmupLines = (): string[] =>
  logSpy.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('warmup'));

/** the `warmup <name> done in <n>ms` success line for a provider, if logged */
const doneLine = (name: string): string | undefined =>
  warmupLines().find((l) => l.startsWith(`warmup ${name} done in `) && l.endsWith('ms'));

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.WARMUP_DISABLED;
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  logSpy.mockRestore();
});

afterAll(() => {
  if (savedEnv === undefined) delete process.env.WARMUP_DISABLED;
  else process.env.WARMUP_DISABLED = savedEnv;
});

describe('warmup — scheduling and coverage', () => {
  it('kicks off on a later tick: nothing is called synchronously', async () => {
    startWarmup();
    expect(vi.mocked(safeProviderSearch)).not.toHaveBeenCalled();
    await flush();
    expect(vi.mocked(safeProviderSearch)).toHaveBeenCalledTimes(3);
  });

  it('searches each CF-walled provider (and only those) with the cheap query and a generous ceiling', async () => {
    startWarmup();
    await flush();

    expect(vi.mocked(safeProviderSearch).mock.calls.map((c) => c[0])).toEqual([...CF_NAMES]);
    // NOT bound by the handler's 40s in-request ceiling: cold solves run 75-80s
    expect(vi.mocked(safeProviderSearch).mock.calls.map((c) => c[2])).toEqual([
      180_000,
      180_000,
      180_000,
    ]);
    for (const name of CF_NAMES) {
      expect(searchOf(name)).toHaveBeenCalledTimes(1);
      expect(searchOf(name)).toHaveBeenCalledWith(
        expect.objectContaining({
          imdbId: 'tt1375666',
          type: 'movie',
          title: 'Incepcja',
          originalTitle: 'Inception',
          year: '2010',
        })
      );
      expect(doneLine(name)).toBeDefined();
    }
    expect(searchOf('iitv.info')).not.toHaveBeenCalled();
  });

  it('warms one provider at a time: a slow solve on the first site does not start the next', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    searchOf('cda-hd.cc').mockImplementationOnce(() => gate.then((): StreamResult[] => []));

    startWarmup();
    await flush(10);
    // cda-hd is in flight; the run must not have started the other sites
    expect(searchOf('cda-hd.cc')).toHaveBeenCalledTimes(1);
    expect(searchOf('zaluknij.cc')).not.toHaveBeenCalled();
    expect(searchOf('filmyonline.cc')).not.toHaveBeenCalled();

    release();
    await flush();
    expect(searchOf('zaluknij.cc')).toHaveBeenCalledTimes(1);
    expect(searchOf('filmyonline.cc')).toHaveBeenCalledTimes(1);
  });

  it('turns a provider rejection into a single failed line and keeps warming the rest', async () => {
    searchOf('zaluknij.cc').mockImplementationOnce(async () => {
      throw new Error('solve exploded');
    });
    startWarmup();
    await flush();

    expect(warmupLines()).toContain('warmup zaluknij.cc failed: zaluknij.cc: solve exploded');
    expect(warmupLines().filter((l) => l.startsWith('warmup zaluknij.cc failed:'))).toHaveLength(1);
    expect(doneLine('cda-hd.cc')).toBeDefined();
    expect(doneLine('filmyonline.cc')).toBeDefined();
    expect(searchOf('cda-hd.cc')).toHaveBeenCalledTimes(1);
    expect(searchOf('filmyonline.cc')).toHaveBeenCalledTimes(1);
  });

  it('swallows a safeProviderSearch rejection without stopping the run', async () => {
    vi.mocked(safeProviderSearch).mockRejectedValueOnce(new Error('queue on fire'));
    startWarmup();
    await flush();

    expect(warmupLines()).toContain('warmup cda-hd.cc failed: queue on fire');
    expect(doneLine('zaluknij.cc')).toBeDefined();
    expect(doneLine('filmyonline.cc')).toBeDefined();
  });

  it('never throws into the caller when a provider search throws synchronously', async () => {
    searchOf('cda-hd.cc').mockImplementationOnce(() => {
      throw new Error('sync boom');
    });
    expect(() => startWarmup()).not.toThrow();
    await flush();

    expect(warmupLines()).toContain('warmup cda-hd.cc failed: cda-hd.cc: sync boom');
    expect(doneLine('zaluknij.cc')).toBeDefined();
    expect(doneLine('filmyonline.cc')).toBeDefined();
  });

  it('skips (with a log line) a walled provider missing from the fetcher registry', async () => {
    const idx = providers.findIndex((p) => p.name === 'cda-hd.cc');
    const [removed] = providers.splice(idx, 1);
    try {
      startWarmup();
      await flush();

      expect(warmupLines()).toContain(
        'warmup cda-hd.cc skipped: provider not found in the registry'
      );
      expect(vi.mocked(safeProviderSearch)).toHaveBeenCalledTimes(2);
      expect(doneLine('zaluknij.cc')).toBeDefined();
    } finally {
      if (removed) providers.splice(idx, 0, removed);
    }
  });
});

describe('warmup — WARMUP_DISABLED knob', () => {
  it('treats 1/true/yes/on (case-insensitive, space-tolerant) as disabled', () => {
    for (const v of ['1', 'true', 'YES', 'On', ' yes ']) {
      process.env.WARMUP_DISABLED = v;
      expect(warmupDisabled()).toBe(true);
    }
  });

  it('is enabled when the flag is unset or set to anything else', () => {
    delete process.env.WARMUP_DISABLED;
    expect(warmupDisabled()).toBe(false);
    for (const v of ['0', 'false', 'off', '']) {
      process.env.WARMUP_DISABLED = v;
      expect(warmupDisabled()).toBe(false);
    }
  });

  it('WARMUP_DISABLED=1 short-circuits: no provider call, a single skip line', async () => {
    process.env.WARMUP_DISABLED = '1';
    expect(() => startWarmup()).not.toThrow();
    await flush();

    expect(vi.mocked(safeProviderSearch)).not.toHaveBeenCalled();
    expect(warmupLines()).toEqual(['warmup skipped: WARMUP_DISABLED is set']);
  });
});

describe('warmup — server wiring', () => {
  it('src/server.ts fires the warm-up from its listen callback (after listen, non-blocking)', async () => {
    const callbacks: Array<() => void> = [];
    // intercept listen so no socket is ever bound in tests; createServer and
    // every other node:http member stay real
    const listenSpy = vi
      .spyOn(http.Server.prototype, 'listen')
      .mockImplementation(function (this: http.Server, ...args: unknown[]) {
        for (const a of args) if (typeof a === 'function') callbacks.push(a);
        return this;
      });
    try {
      await import('../src/server.js'); // top-level server.listen() -> captured
      expect(listenSpy).toHaveBeenCalledTimes(1);
      expect(callbacks).toHaveLength(1);
      expect(vi.mocked(safeProviderSearch)).not.toHaveBeenCalled(); // nothing before listen

      callbacks[0]?.(); // node would run this right after the socket binds
      expect(
        logSpy.mock.calls.some((c) => String(c[0]).includes('polish-http-stremio-addon listening'))
      ).toBe(true);
      expect(vi.mocked(safeProviderSearch)).not.toHaveBeenCalled(); // deferred: still nothing synchronous
      await flush();

      expect(vi.mocked(safeProviderSearch)).toHaveBeenCalledTimes(3);
      for (const name of CF_NAMES) expect(searchOf(name)).toHaveBeenCalledTimes(1);
    } finally {
      listenSpy.mockRestore();
    }
  });
});
