import { describe, expect, test } from 'bun:test';
import { flatten, mergeCatalogue, parseIndex } from '../../scripts/sync-sources';
import type { SourceRow } from '../../src/lib/sources';

/**
 * Report 18 read "on an unknown source" for days after NoobSubs left the
 * upstream index, because the sync rewrote sources.json wholesale: reports
 * hold a bare source_id, so a dropped row took every report's name, page and
 * 18+ governance with it. mergeCatalogue is what keeps tombstones alive now —
 * and what must keep the five-minute commit diff empty once nothing moves.
 */

const row = (id: string, name: string, lang = 'en', over: Partial<SourceRow> = {}): SourceRow => ({
  id,
  name,
  lang,
  baseUrl: `https://${name.toLowerCase().replace(/\W+/g, '')}.example`,
  extPkg: `ext.pkg.${id}`,
  extName: name,
  extVersion: '1.0',
  extVersionCode: 1,
  rating: 'safe',
  ...over,
});

describe('flatten', () => {
  test('maps index v2 entries, handles missing homeUrl and string versionCode, and skips duplicate ids', () => {
    const { rows, duplicates } = flatten([
      {
        name: 'Aniyomi: Alpha',
        packageName: 'eu.kanade.tachiyomi.animeextension.en.alpha',
        versionCode: '12',
        versionName: '16.12',
        contentWarning: 'CONTENT_WARNING_MIXED',
        sources: [
          { name: 'Alpha', language: 'en', id: '1', homeUrl: 'https://alpha.example' },
          { name: 'Alpha again', language: 'en', id: '1', homeUrl: 'https://alpha.example' },
          { name: 'Beta', language: '', id: 2 },
        ],
      },
      {
        name: 'Gamma',
        packageName: 'eu.kanade.tachiyomi.animeextension.all.gamma',
        versionName: '16.0',
        contentWarning: 'CONTENT_WARNING_NSFW',
        sources: [{ name: 'Gamma', language: 'all', id: '3', homeUrl: 'https://gamma.example' }],
      },
      {
        name: 'Delta',
        packageName: 'eu.kanade.tachiyomi.animeextension.fr.delta',
        versionCode: 4,
        versionName: '16.4',
        contentWarning: 'CONTENT_WARNING_SAFE',
        sources: [{ name: 'Delta', language: 'fr', id: '4', homeUrl: 'https://delta.example' }],
      },
      {
        name: 'Epsilon',
        packageName: 'eu.kanade.tachiyomi.animeextension.es.epsilon',
        versionCode: 'bad-code',
        versionName: '16.1',
        contentWarning: 'CONTENT_WARNING_SAFE',
        sources: [{ name: 'Epsilon', language: 'es', id: '5', homeUrl: 'https://epsilon.example' }],
      },
    ]);
    expect(duplicates).toBe(1);
    expect(rows.map((r) => r.id)).toEqual(['1', '2', '3', '4', '5']);
    expect(rows[0]).toMatchObject({
      extName: 'Alpha',
      extPkg: 'eu.kanade.tachiyomi.animeextension.en.alpha',
      extVersionCode: 12,
      rating: 'mixed',
      baseUrl: 'https://alpha.example',
    });
    expect(rows[1]).toMatchObject({
      id: '2',
      lang: 'en',
      baseUrl: '',
      rating: 'mixed',
    });
    expect(rows[2]).toMatchObject({
      extVersionCode: 0,
      rating: 'nsfw',
    });
    expect(rows[3]).toMatchObject({
      extVersionCode: 4,
      rating: 'safe',
    });
    expect(rows[4]).toMatchObject({
      extVersionCode: 0,
      rating: 'safe',
    });
  });
});

describe('parseIndex', () => {
  test('accepts a valid non-empty extension list and rejects malformed or empty payloads', () => {
    const valid = {
      extensionList: {
        extensions: [
          {
            name: 'Alpha',
            packageName: 'eu.kanade.tachiyomi.animeextension.en.alpha',
            versionName: '16.1',
          },
        ],
      },
    };
    expect(parseIndex(valid)).toHaveLength(1);
    expect(() => parseIndex(null)).toThrow();
    expect(() => parseIndex({})).toThrow();
    expect(() => parseIndex({ extensionList: {} })).toThrow();
    expect(() => parseIndex({ extensionList: { extensions: [] } })).toThrow();
  });
});

describe('mergeCatalogue', () => {
  test('an id upstream dropped carries over verbatim with removed set to today', () => {
    const previous = [row('1', 'Alpha'), row('2', 'Beta')];
    const upstream = [row('1', 'Alpha')];

    const merged = mergeCatalogue(previous, upstream, '2026-08-24');

    expect(merged).toEqual([row('1', 'Alpha'), { ...row('2', 'Beta'), removed: '2026-08-24' }]);
  });

  test('merging twice changes nothing, even across days', () => {
    // Idempotence is what keeps the 5-minute commit diff empty. A restamp on a
    // later run would churn the file forever, so the second pass runs with a
    // different "today".
    const previous = [row('1', 'Alpha', 'en', { removed: '2026-01-01' }), row('2', 'Beta')];
    const upstream = [row('2', 'Beta')];

    const once = mergeCatalogue(previous, upstream, '2026-08-24');
    const twice = mergeCatalogue(once, upstream, '2026-08-25');

    expect(twice).toEqual(once);
    expect(twice.find((r) => r.id === '1')?.removed).toBe('2026-01-01');
  });

  test('a returning id comes back live with upstream fields, not stale ones', () => {
    const previous = [
      { ...row('1', 'Old Name', 'en', { extVersion: '0.9' }), removed: '2026-01-01' },
    ];
    const upstream = [row('1', 'New Name', 'en', { extVersion: '9.9' })];

    const merged = mergeCatalogue(previous, upstream, '2026-08-24');

    expect(merged).toEqual([row('1', 'New Name', 'en', { extVersion: '9.9' })]);
    expect(merged[0]?.removed).toBeUndefined();
  });

  test('output sorts by name then lang, tombstones interleaved', () => {
    // Sorted as one list, not two partitions: the catalogue is one alphabetical
    // file, and a tombstone appended at the end would diff as a moved block on
    // every sync.
    const previous = [
      row('gone-es', 'Zeta', 'es'),
      row('gone-en', 'Midway'),
      row('stay', 'Alpha'),
    ];
    const upstream = [row('stay', 'Alpha'), row('new', 'Zeta', 'en')];

    const merged = mergeCatalogue(previous, upstream, '2026-08-24');

    expect(merged.map((r) => [r.id, r.removed ?? null])).toEqual([
      ['stay', null],
      ['gone-en', '2026-08-24'],
      ['new', null],
      ['gone-es', '2026-08-24'],
    ]);
  });

  test('upgrades legacy boolean nsfw tombstones to rating and drops the legacy key', () => {
    const legacyAdult = {
      id: '10',
      name: 'OldAdult',
      lang: 'en',
      baseUrl: 'https://oldadult.example',
      extPkg: 'pkg.oldadult',
      extName: 'OldAdult',
      extVersion: '1.0',
      extVersionCode: 1,
      nsfw: true,
    };
    const legacySafe = {
      id: '11',
      name: 'OldSafe',
      lang: 'en',
      baseUrl: 'https://oldsafe.example',
      extPkg: 'pkg.oldsafe',
      extName: 'OldSafe',
      extVersion: '1.0',
      extVersionCode: 1,
      nsfw: false,
      removed: '2026-07-01',
    };

    const merged = mergeCatalogue([legacyAdult, legacySafe], [], '2026-12-22');

    expect(merged.find((r) => r.id === '10')).toEqual(
      row('10', 'OldAdult', 'en', { extPkg: 'pkg.oldadult', rating: 'nsfw', removed: '2026-12-22' }),
    );
    expect(merged.find((r) => r.id === '11')).toEqual(
      row('11', 'OldSafe', 'en', { extPkg: 'pkg.oldsafe', rating: 'safe', removed: '2026-07-01' }),
    );
    expect('nsfw' in (merged[0] as object)).toBe(false);
  });
});
