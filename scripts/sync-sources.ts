/**
 * Flattens the published extension index into the static source catalogue the
 * site prerenders from.
 *
 * One extension can expose many sources (AnimeWorld India alone has dozens of
 * language variants), and reports target a *source*, not a package — so the
 * numeric source id is the join key everywhere in this app. It is also the id
 * the app itself shows users, which makes it the only value a reporter can
 * realistically be expected to match.
 *
 *   bun run sync:sources
 */

import type { SourceRow } from '../src/lib/sources';
import { ratingFromContentWarning, type Rating } from '../src/lib/rating';

const INDEX_URL =
  'https://raw.githubusercontent.com/yuzono/anime-repo/repo/index.json';
const OUT = new URL('../src/data/sources.json', import.meta.url);

export type IndexV2 = {
  extensionList?: {
    extensions?: IndexV2Entry[];
  };
};

export type IndexV2Entry = {
  name: string;
  packageName: string;
  versionCode?: string | number;
  versionName: string;
  contentWarning?: string;
  sources?: { id: string | number; name: string; language?: string; homeUrl?: string }[];
};

type LegacySourceRow = Omit<SourceRow, 'rating'> & { rating?: Rating; nsfw?: boolean };

export function parseIndex(raw: unknown): IndexV2Entry[] {
  if (!raw || typeof raw !== 'object') {
    throw new Error('index response is not an object');
  }
  const extensions = (raw as IndexV2).extensionList?.extensions;
  if (!Array.isArray(extensions) || extensions.length === 0) {
    throw new Error('index response missing non-empty extensionList.extensions');
  }
  return extensions;
}

export function flatten(extensions: IndexV2Entry[]): { rows: SourceRow[]; duplicates: number } {
  const rows = new Map<string, SourceRow>();
  let duplicates = 0;

  for (const ext of extensions) {
    const extName = ext.name.replace(/^\s*(Aniyomi|Anikku|Tachiyomi)\s*:\s*/i, '');
    const pkgLang = ext.packageName.split('.')[4] || 'all';
    const parsedCode = Number(ext.versionCode ?? 0);
    const extVersionCode = Number.isFinite(parsedCode) ? parsedCode : 0;
    const rating = ratingFromContentWarning(ext.contentWarning);

    for (const src of ext.sources ?? []) {
      const id = String(src.id);
      if (rows.has(id)) {
        duplicates++;
        continue;
      }
      rows.set(id, {
        id,
        name: src.name,
        lang: src.language || pkgLang,
        baseUrl: src.homeUrl ?? '',
        extPkg: ext.packageName,
        extName,
        extVersion: ext.versionName,
        extVersionCode,
        rating,
      });
    }
  }

  return { rows: [...rows.values()], duplicates };
}

export function mergeCatalogue(
  previous: LegacySourceRow[],
  upstream: SourceRow[],
  today: string,
): SourceRow[] {
  const live = new Map(upstream.map((r) => [r.id, r]));
  const merged = new Map<string, SourceRow>();
  for (const row of upstream) merged.set(row.id, { ...row });
  for (const row of previous) {
    if (!live.has(row.id)) {
      merged.set(row.id, {
        id: row.id,
        name: row.name,
        lang: row.lang,
        baseUrl: row.baseUrl,
        extPkg: row.extPkg,
        extName: row.extName,
        extVersion: row.extVersion,
        extVersionCode: row.extVersionCode,
        rating: row.rating ?? (row.nsfw ? 'nsfw' : 'safe'),
        removed: row.removed ?? today,
      });
    }
  }
  return [...merged.values()].sort(
    (a, b) => a.name.localeCompare(b.name) || a.lang.localeCompare(b.lang),
  );
}

if (import.meta.main) {
  const res = await fetch(INDEX_URL, { headers: { 'user-agent': 'yuzono-tracker/sync' } });
  if (!res.ok) throw new Error(`index fetch failed: ${res.status} ${res.statusText}`);

  const extensions = parseIndex(await res.json());
  const { rows, duplicates } = flatten(extensions);
  if (rows.length === 0) throw new Error('index produced zero sources');

  let previous: LegacySourceRow[] = [];
  try {
    previous = (await Bun.file(OUT).json()) as LegacySourceRow[];
  } catch (err) {
    if ((err as { code?: string })?.code !== 'ENOENT') throw err;
  }

  const sorted = mergeCatalogue(previous, rows, new Date().toISOString().slice(0, 10));

  await Bun.write(OUT, JSON.stringify(sorted, null, 2) + '\n');

  const byLang = sorted.reduce<Record<string, number>>((acc, s) => {
    acc[s.lang] = (acc[s.lang] ?? 0) + 1;
    return acc;
  }, {});
  const topLangs = Object.entries(byLang)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([l, n]) => `${l}:${n}`)
    .join(' ');

  const liveIds = new Set(rows.map((r) => r.id));
  const gone = previous.filter((r) => !r.removed && !liveIds.has(r.id));

  console.log(`extensions   ${extensions.length}`);
  console.log(`sources      ${sorted.length}${duplicates ? ` (${duplicates} duplicate ids skipped)` : ''}`);
  console.log(`removed      ${gone.length}${gone.length ? ` (${gone.map((s) => s.name).join(', ')})` : ''}`);
  console.log(`safe         ${sorted.filter((s) => s.rating === 'safe').length}`);
  console.log(`mixed        ${sorted.filter((s) => s.rating === 'mixed').length}`);
  console.log(`nsfw         ${sorted.filter((s) => s.rating === 'nsfw').length}`);
  console.log(`languages    ${Object.keys(byLang).length}  ${topLangs}`);
  console.log(`wrote        src/data/sources.json`);
}
