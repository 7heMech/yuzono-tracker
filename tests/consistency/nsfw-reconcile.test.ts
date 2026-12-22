import { and, eq, isNull, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import { beforeAll, describe, expect, test } from 'bun:test';
import { inIds } from '../../src/lib/db/sql';
import { githubIssues, reports, users } from '../../src/lib/db/schema';
import { isLegacyNsfw, type Rating } from '../../src/lib/rating';
import { ALL_SOURCES, REMOVED_SOURCES, SOURCES } from '../../src/lib/sources';
import { schemaDb } from '../helpers/schema-db';

const sqlite = await schemaDb();
const d = drizzle(sqlite);

const liveSafe = SOURCES.filter((s) => s.rating === 'safe').map((s) => s.id);
const liveMixed = SOURCES.filter((s) => s.rating === 'mixed').map((s) => s.id);
const liveNsfw = SOURCES.filter((s) => s.rating === 'nsfw').map((s) => s.id);
const allSafe = ALL_SOURCES.filter((s) => s.rating === 'safe').map((s) => s.id);
const allMixed = ALL_SOURCES.filter((s) => s.rating === 'mixed').map((s) => s.id);
const allNsfw = ALL_SOURCES.filter((s) => s.rating === 'nsfw').map((s) => s.id);

const setRating = async (ids: string[], to: Rating) => {
  const legacy = isLegacyNsfw(to);
  return d
    .update(reports)
    .set({ rating: to, nsfw: legacy })
    .where(
      and(
        inIds(reports.sourceId, ids),
        sql`(${reports.rating} <> ${to} OR ${reports.nsfw} <> ${legacy ? 1 : 0})`,
      ),
    )
    .returning({ id: reports.id });
};

const promoteLabelled = async () =>
  d
    .update(reports)
    .set({ rating: 'nsfw', nsfw: true })
    .where(
      and(
        isNull(reports.sourceId),
        eq(reports.rating, 'safe'),
        sql`(${reports.nsfw} = 1 OR EXISTS (
          SELECT 1 FROM github_issues gi
          WHERE gi.report_id = ${reports.id} AND gi.labels LIKE '%"18+"%'
        ))`,
      ),
    )
    .returning({ id: reports.id });

let seeded = 0;
const seedReport = async (over: Partial<typeof reports.$inferInsert> = {}) => {
  seeded++;
  const [row] = await d
    .insert(reports)
    .values({
      kind: 'bug',
      lang: 'en',
      title: `Seed ${seeded}`,
      reporterId: 'test',
      ...over,
    })
    .returning({ id: reports.id, sourceId: reports.sourceId, rating: reports.rating, nsfw: reports.nsfw });
  return row;
};

beforeAll(async () => {
  await d.insert(users).values({ discordId: 'test', username: 'Test', accountCreatedAt: 0 });
});

describe('the reconcileRating statements over the real schema', () => {
  test('reconciles safe, mixed, and nsfw rows and keeps legacy nsfw in sync', async () => {
    const safeId = liveSafe[0]!;
    const mixedId = liveMixed[0]!;
    const nsfwId = liveNsfw[0]!;

    const wrongSafe = await seedReport({ sourceId: safeId, rating: 'nsfw', nsfw: true });
    const wrongMixed = await seedReport({ sourceId: mixedId, rating: 'safe', nsfw: false });
    const wrongMixedLegacy = await seedReport({ sourceId: mixedId, rating: 'mixed', nsfw: false });
    const wrongNsfw = await seedReport({ sourceId: nsfwId, rating: 'mixed', nsfw: true });

    const [s, m, n] = await Promise.all([
      setRating(liveSafe, 'safe'),
      setRating(liveMixed, 'mixed'),
      setRating(liveNsfw, 'nsfw'),
    ]);

    expect(s.map((r) => r.id)).toContain(wrongSafe.id);
    expect(m.map((r) => r.id)).toContain(wrongMixed.id);
    expect(m.map((r) => r.id)).toContain(wrongMixedLegacy.id);
    expect(n.map((r) => r.id)).toContain(wrongNsfw.id);

    const after = await d
      .select({ id: reports.id, rating: reports.rating, nsfw: reports.nsfw })
      .from(reports)
      .where(inIds(reports.id, [wrongSafe.id, wrongMixed.id, wrongMixedLegacy.id, wrongNsfw.id]));

    expect(after.find((r) => r.id === wrongSafe.id)).toMatchObject({ rating: 'safe', nsfw: false });
    expect(after.find((r) => r.id === wrongMixed.id)).toMatchObject({ rating: 'mixed', nsfw: true });
    expect(after.find((r) => r.id === wrongMixedLegacy.id)).toMatchObject({ rating: 'mixed', nsfw: true });
    expect(after.find((r) => r.id === wrongNsfw.id)).toMatchObject({ rating: 'nsfw', nsfw: true });
  });

  test('a snowflake id past Number.MAX_SAFE_INTEGER matches as TEXT', async () => {
    const SNOWFLAKE = '9200000000000000042';
    expect(Number(SNOWFLAKE)).toBeGreaterThan(Number.MAX_SAFE_INTEGER);
    const row = await seedReport({ sourceId: SNOWFLAKE });
    const moved = await setRating([SNOWFLAKE], 'mixed');
    expect(moved.map((r) => r.id)).toEqual([row.id]);
  });

  test('catalogue-less rows promote safe to nsfw on legacy nsfw flag or 18+ label without overwriting mixed', async () => {
    const safeLabelled = await seedReport({ sourceId: null, kind: 'request', rating: 'safe', nsfw: false });
    const safeLegacyFlag = await seedReport({ sourceId: null, kind: 'request', rating: 'safe', nsfw: true });
    const mixedLabelled = await seedReport({ sourceId: null, kind: 'request', rating: 'mixed', nsfw: true });
    const safeUnlabelled = await seedReport({ sourceId: null, kind: 'request', rating: 'safe', nsfw: false });

    await d.insert(githubIssues).values([
      {
        number: 9001,
        title: 'Safe labelled',
        state: 'open',
        labels: JSON.stringify(['Source request', '18+']),
        reportId: safeLabelled.id,
      },
      {
        number: 9002,
        title: 'Mixed labelled',
        state: 'open',
        labels: JSON.stringify(['Source request', '18+']),
        reportId: mixedLabelled.id,
      },
      {
        number: 9003,
        title: 'Safe unlabelled',
        state: 'open',
        labels: JSON.stringify(['Source request']),
        reportId: safeUnlabelled.id,
      },
    ]);

    const moved = await promoteLabelled();
    expect(moved.map((r) => r.id).sort((a, b) => a - b)).toEqual(
      [safeLabelled.id, safeLegacyFlag.id].sort((a, b) => a - b),
    );

    const after = await d
      .select({ id: reports.id, rating: reports.rating, nsfw: reports.nsfw })
      .from(reports)
      .where(inIds(reports.id, [safeLabelled.id, safeLegacyFlag.id, mixedLabelled.id, safeUnlabelled.id]));

    expect(after.find((r) => r.id === safeLabelled.id)).toMatchObject({ rating: 'nsfw', nsfw: true });
    expect(after.find((r) => r.id === safeLegacyFlag.id)).toMatchObject({ rating: 'nsfw', nsfw: true });
    expect(after.find((r) => r.id === mixedLabelled.id)).toMatchObject({ rating: 'mixed', nsfw: true });
    expect(after.find((r) => r.id === safeUnlabelled.id)).toMatchObject({ rating: 'safe', nsfw: false });
  });
});

describe('tombstones', () => {
  test.skipIf(!REMOVED_SOURCES.some((s) => s.rating === 'mixed'))(
    'a tombstoned mixed id reconciles only when the lists see ALL_SOURCES',
    async () => {
      const dead = REMOVED_SOURCES.find((s) => s.rating === 'mixed')!;
      expect(allMixed).toContain(dead.id);
      expect(liveMixed).not.toContain(dead.id);

      const frozen = await seedReport({ sourceId: dead.id, rating: 'safe', nsfw: false });
      await Promise.all([
        setRating(liveSafe, 'safe'),
        setRating(liveMixed, 'mixed'),
        setRating(liveNsfw, 'nsfw'),
      ]);
      const mid = await d
        .select({ rating: reports.rating, nsfw: reports.nsfw })
        .from(reports)
        .where(eq(reports.id, frozen.id));
      expect(mid[0]).toEqual({ rating: 'safe', nsfw: false });

      await Promise.all([
        setRating(allSafe, 'safe'),
        setRating(allMixed, 'mixed'),
        setRating(allNsfw, 'nsfw'),
      ]);
      const after = await d
        .select({ rating: reports.rating, nsfw: reports.nsfw })
        .from(reports)
        .where(eq(reports.id, frozen.id));
      expect(after[0]).toEqual({ rating: 'mixed', nsfw: true });
    },
  );

  test.skipIf(!REMOVED_SOURCES.some((s) => s.rating === 'nsfw'))(
    'a tombstoned nsfw id reconciles only when the lists see ALL_SOURCES',
    async () => {
      const dead = REMOVED_SOURCES.find((s) => s.rating === 'nsfw')!;
      const frozen = await seedReport({ sourceId: dead.id, rating: 'safe', nsfw: false });
      await Promise.all([
        setRating(allSafe, 'safe'),
        setRating(allMixed, 'mixed'),
        setRating(allNsfw, 'nsfw'),
      ]);
      const after = await d
        .select({ rating: reports.rating, nsfw: reports.nsfw })
        .from(reports)
        .where(eq(reports.id, frozen.id));
      expect(after[0]).toEqual({ rating: 'nsfw', nsfw: true });
    },
  );

  test.skipIf(!REMOVED_SOURCES.some((s) => s.rating === 'safe'))(
    'a tombstoned safe id clears a wrongly-set rating through ALL_SOURCES',
    async () => {
      const dead = REMOVED_SOURCES.find((s) => s.rating === 'safe')!;
      const wrong = await seedReport({ sourceId: dead.id, rating: 'nsfw', nsfw: true });
      await Promise.all([
        setRating(allSafe, 'safe'),
        setRating(allMixed, 'mixed'),
        setRating(allNsfw, 'nsfw'),
      ]);
      const after = await d
        .select({ rating: reports.rating, nsfw: reports.nsfw })
        .from(reports)
        .where(eq(reports.id, wrong.id));
      expect(after[0]).toEqual({ rating: 'safe', nsfw: false });
    },
  );

  test('an id in neither partition is untouched even by ALL_SOURCES', async () => {
    const unflagged = await seedReport({ sourceId: '9200000000000000042', rating: 'safe', nsfw: false });
    const mixed = await seedReport({ sourceId: '9200000000000000042', rating: 'mixed', nsfw: true });

    await Promise.all([
      setRating(allSafe, 'safe'),
      setRating(allMixed, 'mixed'),
      setRating(allNsfw, 'nsfw'),
    ]);

    const after = await d
      .select({ id: reports.id, rating: reports.rating, nsfw: reports.nsfw })
      .from(reports)
      .where(inIds(reports.id, [unflagged.id, mixed.id]));
    expect(after.find((r) => r.id === unflagged.id)).toMatchObject({ rating: 'safe', nsfw: false });
    expect(after.find((r) => r.id === mixed.id)).toMatchObject({ rating: 'mixed', nsfw: true });
  });
});

describe('migration 0011 backfill', () => {
  test('backfills existing legacy nsfw rows and catalogue sources accurately', async () => {
    const db = await schemaDb();
    db.run(`INSERT INTO users (discord_id, username, account_created_at) VALUES ('mig', 'Mig', 0)`);
    const mixedId = allMixed[0]!;
    const nsfwId = allNsfw[0]!;
    const safeId = allSafe[0]!;
    db.run(
      `INSERT INTO reports (kind, source_id, lang, nsfw, rating, title, reporter_id, updated_at) VALUES
        ('bug', '${mixedId}', 'en', 1, 'safe', 'Mixed', 'mig', 111),
        ('bug', '${nsfwId}', 'en', 0, 'safe', 'Nsfw', 'mig', 222),
        ('bug', '${safeId}', 'en', 1, 'safe', 'Safe', 'mig', 333),
        ('request', NULL, 'en', 1, 'safe', 'LegacyReq', 'mig', 444),
        ('request', NULL, 'en', 0, 'safe', 'SafeReq', 'mig', 555)`,
    );
    const sqlText = await Bun.file(new URL('../../drizzle/0011_tranquil_the_hunter.sql', import.meta.url)).text();
    const updates = sqlText
      .split('--> statement-breakpoint')
      .map((stmt) => stmt.trim())
      .filter((stmt) => stmt.startsWith('UPDATE '));
    expect(updates).toHaveLength(4);
    for (const stmt of updates) {
      db.run(stmt);
    }
    const rows = db
      .query<{ title: string; rating: string; nsfw: number; updated_at: number }, []>(
        `SELECT title, rating, nsfw, updated_at FROM reports ORDER BY id`,
      )
      .all();
    expect(rows).toEqual([
      { title: 'Mixed', rating: 'mixed', nsfw: 1, updated_at: 111 },
      { title: 'Nsfw', rating: 'nsfw', nsfw: 1, updated_at: 222 },
      { title: 'Safe', rating: 'safe', nsfw: 0, updated_at: 333 },
      { title: 'LegacyReq', rating: 'nsfw', nsfw: 1, updated_at: 444 },
      { title: 'SafeReq', rating: 'safe', nsfw: 0, updated_at: 555 },
    ]);
  });
});
