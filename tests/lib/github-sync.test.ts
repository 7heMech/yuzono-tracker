import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import * as schema from '../../src/lib/db/schema';
import type { IssueSnapshot } from '../../src/lib/github';
import { ALL_SOURCES } from '../../src/lib/sources';
import { schemaDb } from '../helpers/schema-db';

const sqlite = await schemaDb();
const rawDb = drizzle(sqlite, { schema });
const dbShim = Object.assign(rawDb, {
  batch: async <T extends readonly PromiseLike<unknown>[]>(stmts: T) => Promise.all(stmts),
});

mock.module('cloudflare:workers', () => ({ env: {} }));
mock.module('../../src/lib/db/client', () => ({
  db: () => dbShim,
  schema,
}));

const { adoptIssue, reconcileImportedReports, syncIssues, SYNC_ACTOR } = await import(
  '../../src/lib/github-sync'
);

const ACTOR = { id: 'mod-1', username: 'Mod' };

const snap = (over: Partial<IssueSnapshot> = {}): IssueSnapshot => ({
  number: 1,
  title: 'Example [EN]: broken',
  state: 'open',
  stateReason: null,
  body: null,
  labels: [],
  createdAt: 1700000000,
  updatedAt: 1700000000,
  reactions: 0,
  author: 'octocat',
  ...over,
});

const resetDb = async () => {
  sqlite.run('DELETE FROM audit; DELETE FROM github_issues; DELETE FROM notifications; DELETE FROM votes; DELETE FROM reports; DELETE FROM settings; DELETE FROM users;');
  await rawDb.insert(schema.users).values([
    { discordId: '0', username: 'imported-from-github', accountCreatedAt: 0 },
    { discordId: 'human-1', username: 'Human', accountCreatedAt: 0 },
  ]);
};

beforeEach(async () => {
  await resetDb();
});

describe('syncIssues filtering and adoption', () => {
  test('ignores bot and dependency issues and dismisses existing unmatched rows', async () => {
    await rawDb.insert(schema.githubIssues).values({
      number: 35,
      title: 'Dependency Dashboard',
      state: 'open',
      labels: JSON.stringify(['dependencies']),
      reportId: null,
      dismissedAt: null,
    });

    const res = await syncIssues(
      [
        snap({
          number: 35,
          title: 'Dependency Dashboard',
          labels: ['dependencies'],
          author: 'renovate[bot]',
        }),
        snap({
          number: 36,
          title: 'Bump action',
          labels: ['github_actions'],
          author: 'dependabot[bot]',
        }),
      ],
      { origin: 'https://t.example' },
    );

    expect(res.adopted).toBe(0);
    expect(res.review).toBe(0);
    const reports = await rawDb.select().from(schema.reports);
    expect(reports).toHaveLength(0);

    const [row35] = await rawDb
      .select()
      .from(schema.githubIssues)
      .where(eq(schema.githubIssues.number, 35));
    expect(row35?.dismissedAt).not.toBeNull();

    const [row36] = await rawDb
      .select()
      .from(schema.githubIssues)
      .where(eq(schema.githubIssues.number, 36));
    expect(row36).toBeUndefined();
  });

  test('auto-adopts confident source requests and feature requests, links duplicate hosts, and queues missing-link requests', async () => {
    const [existingReq] = await rawDb
      .insert(schema.reports)
      .values({
        kind: 'request',
        proposedName: 'Existing Site',
        proposedUrl: 'https://existing.example',
        lang: 'en',
        title: 'Add Existing Site',
        reporterId: 'human-1',
      })
      .returning({ id: schema.reports.id });

    const res = await syncIssues(
      [
        snap({
          number: 201,
          title: 'Add BrandNew',
          labels: ['Source request'],
          body: '### Source link\n\nhttps://brandnew.example/\n',
        }),
        snap({
          number: 202,
          title: 'Existing Duplicate',
          labels: ['Source request'],
          body: '### Source link\n\nhttps://www.existing.example/home\n',
        }),
        snap({
          number: 203,
          title: 'NoLinkSite',
          labels: ['Source request'],
          body: '### Source link\n\n_No response_\n',
        }),
        snap({
          number: 204,
          title: 'AniDB [EN]: Add subtitle filter',
          labels: ['Feature request'],
        }),
      ],
      { origin: 'https://t.example' },
    );

    expect(res.adopted).toBe(2);
    expect(res.linked).toBe(1);
    expect(res.review).toBe(1);

    const [dup] = await rawDb
      .select()
      .from(schema.reports)
      .where(eq(schema.reports.id, existingReq!.id));
    expect(dup?.githubIssue).toBe(202);

    const [adoptedReq] = await rawDb
      .select()
      .from(schema.reports)
      .where(eq(schema.reports.githubIssue, 201));
    expect(adoptedReq?.kind).toBe('request');
    expect(adoptedReq?.proposedUrl).toBe('https://brandnew.example');

    const [adoptedFeat] = await rawDb
      .select()
      .from(schema.reports)
      .where(eq(schema.reports.githubIssue, 204));
    expect(adoptedFeat?.kind).toBe('feature');
    expect(adoptedFeat?.sourceId).toBe('3556703948634317295');

    const [queued] = await rawDb
      .select()
      .from(schema.githubIssues)
      .where(eq(schema.githubIssues.number, 203));
    expect(queued?.reportId).toBeNull();
  });
});

describe('adoptIssue', () => {
  test('adopts an unmatched source request and still rejects an unmatched bug', async () => {
    await rawDb.insert(schema.githubIssues).values([
      {
        number: 301,
        title: 'Add ManualSite',
        state: 'open',
        labels: JSON.stringify(['Source request']),
      },
      {
        number: 302,
        title: 'MysterySource [EN]: broken',
        state: 'open',
        labels: JSON.stringify(['Bug']),
      },
    ]);

    const reqRes = await adoptIssue(301, ACTOR);
    expect(reqRes.ok).toBe(true);

    const bugRes = await adoptIssue(302, ACTOR);
    expect(bugRes.ok).toBe(false);
  });
});

describe('reconcileImportedReports', () => {
  test('repairs bot, unmatched non-Latin, problem key, and headline rows idempotently while respecting collisions and human rows', async () => {
    const animeStream = ALL_SOURCES.find((s) => s.name === 'Anime-Stream')!;
    const animesOnline = ALL_SOURCES.find((s) => s.name === 'Animes Online Cloud')!;
    const smartAnimes = ALL_SOURCES.find((s) => s.name === 'SmartAnimes')!;
    const kuramanime = ALL_SOURCES.find((s) => s.name === 'Kuramanime')!;

    await rawDb.insert(schema.reports).values([
      {
        kind: 'bug',
        proposedName: 'Dependency Dashboard',
        lang: 'all',
        title: 'Dependency Dashboard',
        status: 'open',
        reporterId: '0',
        githubIssue: 35,
      },
      {
        kind: 'bug',
        sourceId: animeStream.id,
        lang: 'de',
        cause: 'other',
        stage: null,
        problem: 'other',
        title: 'Browsing broken',
        status: 'open',
        reporterId: '0',
        githubIssue: 623,
      },
      {
        kind: 'bug',
        sourceId: animesOnline.id,
        lang: 'pt-BR',
        cause: 'other',
        stage: null,
        problem: 'other',
        title: 'Nenhum Episódio Encontrado',
        status: 'open',
        reporterId: '0',
        githubIssue: 577,
      },
      {
        kind: 'bug',
        sourceId: smartAnimes.id,
        lang: 'pt-BR',
        cause: 'geo',
        stage: null,
        problem: 'other',
        title: 'Cover images are not shown',
        status: 'open',
        reporterId: '0',
        githubIssue: 1044,
      },
      {
        kind: 'domain',
        sourceId: null,
        proposedName: 'IYF',
        lang: 'zh',
        cause: 'domain',
        stage: 'browse',
        problem: 'moved',
        title: 'Domain Changed',
        status: 'open',
        reporterId: '0',
        githubIssue: 1334,
      },
      {
        kind: 'bug',
        sourceId: kuramanime.id,
        lang: 'id',
        cause: 'extractor',
        stage: 'video',
        problem: 'no-video',
        title: 'Kuramanime [ID] No Available Video',
        status: 'open',
        reporterId: '0',
        githubIssue: 1019,
      },
      {
        kind: 'bug',
        sourceId: '7859804793032054884',
        lang: 'zh',
        cause: 'other',
        stage: null,
        problem: 'other',
        title: 'Existing report',
        status: 'open',
        reporterId: 'human-1',
      },
      {
        kind: 'bug',
        sourceId: null,
        proposedName: 'Xiaoxintv',
        lang: 'zh',
        cause: 'other',
        stage: null,
        problem: 'other',
        title: 'Missing Thumbnails',
        status: 'open',
        reporterId: '0',
        githubIssue: 226,
      },
      {
        kind: 'bug',
        sourceId: kuramanime.id,
        lang: 'id',
        cause: 'other',
        stage: 'browse',
        problem: 'no-browse',
        title: 'Kuramanime [ID] : Human title',
        status: 'open',
        reporterId: 'human-1',
        githubIssue: 9999,
      },
    ]);

    const snapshots: IssueSnapshot[] = [
      snap({ number: 35, title: 'Dependency Dashboard', labels: ['dependencies'], author: 'renovate[bot]' }),
      snap({ number: 623, title: 'Anime-Stream [DE] : Browsing broken', labels: ['Bug'] }),
      snap({ number: 577, title: 'Animes Online Cloud [PT]: Nenhum Episódio Encontrado', labels: ['Bug'] }),
      snap({ number: 1044, title: 'SmartAnimes [PT]: Cover images are not shown', labels: ['Bug', 'Geo-blocked'] }),
      snap({ number: 1334, title: 'IYF [ZH]: Domain Changed', labels: ['Bug', 'Domain changed'] }),
      snap({ number: 1019, title: 'Kuramanime [ID] No Available Video', labels: ['Bug'] }),
      snap({ number: 226, title: 'Xiaoxintv [ZH]: Missing Thumbnails', labels: ['Bug'] }),
      snap({ number: 9999, title: 'Kuramanime [ID] : Human title', labels: ['Bug'] }),
    ];

    const first = await reconcileImportedReports(SYNC_ACTOR, snapshots);
    expect(first).toBe(6);

    const byIssue = new Map(
      (await rawDb.select().from(schema.reports)).map((r) => [r.githubIssue, r]),
    );

    expect(byIssue.get(35)?.status).toBe('wont_fix');
    expect(byIssue.get(35)?.statusNote).toBe('Automated bot issue, not an extension report');
    expect(byIssue.get(623)?.problem).toBe('no-browse');
    expect(byIssue.get(623)?.stage).toBe('browse');
    expect(byIssue.get(577)?.problem).toBe('no-episodes');
    expect(byIssue.get(577)?.stage).toBe('episodes');
    expect(byIssue.get(1044)?.problem).toBe('blocked');
    expect(byIssue.get(1044)?.stage).toBe('browse');
    expect(byIssue.get(1334)?.sourceId).toBe('3164438094592800620');
    expect(byIssue.get(1334)?.proposedName).toBeNull();
    expect(byIssue.get(1019)?.title).toBe('No Available Video');
    expect(byIssue.get(226)?.sourceId).toBeNull();
    expect(byIssue.get(9999)?.title).toBe('Kuramanime [ID] : Human title');

    const second = await reconcileImportedReports(SYNC_ACTOR, snapshots);
    expect(second).toBe(0);
  });
});
