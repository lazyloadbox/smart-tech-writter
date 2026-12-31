import path from 'node:path';
import type { LocalizeLanguage } from '../../../shared/types/document.types';

/**
 * Export names (`<basename>.<lang>.dita`) for a batch, in input order.
 * Same-named files from different folders get a ` (2)` suffix; the comparison
 * is case-insensitive because Windows file names are.
 */
export function buildExportFileNames(filePaths: string[], lang: LocalizeLanguage): string[] {
  const used = new Set<string>();
  return filePaths.map((filePath) => {
    const ext = path.extname(filePath);
    const base = path.basename(filePath, ext);
    let candidate = `${base}.${lang}${ext}`;
    for (let n = 2; used.has(candidate.toLowerCase()); n++) {
      candidate = `${base} (${n}).${lang}${ext}`;
    }
    used.add(candidate.toLowerCase());
    return candidate;
  });
}
