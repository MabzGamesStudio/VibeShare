// The parts of an Explore query: exact filter tokens and the free text that stays fuzzy.
//
// `#tag`, `topic:tag`, `format:format` and `@creator` select exact values. Only the words
// that are left are passed to the fuzzy title/description/creator/topic match. The
// parser lives in shared code so the algorithm node (which filters content) and the
// client (which filters creator, group and topic rows) apply the same token rules.

import { normalizeTag, type Format } from './taxonomy.js';

export interface SearchQueryParts {
  /** Free-text words; the node matches these fuzzily. */
  terms: string[];
  /** Exact creator/group selectors from `@name` tokens (name word, full name or id). */
  creators: string[];
  /** Exact format selectors from `format:<format>` tokens. */
  formats: Format[];
  /** Exact topic selectors from `#tag` / `topic:<tag>` tokens (normalized names or ids). */
  topics: string[];
}

/** The words of a search phrase or a name: lower case, any order, matched partly. */
export function searchWords(text: string): string[] {
  return text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .split(/[^\p{L}\p{N}#@:+-]+/u)
    .filter(Boolean);
}

/** Splits a query into its exact filter tokens and the fuzzy text that remains. */
export function parseSearchQuery(query: string): SearchQueryParts {
  const tokens = searchWords(query);
  const creators = tokens
    .filter((token) => token.startsWith('@'))
    .map((token) => token.slice(1))
    .filter(Boolean);
  const formats = tokens
    .filter((token) => token.startsWith('format:'))
    .map((token) => token.slice(7))
    .filter(Boolean) as Format[];
  const topics = [
    ...tokens.filter((token) => token.startsWith('#')).map((token) => normalizeTag(token.slice(1))),
    ...tokens.filter((token) => token.startsWith('topic:')).map((token) => normalizeTag(token.slice(6))),
  ].filter(Boolean);
  const terms = tokens.filter((token) => !/^[#@]|^(format|topic):/.test(token));
  return { terms, creators, formats, topics };
}

/**
 * Whether an `@creator` token selects this creator/group. The token must be an exact id,
 * the exact name, or one whole word of the name — a partial substring is not enough.
 */
export function creatorMatchesToken(creator: { id?: string; name?: string }, token: string): boolean {
  const wanted = normalizeTag(token.replace(/^@/, ''));
  if (!wanted) return false;
  const id = (creator.id ?? '').trim().toLowerCase();
  if (id === token.replace(/^@/, '').toLowerCase()) return true;
  if (id === wanted) return true;
  const nameWords = searchWords(creator.name ?? '');
  return normalizeTag(nameWords.join(' ')) === wanted || nameWords.includes(wanted);
}

/**
 * Whether a `#tag`/`topic:tag` selector (or a topic name/id from the filter fields)
 * selects this topic. Names compare after normalization; ids compare exactly.
 */
export function topicMatchesToken(topic: { id?: string; name?: string }, token: string): boolean {
  const wanted = normalizeTag(token.replace(/^#/, '').replace(/^topic:/, ''));
  if (!wanted) return false;
  const id = (topic.id ?? '').trim();
  return id === wanted || id.toLowerCase() === wanted || normalizeTag(topic.name ?? '') === wanted;
}
