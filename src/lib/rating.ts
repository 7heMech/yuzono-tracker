export const RATINGS = ['safe', 'mixed', 'nsfw'] as const;
export type Rating = (typeof RATINGS)[number];

export const DEFAULT_RATINGS: readonly Rating[] = ['safe', 'mixed'];
export const ALL_RATINGS: readonly Rating[] = RATINGS;

export const RATING_LABELS: Record<Rating, string> = {
  safe: 'Safe',
  mixed: 'Mixed',
  nsfw: 'NSFW',
};

export const RATING_CODES: Record<Rating, 0 | 1 | 2> = {
  safe: 0,
  nsfw: 1,
  mixed: 2,
};

export const isRating = (v: unknown): v is Rating =>
  typeof v === 'string' && (RATINGS as readonly string[]).includes(v);

export function parseRating(raw: string | null | undefined, fallback: Rating = 'safe'): Rating {
  return isRating(raw) ? raw : fallback;
}

export function ratingFromCode(code: number | undefined): Rating {
  if (code === 1) return 'nsfw';
  if (code === 2) return 'mixed';
  return 'safe';
}

export function ratingFromContentWarning(cw: string | null | undefined): Rating {
  if (cw === 'CONTENT_WARNING_NSFW') return 'nsfw';
  if (cw === 'CONTENT_WARNING_MIXED') return 'mixed';
  return 'safe';
}

export const isLegacyNsfw = (rating: Rating): boolean => rating !== 'safe';

function canonicalRatings(ratings: readonly Rating[]): Rating[] {
  const present = new Set(ratings);
  return RATINGS.filter((r) => present.has(r));
}

export const isDefaultRatings = (ratings: readonly Rating[]): boolean => {
  const ordered = canonicalRatings(ratings);
  return ordered.length === 2 && ordered[0] === 'safe' && ordered[1] === 'mixed';
};

export function serializeRatingFilter(ratings: readonly Rating[]): string {
  const ordered = canonicalRatings(ratings);
  if (ordered.length === 0 || (ordered.length === 2 && ordered[0] === 'safe' && ordered[1] === 'mixed')) {
    return '';
  }
  if (ordered.length === RATINGS.length) return 'all';
  return ordered.join(',');
}

export function parseRatingFilter(params: URLSearchParams): Rating[] {
  if (params.has('rating')) {
    const raw = (params.get('rating') ?? '').trim().toLowerCase();
    if (raw === '' || raw === 'default') return [...DEFAULT_RATINGS];
    if (raw === 'all') return [...ALL_RATINGS];
    const picked = new Set<Rating>();
    for (const part of raw.split(',')) {
      const value = part.trim();
      if (isRating(value)) picked.add(value);
    }
    const ordered = RATINGS.filter((r) => picked.has(r));
    return ordered.length > 0 ? ordered : [...DEFAULT_RATINGS];
  }
  if (params.get('nsfw') === '1') return [...ALL_RATINGS];
  return [...DEFAULT_RATINGS];
}

export function toggleRating(current: readonly Rating[], key: Rating): Rating[] {
  const ordered = canonicalRatings(current);
  const normalized = ordered.length > 0 ? ordered : [...DEFAULT_RATINGS];
  if (normalized.includes(key)) {
    if (normalized.length <= 1) return normalized;
    return normalized.filter((r) => r !== key);
  }
  return canonicalRatings([...normalized, key]);
}
