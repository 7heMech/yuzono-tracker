import { CAUSES, KINDS, STAGES, STATUSES } from './db/schema';
import { type Rating } from './rating';
import { normaliseUrl, problemKeyFor, type ProblemKey } from './problems';
import { langLabel, getSource, SOURCES, REMOVED_SOURCES, type Source } from './sources';
import { absoluteDate, reportHeadline } from './format';

/**
 * Everything the GitHub sync needs that does not touch the database.
 *
 * Deliberately free of any import that reaches `cloudflare:workers` — schema,
 * problems, sources and format are all leaves — so this module imports cleanly
 * under `bun test` with no `mock.module` stub. The half that reads or writes D1
 * lives in `github-sync.ts` for that reason. Keep it that way: the signature
 * check and the transition table are the two things here that must never be
 * wrong, and they are only cheap to test while this file stays pure.
 */

export type Kind = (typeof KINDS)[number];
export type Status = (typeof STATUSES)[number];
export type Stage = (typeof STAGES)[number];
export type Cause = (typeof CAUSES)[number];
export type IssueState = 'open' | 'closed';
export type StateReason = 'completed' | 'not_planned' | 'duplicate' | 'reopened' | null;

/** Statuses that mean the report is no longer live demand. */
export const CLOSED_STATUSES = ['fixed', 'wont_fix', 'duplicate'] as const;
export const isClosedStatus = (s: Status) =>
  (CLOSED_STATUSES as readonly string[]).includes(s);

/**
 * One upstream issue, trimmed to what the sync uses. Both entry points build
 * this: the workflow from the REST list response, the webhook from
 * `payload.issue`. Sharing the shape is what lets both paths run the same
 * mapping code, so the two can never disagree about what an issue means.
 */
export interface IssueSnapshot {
  number: number;
  title: string;
  state: IssueState;
  stateReason: StateReason;
  body: string | null;
  labels: string[];
  createdAt: number;
  updatedAt: number;
  /** 👍 count, used to seed votes on adoption as the original import did. */
  reactions: number;
  author?: string | null;
}

const IGNORED_LABELS = new Set(['dependencies', 'github_actions']);
const IGNORED_AUTHORS = new Set(['renovate[bot]', 'dependabot[bot]', 'github-actions[bot]']);

export function isIgnoredIssue(issue: Pick<IssueSnapshot, 'labels' | 'author'>): boolean {
  if (issue.author && IGNORED_AUTHORS.has(issue.author.toLowerCase())) return true;
  return issue.labels.some((l) => IGNORED_LABELS.has(l.toLowerCase()));
}

/* --- signatures ----------------------------------------------------------- */

/**
 * HMAC-SHA256 over the raw body, in GitHub's `sha256=<hex>` framing.
 *
 * There was no crypto anywhere in this codebase before this, so a note on the
 * two things that are easy to get wrong. First, the *raw* body has to be
 * hashed: re-serialising the parsed JSON changes bytes GitHub signed, so the
 * caller reads `await request.text()` once and passes that string here rather
 * than a parsed object. Second, `crypto.subtle.verify` is used instead of
 * comparing hex strings, because it compares in constant time by construction
 * — a hand-written `===` on the digest leaks the position of the first wrong
 * byte, which is exactly the signal a forger needs.
 */
export async function verifySignature(
  secret: string,
  rawBody: string,
  header: string | null,
): Promise<boolean> {
  if (!secret || !header) return false;
  const hex = signatureHex(header);
  if (!hex) return false;
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  return crypto.subtle.verify('HMAC', key, hexToBytes(hex), new TextEncoder().encode(rawBody));
}

/** Signs a body the same way, for the workflow side. */
export async function sign(secret: string, rawBody: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(rawBody));
  const hex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `sha256=${hex}`;
}

/**
 * Pulls the hex out of a `sha256=…` header, or null if it is not shaped like
 * one. Checked before the secret is read, so a request with a malformed or
 * missing signature is refused without costing a D1 round trip — which is what
 * stops an unauthenticated public route from being a free database query.
 */
export function signatureHex(header: string | null): string | null {
  if (!header) return null;
  const m = /^sha256=([0-9a-f]{64})$/.exec(header.trim().toLowerCase());
  return m ? m[1] : null;
}

const hexToBytes = (hex: string) => {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
};

/* --- state mapping -------------------------------------------------------- */

/**
 * What a *closure* means here. `state_reason` is in the payload and is far more
 * reliable than reading labels for it: it is a closed set GitHub maintains,
 * whereas labels are free-form and get renamed.
 */
export function closedStatusFor(reason: StateReason): Status {
  switch (reason) {
    case 'not_planned':
      return 'wont_fix';
    case 'duplicate':
      return 'duplicate';
    // `completed`, and anything unrecognised. An issue closed with no reason at
    // all is overwhelmingly a fix in this repo's history.
    default:
      return 'fixed';
  }
}

/**
 * The one rule this whole feature turns on: **act on transitions, never on
 * disagreement.**
 *
 * We have no write access upstream, so the tracker can never close a GitHub
 * issue. "Report is fixed here, issue still open there" is therefore the normal
 * resting state after every moderator fix, not an anomaly to correct. A sync
 * that reopened whenever the two disagreed would undo every moderator decision
 * on every pass, forever — silently, and only visibly weeks later as staff
 * wondering why their work keeps reverting.
 *
 * Comparing the *previously observed* upstream state against the current one
 * avoids that without giving up reopens. Returns the status to apply, or null
 * for "nothing happened upstream, leave it alone".
 *
 * `lastSeen` is null on first sight, where a closure still applies but a reopen
 * is never inferred: with no prior observation there is no evidence of one.
 */
export function transitionFor(
  lastSeen: IssueState | null,
  current: IssueState,
  reason: StateReason,
): Status | null {
  if (current === 'closed' && lastSeen !== 'closed') return closedStatusFor(reason);
  // Reopened. `confirmed` rather than `open`: an issue someone bothered to
  // reopen is a problem known to be real, which is what that status means.
  if (current === 'open' && lastSeen === 'closed') return 'confirmed';
  return null;
}

/** For the mismatch list: we say done, upstream still says open. */
export const isMismatch = (trackerStatus: Status, current: IssueState) =>
  current === 'open' && isClosedStatus(trackerStatus);

/* --- matching ------------------------------------------------------------- */

/**
 * Source, language, kind, cause and stage inference, moved here from
 * scripts/import-issues.ts so the live sync and the one-off importer answer to
 * one implementation. The script now imports these. That matters more than it
 * looks: these heuristics were tuned against the real 468-issue backlog, and a
 * second copy in the Worker would drift from the seed and dedupe differently.
 */

export const norm = (s: string) =>
  s
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');

const LANG_TAG: Record<string, string> = {
  en: 'en', es: 'es', pt: 'pt-BR', 'pt-br': 'pt-BR', fr: 'fr', ar: 'ar',
  id: 'id', it: 'it', ita: 'it', de: 'de', ru: 'ru', vi: 'vi', zh: 'zh',
  tr: 'tr', pl: 'pl', hi: 'hi', ko: 'ko', ja: 'ja', sr: 'sr', uk: 'uk',
  multi: 'all', all: 'all',
};

export function explicitLangOf(title: string): string | null {
  const bracket = title.match(/\[([A-Za-z-]{2,6})\]/)?.[1]?.toLowerCase();
  if (bracket && LANG_TAG[bracket]) return LANG_TAG[bracket];
  for (const m of title.matchAll(/\(([A-Za-z-]{2,6})\)/g)) {
    const tag = m[1].toLowerCase();
    if (LANG_TAG[tag]) return LANG_TAG[tag];
  }
  return null;
}

export function headOf(title: string) {
  const bracket = title.search(/\s*\[[A-Za-z-]{2,6}\]/);
  if (bracket !== -1) return title.slice(0, bracket).trim();
  for (const m of title.matchAll(/\s*\(([A-Za-z-]{2,6})\)/g)) {
    if (LANG_TAG[m[1].toLowerCase()]) return title.slice(0, m.index).trim();
  }
  const sep = title.search(/:\s|:$|\s+[-–]\s+/);
  if (sep !== -1) return title.slice(0, sep).trim();
  const paren = title.indexOf('(');
  if (paren !== -1) return title.slice(0, paren).trim();
  return title.trim();
}

/* The three shapes a request title takes around the name of the site.
   Applied in order — filler, ask, filler — and once each, never in a loop:
   stripping generic words repeatedly would eat real names ("The Anime Place"
   becoming "Anime Place"). "new" only counts as filler in front of a filler
   noun for the same reason, so a site actually called "New Anime Site" keeps
   its name while a title of "New Source" is recognised as saying nothing.

   Each pattern has to end at whitespace, a separator or the end of the string.
   Without that, "Request to add New Source/extension for movie" had "New
   Source" taken out of the middle of a name and became "/extension for
   movie" — the slash is a word boundary, but it is not the end of a word. */
const FILLER =
  /^(?:new\s+)?(?:sources?|extensions?|sites?|websites?)(?:\s+request)?(?:\s+for)?(?=$|[\s:,\-–])[\s:,\-–]*/i;
const ASK =
  /^(?:(?:please|pls|plz|kindly)\s+)?(?:requests?(?:ing)?(?:\s+to\s+add)?|add(?:ing)?)(?=$|[\s:,\-–])[\s:,\-–]*/i;
const THANKS = /[\s,]*\b(?:please|pls|plz|thanks|thank\s+you|thx)\b[.!\s]*$/i;

/**
 * The site a source request is actually asking for, out of its issue title.
 *
 * Requests are titled by hand, so a good few of the 198 say the ask as well as
 * the name: "Add PirateXplay", "Source request for movie box", "Add LaMovie
 * please". Both the row's name and its headline are built from this string, and
 * the headline prefixes "Add" — so those rows read "Add PirateXplay · Add Add
 * PirateXplay", with the word said twice in one line and the site named once.
 *
 * Returns null for anything it cannot improve: a title that was already just a
 * name ("AnimeFire"), and a title with nothing but the ask in it ("Source
 * request", "New Source", "Adding source request"). Neither is a failure, and
 * both mean the same thing to a caller — keep the raw title. The issue in the
 * second case genuinely does not name a site, and "Unknown" is a worse thing to
 * print than the words somebody actually wrote.
 */
export function requestedName(head: string): string | null {
  let v = head.trim().replace(/\s+/g, ' ');
  v = v.replace(FILLER, '');
  v = v.replace(ASK, '');
  v = v.replace(FILLER, '');
  v = v.replace(THANKS, '');
  v = v.replace(/^[\s:,\-–]+|[\s:,\-–]+$/g, '');
  // Nothing recognisable as a name: no letters or digits, or a single stray
  // character left behind by the stripping above.
  if (norm(v).length < 2) return null;
  return v === head.trim().replace(/\s+/g, ' ') ? null : v;
}

export function isGenericRequestName(name: string): boolean {
  let v = name.trim().replace(/\s+/g, ' ');
  v = v.replace(FILLER, '');
  v = v.replace(ASK, '');
  v = v.replace(FILLER, '');
  v = v.replace(THANKS, '');
  v = v.replace(/^[\s:,\-–]+|[\s:,\-–]+$/g, '');
  return norm(v).length < 2 || norm(name) === 'unknown';
}

const hasLatinOrDigit = (s: string) => /[a-z0-9]/i.test(s);

const nameIndex = (() => {
  const index = new Map<string, Source[]>();
  const add = (k: string, s: Source) => {
    if (!k) return;
    const existing = index.get(k);
    if (!existing) {
      index.set(k, [s]);
    } else if (!existing.some((x) => x.id === s.id)) {
      existing.push(s);
    }
  };
  const ordered = [...SOURCES, ...REMOVED_SOURCES];
  for (const s of ordered) {
    add(norm(s.name), s);
  }
  for (const s of ordered) {
    if (hasLatinOrDigit(s.name)) continue;
    const pkgTail = norm(s.extPkg.split('.').pop() ?? '');
    if (pkgTail) {
      const existing = index.get(pkgTail);
      if (!existing || existing.every((x) => !hasLatinOrDigit(x.name))) {
        add(pkgTail, s);
      }
    }
    const slugKey = norm(s.slug);
    if (slugKey && !index.has(slugKey)) {
      add(slugKey, s);
    }
  }
  return index;
})();

export type MatchHow = 'exact' | 'prefix' | 'none';

export function matchSourceHow(title: string): { sourceId?: string; how: MatchHow } {
  if (title.trimStart().startsWith(':')) return { how: 'none' };
  const lang = explicitLangOf(title);
  const pickCandidate = (candidates: Source[]) =>
    (lang ? (candidates.find((s) => s.lang === lang) ?? candidates[0]) : candidates[0]).id;

  const rawHead = headOf(title);
  const heads = [rawHead];
  const noParen = rawHead.replace(/\s*\([^)]*\)\s*$/, '').trim();
  if (noParen && noParen !== rawHead) heads.push(noParen);
  const colonIdx = rawHead.indexOf(':');
  if (colonIdx !== -1) {
    const beforeColon = rawHead.slice(0, colonIdx).trim();
    if (beforeColon && beforeColon !== rawHead) heads.push(beforeColon);
  }
  for (const h of heads) {
    const k = norm(h);
    if (!k) continue;
    const exact = nameIndex.get(k);
    if (exact) return { sourceId: pickCandidate(exact), how: 'exact' };
  }
  const head = norm(rawHead);
  if (!head) return { how: 'none' };
  for (const [k, cands] of nameIndex) {
    if (k.length >= 4 && (head.startsWith(k) || k.startsWith(head))) {
      return { sourceId: pickCandidate(cands), how: 'prefix' };
    }
  }
  return { how: 'none' };
}

/** Kept for the importer, which only ever wanted the id. */
export const matchSource = (title: string) => matchSourceHow(title).sourceId;

export function langOf(title: string, sourceId?: string) {
  const tag = explicitLangOf(title);
  if (tag) return tag;
  if (sourceId) return getSource(sourceId)?.lang ?? 'all';
  return 'all';
}

export function kindOf(l: string[]): Kind {
  if (l.includes('Source request')) return 'request';
  if (l.includes('Source is down')) return 'dead';
  if (l.includes('Domain changed')) return 'domain';
  if (l.includes('Feature request')) return 'feature';
  if (l.includes('Meta request')) return 'meta';
  return 'bug';
}

/**
 * Labels are authoritative; the problem text is the fallback. Note this reads
 * the *problem*, never the full title — source names poison the match
 * ("Streamingcommunity: Error 404 (Search)" contains "stream").
 */
export function causeOf(l: string[], problemText: string): Cause {
  if (l.includes('Redesign')) return 'redesign';
  if (l.includes('Cloudflare protected')) return 'cloudflare';
  if (l.includes('Geo-blocked')) return 'geo';
  if (l.includes('Domain changed')) return 'domain';
  if (l.includes('Source is down')) return 'down';
  const t = problemText.toLowerCase();
  if (/video|playback|black screen|ffmpeg|server|player|not loading|no stream|can'?t play|won'?t play/.test(t)) return 'extractor';
  if (/domain|url change|moved|new (site|url)/.test(t)) return 'domain';
  if (/redesign|switched to|2\.0|new version|site chang/.test(t)) return 'redesign';
  if (/cloudflare|\bcf\b|captcha|challenge/.test(t)) return 'cloudflare';
  if (/geo|region|country|blocked in/.test(t)) return 'geo';
  if (/40[0-9]|5[0-9][0-9]|not found|down|dead|offline|unavailable/.test(t)) return 'down';
  return 'other';
}

export function stageOf(problemText: string, cause: Cause): Stage | null {
  const t = problemText.toLowerCase();
  if (/search|latest|popular|\btab\b|brows(?:e|ing)|filter|library|results?|listings?/.test(t)) return 'browse';
  if (/epis[oó]d|chapter|eplist|season/.test(t)) return 'episodes';
  if (/video|black screen|ffmpeg|server|download|stream|player|playback|subtitle/.test(t)) return 'video';
  if (cause === 'redesign' || cause === 'domain' || cause === 'down' || cause === 'cloudflare' || cause === 'geo') return 'browse';
  if (cause === 'extractor') return 'video';
  return null;
}

export function problemOf(title: string) {
  let rest = title;
  const bracket = title.match(/^.+?\[[A-Za-z-]{2,6}\]\s*(?:[:\-–]\s*)?(.+)$/);
  if (bracket) {
    rest = bracket[1];
  } else {
    const paren = title.match(/^.+?\(([A-Za-z-]{2,6})\)\s*(?:[:\-–]\s*)?(.+)$/);
    if (paren && LANG_TAG[paren[1].toLowerCase()]) {
      rest = paren[2];
    } else {
      const sep = title.match(/^.{1,48}?(?::\s+|\s+[-–]\s+)(.+)$/);
      if (sep) rest = sep[1];
    }
  }
  rest = rest.trim();
  return (rest.charAt(0).toUpperCase() + rest.slice(1)).slice(0, 160);
}

export interface Classified {
  how: MatchHow;
  sourceId: string | null;
  /** Display name when nothing matched, so an unmatched row still reads. */
  proposedName: string | null;
  /** The site a source request names, read out of the issue body. Requests only. */
  proposedUrl: string | null;
  kind: Kind;
  lang: string;
  rating: Rating;
  stage: Stage | null;
  cause: Cause | null;
  problem: ProblemKey | null;
  title: string;
  /**
   * Whether this is confident enough to act on unattended. False sends it to
   * /review. A prefix-only source match or a problem key that lands on `other`
   * are both guesses, and a report filed against the wrong source costs more to
   * unpick than it costs a moderator to confirm.
   */
  confident: boolean;
  /** Plain-words explanation for /review. Never a score or a badge. */
  why: string;
}

export function ratingFor(
  source: { rating: Rating } | undefined | null,
  labels: string[],
): Rating {
  return source ? source.rating : labels.includes('18+') ? 'nsfw' : 'safe';
}

/**
 * The address a source request gives, out of the issue body.
 *
 * 02_request_source.yml has asked for it under `### Source link` since issue #9,
 * so this is reading a form field rather than guessing at prose — and it is the
 * only place the address exists. The original backlog import never captured it,
 * which is why 198 requests on the board named a site without saying which site:
 * the name alone does not identify one, and half of them are a word plus a TLD
 * somebody has to guess at.
 *
 * A missing or unfilled section answers null. `_No response_` — GitHub's
 * placeholder for a skipped optional field — has no dot in it, so normaliseUrl
 * refuses it along with the other things that are not addresses.
 */
export function sourceLinkFromBody(body: string | null): string | null {
  if (!body) return null;
  const heading = /^[ \t]*#{1,6}[ \t]*Source link[ \t]*$/im.exec(body);
  if (!heading) return null;

  for (const raw of body.slice(heading.index + heading[0].length).split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    // The next section started, so this one was left empty.
    if (/^#{1,6}\s/.test(line)) return null;
    // People paste a bare URL, but a markdown link happens often enough to be
    // worth the one regex — the target, not the words wrapped around it.
    const md = /\((https?:\/\/[^)\s]+)\)/.exec(line);
    const tok = (md ? md[1] : line.split(/\s+/)[0]).replace(/^["'`<(\[]+|["'`>)\],.;]+$/g, '');
    return normaliseUrl(tok);
  }
  return null;
}

export function classifyIssue(issue: IssueSnapshot): Classified {
  const kind = kindOf(issue.labels);
  const m = kind === 'request' ? { how: 'none' as MatchHow } : matchSourceHow(issue.title);
  const sourceId = m.sourceId ?? null;
  const lang = langOf(issue.title, m.sourceId);
  /* One string behind both the name and the headline, so they cannot disagree.
     Only a request gets the ask stripped out of it; on every other kind the
     head is a source name already and requestedName has no business touching
     it. */
  const head = headOf(issue.title);
  const named = (kind === 'request' ? requestedName(head) : null) ?? head;
  const title =
    kind === 'request' ? `Add ${named.slice(0, 70) || 'this source'}` : problemOf(issue.title);
  const cause =
    kind === 'bug' || kind === 'domain' || kind === 'dead' ? causeOf(issue.labels, title) : null;
  const stage = cause ? stageOf(title, cause) : null;
  const problem = problemKeyFor(kind, stage, cause, !!sourceId);
  const source = sourceId ? getSource(sourceId) : undefined;

  const proposedName = sourceId ? null : named.slice(0, 80) || 'Unknown';
  const proposedUrl = kind === 'request' ? sourceLinkFromBody(issue.body) : null;
  const cleanProblem = problem !== null && problem !== 'other';
  const confident =
    kind === 'request'
      ? proposedUrl !== null && !isGenericRequestName(proposedName ?? '')
      : kind === 'feature'
        ? m.how === 'exact' && sourceId !== null && title.trim().length >= 3
        : kind === 'meta' || kind === 'removal'
          ? false
          : m.how === 'exact' && cleanProblem;
  const goneNote = source?.removed
    ? ` That source was removed from the catalogue on ${absoluteDate(source.removed)}.`
    : '';
  const why =
    kind === 'request'
      ? confident
        ? `Source request for "${proposedName}" with site link.`
        : !proposedUrl
          ? `Source request for "${proposedName}", with no site link in the issue body.`
          : 'Source request title does not name a specific site.'
      : kind === 'feature'
        ? m.how === 'exact'
          ? `Feature request for ${source?.name ?? 'a source'}.${goneNote}`
          : m.how === 'none'
            ? `No catalogue source matches "${headOf(issue.title) || issue.title}".`
            : `Matched ${source?.name ?? 'a source'} by name prefix, not exactly.${goneNote}`
        : kind === 'meta' || kind === 'removal'
          ? 'Meta request awaiting moderator review.'
          : m.how === 'none'
            ? `No catalogue source matches "${headOf(issue.title) || issue.title}".`
            : m.how === 'prefix'
              ? `Matched ${source?.name ?? 'a source'} by name prefix, not exactly.${goneNote}`
              : cleanProblem
                ? `Matched ${source?.name ?? 'a source'} exactly.${goneNote}`
                : `Matched ${source?.name ?? 'a source'} exactly, but the problem is unclear from the labels.${goneNote}`;

  return {
    how: m.how,
    sourceId,
    proposedName,
    proposedUrl,
    kind,
    lang,
    rating: ratingFor(source, issue.labels),
    stage,
    cause,
    problem,
    title,
    confident,
    why,
  };
}

/* --- promotion ------------------------------------------------------------ */

/**
 * The upstream issue-form template per kind. These filenames are already
 * recorded against the enum in db/schema.ts.
 */
const TEMPLATES: Record<Kind, string> = {
  bug: '01_report_issue.yml',
  request: '02_request_source.yml',
  domain: '03_report_url_change.yml',
  dead: '04_report_dead_source.yml',
  feature: '05_request_feature.yml',
  meta: '06_request_meta.yml',
  removal: '07_request_removal.yml',
};

export interface PromotableReport {
  id: number;
  kind: Kind;
  title: string;
  lang: string;
  sourceId: string | null;
  proposedName: string | null;
  stage: Stage | null;
  cause: Cause | null;
  /** Address for a source request (02) or removal (07). */
  proposedUrl?: string | null;
  /** New address for a domain change (03). */
  newUrl?: string | null;
  /** Free-form detail from the report form, prefilled into other-details or feature-description. */
  body?: string | null;
  rating?: Rating | null;
  extVersion?: string | null;
  appName?: string | null;
  appVersion?: string | null;
}

/**
 * The title we would file upstream, in the `Name [LANG]: problem` shape the
 * repo's existing 468 issues use. Also the fallback used to recognise the
 * created issue when it comes back to us, so it has to be deterministic.
 */
export function promoteTitle(r: PromotableReport): string {
  const name = r.sourceId
    ? (getSource(r.sourceId)?.name ?? r.proposedName ?? 'Unknown')
    : (r.proposedName ?? 'Unknown');
  const tag = r.lang && r.lang !== 'all' ? ` [${r.lang.toUpperCase()}]` : '';
  return `${name}${tag}: ${reportHeadline(r)}`;
}

/**
 * A prefilled issue-form URL rather than `POST /issues`, because this install
 * holds no GitHub token and needs no `issues: write` anywhere. The moderator
 * submits the form; the next sync pass recognises the new issue and links it,
 * so nobody ever pastes an issue number back by hand.
 *
 * GitHub issue *forms* (YAML) are prefilled via query parameters keyed by the
 * field `id` — e.g. `?name=AniWaves&link=https://…&language=English` for
 * `02_request_source.yml`. The generic `body` parameter is for markdown
 * templates and is ignored by forms, so each kind maps its report columns onto
 * the ids its template actually exposes. The tracker backlink is written into
 * `other-details` (present on every template) so it survives into the rendered
 * issue body where `reportIdFromBody` can find it; `body` is kept as well for
 * the fallback path and for older templates. `promoteTitle` remains the
 * fallback when the backlink does not survive.
 */
export function promoteUrl(r: PromotableReport, repo: string, origin: string): string {
  const u = new URL(`https://github.com/${repo}/issues/new`);
  u.searchParams.set('template', TEMPLATES[r.kind]);
  u.searchParams.set('title', promoteTitle(r));

  const backlink = `Tracked at ${origin}/report/${r.id}`;
  // Keep `body` for the generic fallback; forms ignore unknown params, so this
  // is harmless when `other-details` is the one that actually shows.
  u.searchParams.set('body', backlink);

  const source = r.sourceId ? getSource(r.sourceId) : undefined;
  const sourceName = source?.name ?? r.proposedName ?? 'Unknown';
  const langName = r.lang ? langLabel(r.lang) : '';

  // Shared builder for `other-details` — every template has it. The report's
  // own `body` (detail field) comes first so a maintainer sees the user's
  // words before the tracker bookkeeping. 1500 *encoded* chars keeps the whole
  // URL well under GitHub's ~8192 limit after percent-encoding. The backlink is
  // always kept; a very long body is truncated to make room for it rather than
  // pushing it out, because `reportIdFromBody` needs it to link the issue back.
  // LIMIT is a budget on encodeURIComponent(...) length, not UTF-16 code units,
  // so non-ASCII (e.g. 9 bytes per CJK char after encoding) cannot overflow the URL.
  const LIMIT = 1500;
  const fitEncoded = (s: string, budget: number) => {
    let out = s;
    while (out.length > 0) {
      let encLen: number;
      try {
        encLen = encodeURIComponent(out).length;
      } catch {
        // Slice landed inside a surrogate pair — drop the dangling high surrogate.
        out = out.slice(0, -1);
        continue;
      }
      if (encLen <= budget) break;
      let nextLen = Math.max(0, Math.floor(out.length * 0.9) - 1);
      // Avoid splitting a surrogate pair (emoji) which would throw on encode.
      if (nextLen > 0 && nextLen < out.length) {
        const prev = out.charCodeAt(nextLen - 1);
        const next = out.charCodeAt(nextLen);
        if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) nextLen -= 1;
      }
      // Ensure progress even when 0.9 rounding stalls on tiny strings.
      if (nextLen >= out.length) nextLen = out.length - 1;
      out = out.slice(0, nextLen);
    }
    return out;
  };
  const truncate = (s: string) => fitEncoded(s, LIMIT);
  const buildOtherDetails = () => {
    const nsfwPart =
      r.rating === 'nsfw'
        ? '18+/NSFW = yes'
        : r.rating === 'mixed'
          ? '18+/NSFW = mixed'
          : '';
    let bodyPart = r.body ?? '';
    const sep = '\n\n';
    const encodedBacklink = encodeURIComponent(backlink).length;
    const sepLen = encodeURIComponent(sep).length;
    const nsfwEncoded = nsfwPart ? encodeURIComponent(nsfwPart).length : 0;
    // Reserve encoded budget for backlink, separators and nsfwPart first.
    // Body is the only part that can be arbitrarily long, so it shrinks.
    let bodyBudget = LIMIT - encodedBacklink;
    if (nsfwPart) bodyBudget -= nsfwEncoded + sepLen;
    if (bodyPart) bodyBudget -= sepLen;
    if (bodyPart) {
      if (bodyBudget <= 0) {
        bodyPart = '';
      } else {
        bodyPart = fitEncoded(bodyPart, bodyBudget);
        // Re-shrink if rounding left us just over (double-check total).
        while (
          bodyPart.length > 0 &&
          encodeURIComponent(bodyPart).length + sepLen + encodedBacklink + (nsfwPart ? nsfwEncoded + sepLen : 0) > LIMIT
        ) {
          bodyPart = fitEncoded(bodyPart, encodeURIComponent(bodyPart).length - 1);
        }
      }
    }
    const parts: string[] = [];
    if (bodyPart) parts.push(bodyPart);
    if (nsfwPart) parts.push(nsfwPart);
    parts.push(backlink);
    return parts.join(sep);
  };

  switch (r.kind) {
    case 'request': {
      // 02_request_source.yml: name, link, language, other-details
      const name = r.proposedName ?? sourceName;
      if (name && name !== 'Unknown') u.searchParams.set('name', name);
      if (r.proposedUrl) u.searchParams.set('link', r.proposedUrl);
      if (langName) u.searchParams.set('language', langName);
      u.searchParams.set('other-details', buildOtherDetails());
      break;
    }
    case 'bug': {
      // 01_report_issue.yml: source, language, which-app, app-version, reproduce-steps, expected-behavior, actual-behavior, android-version, other-details
      // Source information placeholder is "AnimePahe 14.19 (English)"
      const ver = r.extVersion || source?.extVersion || '';
      const srcInfo = ver
        ? `${sourceName} ${ver} (${langName || r.lang})`
        : langName
          ? `${sourceName} (${langName})`
          : sourceName;
      u.searchParams.set('source', srcInfo);
      if (langName) u.searchParams.set('language', langName);
      if (r.appName) u.searchParams.set('which-app', r.appName);
      if (r.appVersion) u.searchParams.set('app-version', r.appVersion);
      const detail = r.body?.trim() ? r.body.trim() : reportHeadline(r as Parameters<typeof reportHeadline>[0]);
      u.searchParams.set('reproduce-steps', truncate(detail));
      u.searchParams.set('actual-behavior', truncate(detail));
      const expected =
        r.stage === 'video'
          ? 'Video should play correctly'
          : r.stage === 'episodes'
            ? 'Episodes should be listed correctly'
            : r.stage === 'browse'
              ? 'Search and browsing should work correctly'
              : 'Source should work as expected';
      u.searchParams.set('expected-behavior', truncate(expected));
      const androidHint =
        r.appName && r.appVersion
          ? `Reported via ${r.appName} ${r.appVersion} — Android version not captured via tracker`
          : 'Not specified via tracker';
      u.searchParams.set('android-version', truncate(androidHint));
      u.searchParams.set('other-details', buildOtherDetails());
      break;
    }
    case 'domain': {
      // 03_report_url_change.yml: source, language, link (new URL), other-details
      const ver = r.extVersion || source?.extVersion || '';
      const srcInfo = ver ? `${sourceName} ${ver}` : sourceName;
      u.searchParams.set('source', srcInfo);
      if (langName) u.searchParams.set('language', langName);
      if (r.newUrl) u.searchParams.set('link', r.newUrl);
      u.searchParams.set('other-details', buildOtherDetails());
      break;
    }
    case 'dead': {
      // 04_report_dead_source.yml: source (name), language, link, other-details
      u.searchParams.set('source', sourceName);
      if (langName) u.searchParams.set('language', langName);
      const link = r.proposedUrl || source?.baseUrl || r.newUrl || null;
      if (link) u.searchParams.set('link', link);
      u.searchParams.set('other-details', buildOtherDetails());
      break;
    }
    case 'feature': {
      // 05_request_feature.yml: source, language, feature-description, other-details
      u.searchParams.set('source', sourceName);
      if (langName) u.searchParams.set('language', langName);
      // The user's ask lives in `body` (detail) and `title` (one-line headline).
      // Prefer the longer detail, fall back to the title so the field is never
      // left empty for a row that genuinely has a description.
      const feat = r.body?.trim() ? r.body : r.title;
      if (feat) u.searchParams.set('feature-description', truncate(feat));
      u.searchParams.set('other-details', backlink);
      break;
    }
    case 'meta': {
      // 06_request_meta.yml: feature-description, other-details
      const feat = r.body?.trim() ? r.body : r.title;
      if (feat) u.searchParams.set('feature-description', truncate(feat));
      u.searchParams.set('other-details', backlink);
      break;
    }
    case 'removal': {
      // 07_request_removal.yml: link, other-details
      const link = r.proposedUrl || source?.baseUrl || r.newUrl || null;
      if (link) u.searchParams.set('link', link);
      u.searchParams.set('other-details', buildOtherDetails());
      break;
    }
    default: {
      const _exhaustive: never = r.kind;
      void _exhaustive;
    }
  }

  const TOTAL_LIMIT = 8000;
  let guardAttempts = 0;
  while (u.toString().length > TOTAL_LIMIT && guardAttempts < 15) {
    guardAttempts++;
    const od = u.searchParams.get('other-details');
    if (od && od !== backlink && od.length > backlink.length) {
      u.searchParams.set('other-details', backlink);
      continue;
    }
    const fd = u.searchParams.get('feature-description');
    if (fd) {
      const overflow = u.toString().length - TOTAL_LIMIT;
      const currentEncoded = encodeURIComponent(fd).length;
      const newBudget = Math.max(10, currentEncoded - overflow - 50);
      const trimmed = fitEncoded(fd, newBudget);
      if (trimmed && trimmed.length < fd.length) u.searchParams.set('feature-description', trimmed);
      else u.searchParams.delete('feature-description');
      continue;
    }
    const rs = u.searchParams.get('reproduce-steps');
    if (rs) {
      const overflow = u.toString().length - TOTAL_LIMIT;
      const currentEncoded = encodeURIComponent(rs).length;
      const newBudget = Math.max(10, currentEncoded - overflow - 50);
      const trimmed = fitEncoded(rs, newBudget);
      if (trimmed && trimmed.length < rs.length) u.searchParams.set('reproduce-steps', trimmed);
      else u.searchParams.delete('reproduce-steps');
      continue;
    }
    const ab = u.searchParams.get('actual-behavior');
    if (ab) {
      const overflow = u.toString().length - TOTAL_LIMIT;
      const currentEncoded = encodeURIComponent(ab).length;
      const newBudget = Math.max(10, currentEncoded - overflow - 50);
      const trimmed = fitEncoded(ab, newBudget);
      if (trimmed && trimmed.length < ab.length) u.searchParams.set('actual-behavior', trimmed);
      else u.searchParams.delete('actual-behavior');
      continue;
    }
    const eb = u.searchParams.get('expected-behavior');
    if (eb) {
      const overflow = u.toString().length - TOTAL_LIMIT;
      const currentEncoded = encodeURIComponent(eb).length;
      const newBudget = Math.max(10, currentEncoded - overflow - 20);
      const trimmed = fitEncoded(eb, newBudget);
      if (trimmed && trimmed.length < eb.length) u.searchParams.set('expected-behavior', trimmed);
      else u.searchParams.delete('expected-behavior');
      continue;
    }
    const av = u.searchParams.get('android-version');
    if (av) {
      const overflow = u.toString().length - TOTAL_LIMIT;
      const currentEncoded = encodeURIComponent(av).length;
      const newBudget = Math.max(10, currentEncoded - overflow - 20);
      const trimmed = fitEncoded(av, newBudget);
      if (trimmed && trimmed.length < av.length) u.searchParams.set('android-version', trimmed);
      else u.searchParams.delete('android-version');
      continue;
    }
    const link = u.searchParams.get('link');
    if (link) {
      u.searchParams.delete('link');
      continue;
    }
    const nm = u.searchParams.get('name');
    if (nm) {
      const overflow = u.toString().length - TOTAL_LIMIT;
      const currentEncoded = encodeURIComponent(nm).length;
      const newBudget = Math.max(10, currentEncoded - overflow - 20);
      const trimmed = fitEncoded(nm, newBudget);
      if (trimmed && trimmed.length < nm.length) u.searchParams.set('name', trimmed);
      else u.searchParams.delete('name');
      continue;
    }
    const src = u.searchParams.get('source');
    if (src) {
      const overflow = u.toString().length - TOTAL_LIMIT;
      const currentEncoded = encodeURIComponent(src).length;
      const newBudget = Math.max(10, currentEncoded - overflow - 20);
      const trimmed = fitEncoded(src, newBudget);
      if (trimmed && trimmed.length < src.length) u.searchParams.set('source', trimmed);
      else u.searchParams.delete('source');
      continue;
    }
    const title = u.searchParams.get('title');
    if (title && title.length > 30) {
      const overflow = u.toString().length - TOTAL_LIMIT;
      const currentEncoded = encodeURIComponent(title).length;
      const newBudget = Math.max(10, currentEncoded - overflow - 20);
      u.searchParams.set('title', fitEncoded(title, newBudget));
      continue;
    }
    break;
  }

  return u.toString();
}

/** The backlink promoteUrl plants, read back out of an issue body. */
export function reportIdFromBody(body: string | null): number | null {
  if (!body) return null;
  const m = /\/report\/(\d{1,9})\b/.exec(body);
  return m ? Number(m[1]) : null;
}
