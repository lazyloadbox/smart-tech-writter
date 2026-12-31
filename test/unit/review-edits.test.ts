import { describe, expect, it } from 'vitest';
import {
  applySuggestions,
  assignCommentsToDrafts,
  replaceFirst,
} from '../../src/renderer/features/doc-generator/review-edits';
import { buildExportFileNames } from '../../src/main/modules/localization/export-names';
import type { DocumentDraft, ReviewComment } from '../../src/shared/types/document.types';

const draft = (id: string, content: string): DocumentDraft => ({
  id,
  title: id,
  content,
  createdAt: '',
  updatedAt: '',
});

const comment = (id: string, draftId: string, originalText?: string, suggestedText?: string): ReviewComment => ({
  id,
  draftId,
  type: 'suggestion',
  originalText,
  suggestedText,
  explanation: '',
  accepted: false,
});

describe('replaceFirst', () => {
  it('replaces only the first exact match and keeps `$` literal', () => {
    expect(replaceFirst('a b a', 'a', '$&')).toEqual({ text: '$& b a', matched: true });
  });

  it('tolerates whitespace and CRLF differences without eating adjacent tags', () => {
    expect(replaceFirst('<p>Hello\r\n  world</p>', 'hello world', 'Hi')).toEqual({
      text: '<p>Hi</p>',
      matched: true,
    });
  });

  it('reports a miss for absent or blank search text', () => {
    expect(replaceFirst('abc', 'x.z', 'y')).toEqual({ text: 'abc', matched: false });
    expect(replaceFirst('a b', ' ', 'y')).toEqual({ text: 'a b', matched: false });
  });
});

describe('assignCommentsToDrafts', () => {
  const drafts = [draft('a', 'alpha'), draft('b', 'beta')];

  it('keeps known ids and resolves unknown ids by content, then to the first draft', () => {
    const resolved = assignCommentsToDrafts(
      [comment('1', 'b', 'alpha'), comment('2', '?', 'beta'), comment('3', '', 'nowhere')],
      drafts
    );
    expect(resolved.map((c) => c.draftId)).toEqual(['b', 'b', 'a']);
  });
});

describe('applySuggestions', () => {
  it('reports applied and unmatched suggestions', () => {
    const result = applySuggestions('one two', [
      comment('1', 'a', 'one', '1'),
      comment('2', 'a', 'missing', 'x'),
      comment('3', 'a', undefined, 'x'),
    ]);
    expect(result.content).toBe('1 two');
    expect(result.appliedIds).toEqual(['1']);
    expect([...result.failedIds].sort()).toEqual(['2', '3']);
  });
});

describe('buildExportFileNames', () => {
  it('keeps names unique for same-named files, ignoring case', () => {
    expect(buildExportFileNames(['x/topic.dita', 'y/Topic.dita', 'z/other.dita'], 'zh-CN')).toEqual([
      'topic.zh-CN.dita',
      'Topic (2).zh-CN.dita',
      'other.zh-CN.dita',
    ]);
  });
});
