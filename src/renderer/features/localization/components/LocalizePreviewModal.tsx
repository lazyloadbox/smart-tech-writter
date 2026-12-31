import React, { useEffect, useState } from 'react';
import { XmlHighlight } from '../../doc-generator/components/xml/XmlHighlight';
import type { LocalizationFileResult } from '../../../../shared/types/localization.types';
import { en as ui, formatUi, languageLabel } from '../../../../shared/i18n';

interface LocalizePreviewModalProps {
  /** Files that can be previewed (must not be empty). */
  results: LocalizationFileResult[];
  initialIndex: number;
  onClose: () => void;
}

/**
 * Modal that previews a localized file's export name and final XML content.
 *
 * Shows:
 *  - the export file name (with its language suffix),
 *  - the source file name and target language,
 *  - the XML validation status (with remaining errors when not well-formed),
 *  - the final content, syntax-highlighted and read-only.
 */
export const LocalizePreviewModal: React.FC<LocalizePreviewModalProps> = ({ results, initialIndex, onClose }) => {
  const [index, setIndex] = useState(initialIndex);
  const result = results[index];
  // Esc to close
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const langLabel = languageLabel(result.targetLanguage);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4"
      onClick={onClose}
    >
      <div
        className="flex flex-col w-full max-w-4xl h-[85vh] bg-gray-900 rounded-lg border border-gray-700 shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="shrink-0 px-4 py-3 bg-gray-800 border-b border-gray-700 flex items-center gap-3">
          <h3 className="text-sm font-semibold text-gray-100 truncate">📄 {result.exportFileName}</h3>
          <span className="px-2 py-0.5 bg-blue-600/20 text-blue-300 text-[11px] rounded whitespace-nowrap">
            {langLabel}
          </span>
          <div className="flex-1" />
          {results.length > 1 && (
            <div className="flex items-center gap-1.5 min-w-0">
              <button
                onClick={() => setIndex((i) => i - 1)}
                disabled={index === 0}
                aria-label={ui.review.previousFile}
                title={ui.review.previousFile}
                className="px-2 py-1 bg-gray-700 hover:bg-gray-600 disabled:opacity-40 text-gray-200 text-xs rounded"
              >
                ◀
              </button>
              <select
                value={index}
                onChange={(e) => setIndex(Number(e.target.value))}
                aria-label={ui.review.selectFile}
                className="min-w-0 max-w-56 bg-gray-900 border border-gray-600 rounded px-2 py-1 text-xs text-gray-200"
              >
                {results.map((r, i) => (
                  <option key={r.sourcePath} value={i}>{`${i + 1}. ${r.exportFileName}`}</option>
                ))}
              </select>
              <span className="text-xs text-gray-400 whitespace-nowrap">
                {formatUi(ui.review.filePosition, { current: index + 1, total: results.length })}
              </span>
              <button
                onClick={() => setIndex((i) => i + 1)}
                disabled={index === results.length - 1}
                aria-label={ui.review.nextFile}
                title={ui.review.nextFile}
                className="px-2 py-1 bg-gray-700 hover:bg-gray-600 disabled:opacity-40 text-gray-200 text-xs rounded"
              >
                ▶
              </button>
            </div>
          )}
          <button
            onClick={onClose}
            className="px-2.5 py-1 bg-gray-700 hover:bg-gray-600 text-gray-300 text-xs rounded transition-colors"
          >
            ✕ {ui.common.close}
          </button>
        </div>

        {/* Meta info */}
        <div className="shrink-0 px-4 py-2 bg-gray-900 border-b border-gray-700/60 flex items-center gap-4 text-xs text-gray-400 flex-wrap">
          <span>
            {ui.localization.sourceFile} <span className="text-gray-300">{result.fileName}</span>
          </span>
          <span>
            {ui.localization.exportFilename} <span className="text-gray-300 font-mono">{result.exportFileName}</span>
          </span>
          {result.status === 'done' && (
            <span
              className={
                result.validated
                  ? result.repaired
                    ? 'text-amber-400'
                    : 'text-green-400'
                  : 'text-red-400'
              }
            >
              {result.validated
                ? result.repaired
                  ? `⚠️ ${ui.localization.xmlAutoRepaired}`
                  : `✅ ${ui.localization.xmlValid}`
                : `❌ ${ui.localization.xmlInvalid}`}
            </span>
          )}
        </div>

        {/* Remaining validation errors (if any) */}
        {!result.validated && result.validationErrors && result.validationErrors.length > 0 && (
          <div className="shrink-0 px-4 py-2 bg-red-900/20 border-b border-red-800/50">
            <p className="text-xs text-red-300 font-medium mb-1">{ui.localization.validationErrors}</p>
            <ul className="list-disc list-inside text-xs text-red-300/90 space-y-0.5">
              {result.validationErrors.map((e, i) => (
                <li key={i}>{e}</li>
              ))}
            </ul>
          </div>
        )}

        {/* Content */}
        <div key={result.sourcePath} className="flex-1 min-h-0 overflow-auto p-4 bg-gray-950/40">
          <XmlHighlight code={result.content} />
        </div>
      </div>
    </div>
  );
};
