import type { PoRankCandidate } from './type';

export type { PoRankCandidate } from './type';

// Function words only; words like `get` or `list` name real members.
const STOPWORDS = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'by',
  'can',
  'do',
  'for',
  'from',
  'how',
  'i',
  'in',
  'into',
  'is',
  'it',
  'me',
  'my',
  'of',
  'on',
  'or',
  'please',
  'some',
  'that',
  'the',
  'this',
  'to',
  'use',
  'want',
  'what',
  'with',
]);

/** Lowercased words split on non-alphanumerics and camelCase, without stopwords or a trailing plural `s`. */
export function rankTerms(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/gu, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/gu, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((term) => term !== '' && !STOPWORDS.has(term))
    .map((term) => (term.length > 3 && term.endsWith('s') && !term.endsWith('ss') ? term.slice(0, -1) : term));
}

/**
 * Candidates matching at least half the query's terms, best first: a term in the name scores 3, in the doc 2, in
 * the summary 1. An exact id match ranks first and ties keep input order. A query of only stopwords matches nothing.
 */
export function rankText<T extends PoRankCandidate>(query: string, candidates: readonly T[]): T[] {
  const exact = query.trim().toLowerCase();
  const terms = [...new Set(rankTerms(query))];
  const needed = Math.ceil(terms.length / 2);
  const scored: { candidate: T; score: number }[] = [];
  for (const candidate of candidates) {
    if (candidate.id.toLowerCase() === exact) {
      scored.push({ candidate, score: Number.POSITIVE_INFINITY });
      continue;
    }
    if (terms.length === 0) continue;
    const fields: [Set<string>, number][] = [
      [new Set(rankTerms(candidate.name)), 3],
      [new Set(rankTerms(candidate.doc ?? '')), 2],
      [new Set(rankTerms(candidate.summary ?? '')), 1],
    ];
    let matched = 0;
    let score = 0;
    for (const term of terms) {
      const weight = fields.find(([words]) => words.has(term))?.[1];
      if (weight === undefined) continue;
      matched += 1;
      score += weight;
    }
    if (matched >= needed) scored.push({ candidate, score });
  }
  return scored.sort((left, right) => right.score - left.score).map(({ candidate }) => candidate);
}
