import { describe, expect, it } from 'vitest';
import { MANIFEST, ADDON_ID, ADDON_VERSION, TVP_CATALOGS } from '../src/stremio.js';

describe('MANIFEST', () => {
  it('exposes stream/catalog/meta resources for movie+series with tt+tvp prefixes', () => {
    expect(MANIFEST.id).toBe(ADDON_ID);
    expect(MANIFEST.version).toBe(ADDON_VERSION);
    expect(MANIFEST.resources).toEqual([
      { name: 'stream', types: ['movie', 'series'], idPrefixes: ['tt', 'tvp'] },
      { name: 'catalog', types: ['movie', 'series'], idPrefixes: ['tvp'] },
      { name: 'meta', types: ['movie', 'series'], idPrefixes: ['tvp'] },
    ]);
    expect(MANIFEST.types).toEqual(['movie', 'series']);
    expect(MANIFEST.catalogs).toEqual(TVP_CATALOGS);
    expect(MANIFEST.idPrefixes).toEqual(['tt', 'tvp']);
  });

  it('declares the TVP Seriale + TVP Filmy catalogs with search+skip extras', () => {
    expect(TVP_CATALOGS).toEqual([
      {
        type: 'series',
        id: 'tvp-seriale',
        name: 'TVP Seriale',
        extraSupported: [{ name: 'search' }, { name: 'skip' }],
      },
      {
        type: 'movie',
        id: 'tvp-filmy',
        name: 'TVP Filmy',
        extraSupported: [{ name: 'search' }, { name: 'skip' }],
      },
    ]);
  });

  it('has name and description strings', () => {
    expect(typeof MANIFEST.name).toBe('string');
    expect(MANIFEST.name.length).toBeGreaterThan(0);
    expect(typeof MANIFEST.description).toBe('string');
  });
});
