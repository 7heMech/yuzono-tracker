import { describe, expect, test } from 'bun:test';
import {
  ALL_RATINGS,
  DEFAULT_RATINGS,
  isDefaultRatings,
  isLegacyNsfw,
  isRating,
  parseRating,
  parseRatingFilter,
  ratingFromCode,
  ratingFromContentWarning,
  serializeRatingFilter,
  toggleRating,
} from '../../src/lib/rating';

describe('rating helpers', () => {
  test('isRating and parseRating validate values strictly', () => {
    expect(isRating('safe')).toBe(true);
    expect(isRating('mixed')).toBe(true);
    expect(isRating('nsfw')).toBe(true);
    expect(isRating('SAFE')).toBe(false);
    expect(isRating('adult')).toBe(false);
    expect(isRating(null)).toBe(false);

    expect(parseRating('mixed')).toBe('mixed');
    expect(parseRating('nsfw')).toBe('nsfw');
    expect(parseRating('invalid')).toBe('safe');
    expect(parseRating(undefined, 'nsfw')).toBe('nsfw');
  });

  test('ratingFromCode and ratingFromContentWarning map values cleanly', () => {
    expect(ratingFromCode(0)).toBe('safe');
    expect(ratingFromCode(undefined)).toBe('safe');
    expect(ratingFromCode(1)).toBe('nsfw');
    expect(ratingFromCode(2)).toBe('mixed');

    expect(ratingFromContentWarning('CONTENT_WARNING_SAFE')).toBe('safe');
    expect(ratingFromContentWarning('CONTENT_WARNING_UNSPECIFIED')).toBe('safe');
    expect(ratingFromContentWarning(undefined)).toBe('safe');
    expect(ratingFromContentWarning('CONTENT_WARNING_MIXED')).toBe('mixed');
    expect(ratingFromContentWarning('CONTENT_WARNING_NSFW')).toBe('nsfw');
  });

  test('isLegacyNsfw treats mixed and nsfw as true', () => {
    expect(isLegacyNsfw('safe')).toBe(false);
    expect(isLegacyNsfw('mixed')).toBe(true);
    expect(isLegacyNsfw('nsfw')).toBe(true);
  });

  test('isDefaultRatings recognises only safe and mixed', () => {
    expect(isDefaultRatings(['safe', 'mixed'])).toBe(true);
    expect(isDefaultRatings(['mixed', 'safe'])).toBe(true);
    expect(isDefaultRatings(['safe', 'mixed', 'safe'])).toBe(true);
    expect(isDefaultRatings(['safe'])).toBe(false);
    expect(isDefaultRatings(['safe', 'mixed', 'nsfw'])).toBe(false);
    expect(isDefaultRatings([])).toBe(false);
  });

  test('serializeRatingFilter emits canonical query strings', () => {
    expect(serializeRatingFilter(['safe', 'mixed'])).toBe('');
    expect(serializeRatingFilter(['mixed', 'safe'])).toBe('');
    expect(serializeRatingFilter([])).toBe('');
    expect(serializeRatingFilter(ALL_RATINGS)).toBe('all');
    expect(serializeRatingFilter(['nsfw', 'safe', 'mixed'])).toBe('all');
    expect(serializeRatingFilter(['safe'])).toBe('safe');
    expect(serializeRatingFilter(['mixed'])).toBe('mixed');
    expect(serializeRatingFilter(['nsfw'])).toBe('nsfw');
    expect(serializeRatingFilter(['nsfw', 'safe'])).toBe('safe,nsfw');
    expect(serializeRatingFilter(['nsfw', 'mixed', 'nsfw'])).toBe('mixed,nsfw');
  });

  test('parseRatingFilter handles defaults, subsets, duplicates, invalid input, and legacy nsfw', () => {
    expect(parseRatingFilter(new URLSearchParams(''))).toEqual([...DEFAULT_RATINGS]);
    expect(parseRatingFilter(new URLSearchParams('rating='))).toEqual([...DEFAULT_RATINGS]);
    expect(parseRatingFilter(new URLSearchParams('rating=default'))).toEqual([...DEFAULT_RATINGS]);
    expect(parseRatingFilter(new URLSearchParams('rating=all'))).toEqual([...ALL_RATINGS]);
    expect(parseRatingFilter(new URLSearchParams('rating=safe'))).toEqual(['safe']);
    expect(parseRatingFilter(new URLSearchParams('rating=nsfw,safe,nsfw'))).toEqual(['safe', 'nsfw']);
    expect(parseRatingFilter(new URLSearchParams('rating=MIXED, invalid'))).toEqual(['mixed']);
    expect(parseRatingFilter(new URLSearchParams('rating=bogus'))).toEqual([...DEFAULT_RATINGS]);
    expect(parseRatingFilter(new URLSearchParams('nsfw=1'))).toEqual([...ALL_RATINGS]);
    expect(parseRatingFilter(new URLSearchParams('nsfw=1&rating=safe'))).toEqual(['safe']);
    expect(parseRatingFilter(new URLSearchParams('nsfw=1&rating='))).toEqual([...DEFAULT_RATINGS]);
  });

  test('toggleRating adds and removes in canonical order and keeps at least one active', () => {
    expect(toggleRating(['safe', 'mixed'], 'nsfw')).toEqual(['safe', 'mixed', 'nsfw']);
    expect(toggleRating(['safe', 'mixed'], 'mixed')).toEqual(['safe']);
    expect(toggleRating(['safe'], 'safe')).toEqual(['safe']);
    expect(toggleRating(['nsfw'], 'nsfw')).toEqual(['nsfw']);
    expect(toggleRating(['nsfw'], 'safe')).toEqual(['safe', 'nsfw']);
    expect(toggleRating([], 'mixed')).toEqual(['safe']);
  });
});
