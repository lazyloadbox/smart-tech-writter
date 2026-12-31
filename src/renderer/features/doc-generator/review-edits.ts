import type { DocumentDraft, ReviewComment } from '../../../shared/types/document.types';

/**
 * Replace the first occurrence of `search`: exact match first, then a
 * case-insensitive match that tolerates whitespace / line-ending differences.
 */
export function replaceFirst(
  text: string,
  search: string,
  replacement: string
): { text: string; matched: boolean } {
  const tokens = search.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return { text, matched: false };

  let start = text.indexOf(search);
  let length = search.length;
  if (start < 0) {
    const pattern = tokens.map((token) => token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+');
    const match = new RegExp(pattern, 'i').exec(text);
    if (!match) return { text, matched: false };
    start = match.index;
    length = match[0].length;
  }
  return { text: text.slice(0, start) + replacement + text.slice(start + length), matched: true };
}

/** Resolve comments with a missing/unknown draftId to the draft they most likely target. */
export function assignCommentsToDrafts(comments: ReviewComment[], drafts: DocumentDraft[]): ReviewComment[] {
  const knownIds = new Set(drafts.map((draft) => draft.id));
  return comments.map((comment) => {
    if (knownIds.has(comment.draftId) || drafts.length === 0) return comment;
    const original = comment.originalText;
    const target = (original && drafts.find((draft) => draft.content.includes(original))) || drafts[0];
    return { ...comment, draftId: target.id };
  });
}

/** Apply suggestions to `base`, longest source snippets first to limit partial overlaps. */
export function applySuggestions(
  base: string,
  comments: ReviewComment[]
): { content: string; appliedIds: string[]; failedIds: string[] } {
  let content = base;
  const appliedIds: string[] = [];
  const failedIds: string[] = [];
  const sorted = [...comments].sort((a, b) => (b.originalText?.length ?? 0) - (a.originalText?.length ?? 0));
  for (const comment of sorted) {
    const result = replaceFirst(content, comment.originalText ?? '', comment.suggestedText ?? '');
    content = result.text;
    (result.matched ? appliedIds : failedIds).push(comment.id);
  }
  return { content, appliedIds, failedIds };
}
