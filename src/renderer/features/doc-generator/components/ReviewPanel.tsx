import React, { useState, useMemo } from 'react';
import type { DocumentDraft, ReviewComment } from '../../../../shared/types/document.types';
import { en as ui, formatUi } from '../../../../shared/i18n';
import { normalizeComments, typeIcon, typeLabel, typeColor } from './ReviewCommentsView';
import { HighlightedTextarea } from './xml/HighlightedTextarea';
import { XmlHighlight } from './xml/XmlHighlight';
import { MarkdownRenderer } from './MarkdownRenderer';
import { AiArtifactChat } from './AiArtifactChat';
import { applySuggestions, assignCommentsToDrafts, replaceFirst } from '../review-edits';

interface ReviewPanelProps {
  drafts: DocumentDraft[];
  comments: ReviewComment[];
  /** Called with every draft, including the edits made to drafts that are not on screen. */
  onSubmit: (editedDrafts: DocumentDraft[], acceptedIds: string[]) => void;
  title?: string;
  submitLabel?: string;
  /** Optional content rendered on the left side of the footer (e.g. language selector). */
  footerLeft?: React.ReactNode;
  /**
   * Editor flavor: `markdown` (default, plain textarea) or `xml` (textarea
   * with live XML syntax highlighting, used for DITA review).
   */
  editorMode?: 'markdown' | 'xml';
  /**
   * Left panel content:
   * - `comments` (default): AI review comments with accept/reject.
   * - `original`: the original source drafts (read-only), synced to the
   *   active doc tab — used for side-by-side review before AI comments exist.
   */
  leftPanel?: 'comments' | 'original';
  /** Original source drafts shown when `leftPanel === 'original'` (falls back to `drafts`). */
  originalDrafts?: DocumentDraft[];
  /** Show the active file's source beside the comments (`leftPanel === 'comments'`). */
  showOriginal?: boolean;
  /** Optional AI conversation for refining the active artifact before submit. */
  onAiEdit?: (currentContent: string, instruction: string) => Promise<string>;
  /** Label shown in the AI conversation header. */
  aiArtifactLabel?: string;
}

/**
 * ReviewPanel with smart accept/reject logic:
 * - Accepting a comment auto-applies suggestedText → originalText in the editor
 * - Rejecting a previously accepted comment reverts the change
 * - Manual inline editing is always supported
 *
 * Design notes:
 * - A draft's content is derived: base text (manual edit or original) plus the
 *   accepted suggestions that are not yet part of that base.
 * - A manual edit becomes the new base, so the suggestions it already contains
 *   are recorded in `baked` and never applied a second time.
 */
export const ReviewPanel: React.FC<ReviewPanelProps> = ({
  drafts, comments, onSubmit, title = ui.review.defaultTitle, submitLabel = ui.review.defaultSubmit, footerLeft, editorMode = 'markdown',
  leftPanel = 'comments', originalDrafts, showOriginal = false,
  onAiEdit, aiArtifactLabel,
}) => {
  // Reopened reviews carry suggestions that are already part of the content.
  const alreadyAccepted = () => new Set(comments.filter((c) => c.accepted).map((c) => c.id));
  const [accepted, setAccepted] = useState<Set<string>>(alreadyAccepted);
  const [baked, setBaked] = useState<Set<string>>(alreadyAccepted);
  const [ignored, setIgnored] = useState<Set<string>>(new Set());
  const [activeDoc, setActiveDoc] = useState(0);
  const [onlyGlossary, setOnlyGlossary] = useState(false);
  const [manualEdits, setManualEdits] = useState<Record<string, string>>({});

  const activeDraft = drafts[activeDoc];

  // Normalize comments: when the backend JSON.parse failed, it stores the
  // raw AI response (which contains a JSON array) as a single info comment.
  // Re-parse it here so we render structured cards + enable accept-to-edit.
  // This mirrors ReviewCommentsView's behavior and fixes Stage 7c showing
  // raw JSON text instead of visual review cards.
  const normalizedComments = useMemo(
    () => assignCommentsToDrafts(normalizeComments(comments), drafts),
    [comments, drafts]
  );
  const isGlossaryComment = (comment: ReviewComment) =>
    comment.origin === 'glossary' || comment.section === 'Glossary';
  const fileComments = normalizedComments.filter((c) => c.draftId === activeDraft?.id);
  const glossaryCommentCount = fileComments.filter(isGlossaryComment).length;
  const displayComments = onlyGlossary && glossaryCommentCount > 0
    ? fileComments.filter(isGlossaryComment)
    : fileComments;

  const docs = useMemo(
    () =>
      drafts.map((draft) =>
        applySuggestions(
          manualEdits[draft.id] ?? draft.content,
          normalizedComments.filter(
            (c) => c.draftId === draft.id && accepted.has(c.id) && !baked.has(c.id) && c.suggestedText
          )
        )
      ),
    [drafts, manualEdits, normalizedComments, accepted, baked]
  );
  const effectiveContent = docs[activeDoc]?.content ?? '';
  const failedAcceptIds = docs[activeDoc]?.failedIds ?? [];

  const countAccepted = (list: ReviewComment[]) => list.filter((c) => accepted.has(c.id)).length;
  const isActionable = (c: ReviewComment) => !!c.suggestedText && !ignored.has(c.id);
  const fileActionable = fileComments.filter(isActionable);
  const allActionable = normalizedComments.filter(isActionable);
  const fileAcceptedCount = countAccepted(fileComments);
  const fileAllAccepted = fileActionable.length > 0 && fileActionable.every((c) => accepted.has(c.id));
  const allAccepted = allActionable.length > 0 && allActionable.every((c) => accepted.has(c.id));

  const acceptComments = (list: ReviewComment[]) => {
    const ids = list.map((c) => c.id);
    setAccepted((prev) => new Set([...prev, ...ids]));
    setIgnored((prev) => new Set([...prev].filter((id) => !ids.includes(id))));
  };

  const undoComments = (list: ReviewComment[]) => {
    const ids = new Set(list.map((c) => c.id));
    const reverted = { ...manualEdits };
    for (const c of list) {
      if (!baked.has(c.id)) continue;
      const base = reverted[c.draftId] ?? drafts.find((d) => d.id === c.draftId)?.content ?? '';
      reverted[c.draftId] = replaceFirst(base, c.suggestedText ?? '', c.originalText ?? '').text;
    }
    setManualEdits(reverted);
    setBaked((prev) => new Set([...prev].filter((id) => !ids.has(id))));
    setAccepted((prev) => new Set([...prev].filter((id) => !ids.has(id))));
  };

  const toggleIgnore = (comment: ReviewComment) => {
    setIgnored((prev) => {
      const next = new Set(prev);
      if (!next.delete(comment.id)) next.add(comment.id);
      return next;
    });
  };

  const handleManualEdit = (index: number, value: string) => {
    const { appliedIds } = docs[index];
    setManualEdits((prev) => ({ ...prev, [drafts[index].id]: value }));
    if (appliedIds.length > 0) setBaked((prev) => new Set([...prev, ...appliedIds]));
  };

  const getCommentStatus = (comment: ReviewComment): 'accepted' | 'ignored' | 'pending' => {
    if (accepted.has(comment.id)) return 'accepted';
    return ignored.has(comment.id) ? 'ignored' : 'pending';
  };

  const sourceDrafts = originalDrafts ?? drafts;
  const activeSource = sourceDrafts.find((d) => d.id === activeDraft?.id);
  const sourceView = (
    <div key={activeDraft?.id} className="flex-1 min-h-0 overflow-y-auto p-3 space-y-3">
      {!activeSource ? (
        <p className="text-xs text-gray-500 p-4 text-center">{ui.review.noSource}</p>
      ) : (
        <>
          <h3 className="text-sm font-medium text-gray-200 mb-2 break-all">{activeSource.title}</h3>
          {editorMode === 'xml' ? (
            <XmlHighlight code={activeSource.content} />
          ) : (
            <MarkdownRenderer content={activeSource.content} />
          )}
        </>
      )}
    </div>
  );

  return (
    <div className="flex flex-col h-full">
      <div className="px-4 py-2 bg-gray-800 border-b border-gray-700 shrink-0">
        <h2 className="text-sm font-semibold text-gray-200">{title}</h2>
      </div>
      {drafts.length > 1 && (
        <div className="px-4 py-2 bg-gray-800 border-b border-gray-700 shrink-0 flex items-center gap-2">
          <button
            onClick={() => setActiveDoc((i) => i - 1)}
            disabled={activeDoc === 0}
            aria-label={ui.review.previousFile}
            title={ui.review.previousFile}
            className="px-2 py-1 bg-gray-700 hover:bg-gray-600 disabled:opacity-40 text-gray-200 text-xs rounded"
          >
            ◀
          </button>
          <select
            value={activeDoc}
            onChange={(e) => setActiveDoc(Number(e.target.value))}
            aria-label={ui.review.selectFile}
            className="flex-1 min-w-0 bg-gray-900 border border-gray-600 rounded px-2 py-1 text-xs text-gray-200"
          >
            {drafts.map((d, i) => {
              const list = normalizedComments.filter((c) => c.draftId === d.id && c.suggestedText);
              return (
                <option key={d.id} value={i}>
                  {list.length > 0
                    ? formatUi(ui.review.fileOption, { index: i + 1, name: d.title, accepted: countAccepted(list), total: list.length })
                    : `${i + 1}. ${d.title}`}
                </option>
              );
            })}
          </select>
          <span className="text-xs text-gray-400 whitespace-nowrap">
            {formatUi(ui.review.filePosition, { current: activeDoc + 1, total: drafts.length })}
          </span>
          <button
            onClick={() => setActiveDoc((i) => i + 1)}
            disabled={activeDoc >= drafts.length - 1}
            aria-label={ui.review.nextFile}
            title={ui.review.nextFile}
            className="px-2 py-1 bg-gray-700 hover:bg-gray-600 disabled:opacity-40 text-gray-200 text-xs rounded"
          >
            ▶
          </button>
          {allActionable.length > 0 && (
            <button
              onClick={() => (allAccepted ? undoComments(allActionable) : acceptComments(allActionable))}
              className="px-2 py-1 bg-gray-700 hover:bg-gray-600 text-blue-300 text-xs rounded whitespace-nowrap"
            >
              {allAccepted ? ui.review.undoAll : ui.review.acceptAllFiles}
            </button>
          )}
        </div>
      )}
      <div className="flex-1 min-h-0 flex overflow-hidden">
        {leftPanel === 'comments' && showOriginal && (
          <div className="flex-1 min-w-0 border-r border-gray-700 flex flex-col overflow-hidden">
            <div className="px-3 py-2 bg-gray-800 border-b border-gray-700 text-xs font-semibold text-gray-400">
              📄 {ui.review.sourceReadOnly}
            </div>
            {sourceView}
          </div>
        )}
        {/* Left: AI Comments (or Original source when leftPanel === 'original') */}
        <div className={`${leftPanel === 'original' ? 'flex-1 min-w-0' : 'w-80 shrink-0'} border-r border-gray-700 flex flex-col overflow-hidden`}>
          <div className="px-3 py-2 bg-gray-800 border-b border-gray-700 flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-gray-400">
              {leftPanel === 'original' ? `📄 ${ui.review.sourceReadOnly}` : formatUi(ui.review.aiSuggestions, { count: fileComments.length })}
              {leftPanel !== 'original' && fileAcceptedCount > 0 && (
                <span className="ml-1 text-green-400">{formatUi(ui.review.acceptedCount, { count: fileAcceptedCount })}</span>
              )}
            </span>
            {leftPanel !== 'original' && fileActionable.length > 0 && (
              <button
                onClick={() => (fileAllAccepted ? undoComments(fileActionable) : acceptComments(fileActionable))}
                className="text-xs text-blue-400 hover:text-blue-300 text-right"
              >
                {drafts.length > 1
                  ? fileAllAccepted ? ui.review.undoAllInFile : ui.review.acceptAllInFile
                  : fileAllAccepted ? ui.review.undoAll : ui.review.acceptAll}
              </button>
            )}
          </div>
          {leftPanel !== 'original' && glossaryCommentCount > 0 && (
            <div className="px-3 py-1.5 bg-gray-900/50 border-b border-gray-700">
              <button
                onClick={() => setOnlyGlossary((prev) => !prev)}
                className={`px-2 py-0.5 rounded-full text-[11px] border transition-colors ${
                  onlyGlossary
                    ? 'bg-green-900/60 text-green-300 border-green-700'
                    : 'bg-gray-800 text-gray-400 border-gray-600 hover:text-gray-200'
                }`}
              >
                📚 {formatUi(ui.review.onlyGlossaryCount, { count: glossaryCommentCount })}
              </button>
            </div>
          )}
          {leftPanel === 'original' ? (
            sourceView
          ) : (
            <div className="flex-1 overflow-y-auto p-2 space-y-2">
              {displayComments.length === 0 && (
                <p className="text-xs text-gray-500 p-4 text-center">{ui.review.noSuggestions}</p>
              )}
              {displayComments.map((c) => {
                const status = getCommentStatus(c);
                const matchFailed = status === 'accepted' && failedAcceptIds.includes(c.id);
                return (
                  <div key={c.id} className={`p-2.5 rounded border text-xs transition-colors ${
                    matchFailed
                      ? 'border-yellow-600 bg-yellow-900/20'
                      : status === 'accepted'
                        ? 'border-green-600 bg-green-900/20'
                        : status === 'ignored'
                          ? 'border-gray-700 bg-gray-800 opacity-50'
                          : 'border-gray-600 bg-gray-800 hover:border-gray-500'
                  }`}>
                    {/* Type badge + explanation */}
                    <div className="flex items-start gap-1.5 mb-1.5">
                      <span className={`shrink-0 text-xs mt-0.5 ${typeColor(c.type)}`}>{typeIcon(c.type)}</span>
                      <div className="flex-1 min-w-0">
                        <span className={`text-xs font-medium ${typeColor(c.type)}`}>
                          {typeLabel(c.type)}
                        </span>
                        {isGlossaryComment(c) && (
                          <span className="ml-1 px-1 py-0.5 rounded bg-green-900/50 text-green-300 border border-green-800/50 text-[9px]">
                            📚 {ui.review.glossaryBadge}
                          </span>
                        )}
                        {c.section && <span className="text-gray-500 ml-1">· {c.section}</span>}
                      </div>
                    </div>
                    <p className="text-gray-300 mb-1.5">{c.explanation}</p>
                    {matchFailed && (
                      <p className="text-[10px] text-yellow-400/90 mb-1.5 italic">
                        ⚠ {ui.review.replacementFailed}
                      </p>
                    )}

                    {/* Original → Suggested diff */}
                    {c.originalText && c.suggestedText && (
                      <div className="mb-1.5 space-y-0.5">
                        {c.originalText !== c.suggestedText && (
                          <div className="text-red-400/70 line-through text-[11px] bg-red-900/10 px-1.5 py-0.5 rounded">
                            {c.originalText.length > 120 ? c.originalText.slice(0, 120) + '…' : c.originalText}
                          </div>
                        )}
                        <div className="text-green-400/80 text-[11px] bg-green-900/10 px-1.5 py-0.5 rounded">
                          {c.suggestedText.length > 120 ? c.suggestedText.slice(0, 120) + '…' : c.suggestedText}
                        </div>
                      </div>
                    )}

                    {/* Action buttons */}
                    <div className="flex gap-2 mt-1.5">
                      {c.suggestedText ? (
                        <>
                          <button onClick={() => (status === 'accepted' ? undoComments([c]) : acceptComments([c]))}
                            className={`px-2.5 py-1 rounded text-xs font-medium transition-colors ${
                              status === 'accepted'
                                ? 'bg-green-700 text-white hover:bg-green-800'
                                : 'bg-green-700/50 text-green-300 hover:bg-green-700'
                            }`}>
                            {status === 'accepted' ? `✓ ${ui.common.accepted}` : ui.review.accept}
                          </button>
                          <button onClick={() => (status === 'accepted' ? undoComments([c]) : toggleIgnore(c))}
                            className={`px-2.5 py-1 rounded text-xs transition-colors ${
                              status === 'accepted'
                                ? 'bg-red-700/50 text-red-300 hover:bg-red-700'
                                : 'bg-gray-700 text-gray-400 hover:bg-red-900/50'
                            }`}>
                            {status === 'accepted' ? `✗ ${ui.review.undo}` : status === 'ignored' ? ui.review.restore : ui.review.ignore}
                          </button>
                        </>
                      ) : (
                        <span className="text-xs text-gray-500 italic">{ui.review.viewOnly}</span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Right: Editor */}
        <div className="flex-1 min-w-0 flex flex-col overflow-hidden">
          <div className="px-3 py-2 bg-gray-800 border-b border-gray-700 flex items-center justify-between">
            <span className="text-xs text-gray-400">
              {ui.review.draftEditable}
            </span>
            <span className="text-xs text-gray-500">
              {fileAcceptedCount > 0 && (
                <>
                  <span className="text-green-400">{formatUi(ui.review.appliedCount, { count: fileAcceptedCount - failedAcceptIds.length })}</span>
                  {failedAcceptIds.length > 0 && (
                    <span className="text-yellow-400 ml-2">{formatUi(ui.review.unmatchedCount, { count: failedAcceptIds.length })}</span>
                  )}
                </>
              )}
            </span>
          </div>
          {editorMode === 'xml' ? (
            <HighlightedTextarea
              key={activeDraft?.id}
              value={effectiveContent}
              onChange={(value) => handleManualEdit(activeDoc, value)}
              className="bg-gray-900"
              placeholder={ui.review.ditaPlaceholder}
            />
          ) : (
            <textarea
              key={activeDraft?.id}
              className="flex-1 bg-gray-900 text-gray-300 text-sm p-4 resize-none outline-none font-mono"
              value={effectiveContent}
              onChange={(e) => handleManualEdit(activeDoc, e.target.value)}
            />
          )}
          {/* One chat per file, so a pending AI edit lands in the file it was requested for. */}
          {onAiEdit && drafts.map((draft, i) => (
            <div key={draft.id} className={i === activeDoc ? 'shrink-0' : 'hidden'}>
              <AiArtifactChat
                currentContent={docs[i].content}
                onAiEdit={onAiEdit}
                onApply={(value) => handleManualEdit(i, value)}
                artifactLabel={aiArtifactLabel}
              />
            </div>
          ))}
          <div className="px-4 py-3 border-t border-gray-700 bg-gray-800 flex items-center gap-2">
            {footerLeft ? (
              <div className="mr-auto flex items-center gap-2">{footerLeft}</div>
            ) : (
              <span className="text-xs text-gray-500 mr-auto">
                {leftPanel === 'original'
                  ? ui.review.localizedEditHint
                  : ui.review.applySuggestionHint}
              </span>
            )}
            <button
              onClick={() => {
                const now = new Date().toISOString();
                const editedDrafts = drafts.map((d, i) =>
                  docs[i].content === d.content ? d : { ...d, content: docs[i].content, updatedAt: now }
                );
                const unmatched = new Set(docs.flatMap((doc) => doc.failedIds));
                onSubmit(editedDrafts, [...accepted].filter((id) => !unmatched.has(id)));
              }}
              className="px-5 py-2 bg-blue-600 hover:bg-blue-700 text-white text-sm rounded font-medium transition-colors"
            >
              {submitLabel}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
