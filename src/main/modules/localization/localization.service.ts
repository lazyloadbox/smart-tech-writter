import fs from 'node:fs';
import path from 'node:path';
import log from 'electron-log';
import type { AIProvider, AIStreamChunk } from '../ai-providers/base.provider';
import { DitaLocalizerAgent } from '../agents/dita-localizer.agent';
import { DitaReviewerAgent } from '../agents/dita-reviewer.agent';
import { mergeRuleComments } from '../agents/reviewer.agent';
import {
  loadPromptOverrides,
  buildAiEditArtifactSystemPrompt,
  buildAiEditArtifactUserPrompt,
  stripAiArtifactEnvelope,
} from '../prompts';
import type { AiArtifactFormat, LocalizeExportResult } from '../../../shared/types/ipc.types';
import { validateAndRepairDitaXml } from '../document-builder/dita.builder';
import { buildExportFileNames } from './export-names';
import { assembleDocumentChunks, planDocumentChunks } from './chunked-translation';
import type { GlossaryService } from '../glossary/glossary.service';
import type { GlossaryHit } from '../../../shared/types/glossary.types';
import type { LocalizeLanguage, DocumentDraft } from '../../../shared/types/document.types';
import type {
  LocalizationFileResult,
  LocalizationStage,
  LocalizationStatus,
  LocalizeRun,
  LocalizeRunState,
} from '../../../shared/types/localization.types';
import { getDatabase } from '../storage/database';
import { v4 as uuidv4 } from 'uuid';
import { MappingService } from './mapping.service';

export interface LocalizationEmitter {
  onProgress: (event: {
    stage: LocalizationStage;
    fileName: string;
    index: number;
    total: number;
    status: 'started' | 'done' | 'failed';
    message?: string;
  }) => void;
  onStream: (event: { fileName: string; chunk: AIStreamChunk }) => void;
}

/**
 * Standalone DITA localization service.
 *
 * Replicates the localization portion of the document-generation workflow:
 *
 *   localize (AI 翻译) → review_localize (人工审阅) → localize_ai_review (AI 评审)
 *   → human_localize_review (人工接受/拒绝建议 + 编辑) → post_edit_review (AI 修改建议)
 *   → human_confirm (人工最终确认) → export (导出)
 *
 * Each run is persisted to the `localization_runs` table (full results + stage +
 * status) so runs survive restarts and can be reopened/continued from the
 * overview. Results are written to disk on demand via exportTo().
 */
export class LocalizationService {
  private provider: AIProvider;
  private mappingService: MappingService;
  /** Matching engine (P2a). When absent the legacy 500-row prompt block is used. */
  private glossary: GlossaryService | null = null;
  private results: LocalizationFileResult[] = [];
  private stage: LocalizationStage = 'localize';
  private status: LocalizationStatus = 'idle';
  private targetLanguage: LocalizeLanguage = 'zh-CN';
  private running = false;
  /** Current run id (persisted to the localization_runs table). */
  private runId: string | null = null;

  constructor(provider: AIProvider, mappingService?: MappingService) {
    this.provider = provider;
    this.mappingService = mappingService ?? new MappingService();
  }

  /** Hot-swap the AI provider (settings reload). */
  updateProvider(provider: AIProvider): void {
    this.provider = provider;
  }

  /** Hot-swap the mapping service (used by tests / future wiring). */
  updateMappingService(mappingService: MappingService): void {
    this.mappingService = mappingService;
  }

  /** Attach the glossary matching engine (called from `main/index.ts`). */
  setGlossaryService(glossary: GlossaryService): void {
    this.glossary = glossary;
  }

  getStatus(): LocalizationStatus {
    return this.status;
  }

  getStage(): LocalizationStage {
    return this.stage;
  }

  getResults(): LocalizationFileResult[] {
    return this.results;
  }

  getRunId(): string | null {
    return this.runId;
  }

  // ─── Persistence (localization_runs table) ───

  /** Write the current run state to the localization_runs table. */
  private persist(): void {
    if (!this.runId) return;
    try {
      const db = getDatabase();
      const now = new Date().toISOString();
      const state = {
        status: this.status,
        stage: this.stage,
        targetLanguage: this.targetLanguage,
        results: this.results,
      };
      db.prepare(`
        INSERT OR REPLACE INTO localization_runs (id, status, stage, target_language, state_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, COALESCE((SELECT created_at FROM localization_runs WHERE id = ?), ?), ?)
      `).run(
        this.runId,
        this.status,
        this.stage,
        this.targetLanguage,
        JSON.stringify(state),
        this.runId,
        now,
        now
      );
    } catch (err) {
      log.error('[Localize] persist failed:', err);
    }
  }

  /** List persisted runs (newest first) — summaries only, no full results. */
  listRuns(): LocalizeRun[] {
    try {
      const db = getDatabase();
      const rows = db
        .prepare('SELECT id, status, stage, target_language, state_json, created_at, updated_at FROM localization_runs ORDER BY updated_at DESC')
        .all() as {
        id: string; status: string; stage: string; target_language: string;
        state_json: string | null; created_at: string; updated_at: string;
      }[];
      return rows.map((r) => {
        let fileCount = 0;
        try {
          const state = JSON.parse(r.state_json ?? '{}') as { results?: unknown[] };
          fileCount = Array.isArray(state.results) ? state.results.length : 0;
        } catch { /* ignore malformed state */ }
        return {
          id: r.id,
          status: r.status as LocalizationStatus,
          stage: r.stage as LocalizationStage,
          targetLanguage: r.target_language as LocalizeLanguage,
          createdAt: r.created_at,
          updatedAt: r.updated_at,
          fileCount,
        };
      });
    } catch (err) {
      log.error('[Localize] listRuns failed:', err);
      return [];
    }
  }

  /** Fetch a full persisted run state (results included). */
  getRun(runId: string): LocalizeRunState | null {
    try {
      const db = getDatabase();
      const row = db
        .prepare('SELECT id, status, stage, target_language, state_json, created_at, updated_at FROM localization_runs WHERE id = ?')
        .get(runId) as
        | { id: string; status: string; stage: string; target_language: string; state_json: string | null; created_at: string; updated_at: string }
        | undefined;
      if (!row) return null;
      const state = JSON.parse(row.state_json ?? '{}') as {
        status?: LocalizationStatus;
        stage?: LocalizationStage;
        targetLanguage?: LocalizeLanguage;
        results?: LocalizationFileResult[];
      };
      const results = Array.isArray(state.results) ? state.results : [];
      return {
        id: row.id,
        status: state.status ?? (row.status as LocalizationStatus),
        stage: state.stage ?? (row.stage as LocalizationStage),
        targetLanguage: state.targetLanguage ?? (row.target_language as LocalizeLanguage),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        fileCount: results.length,
        results,
      };
    } catch (err) {
      log.error('[Localize] getRun failed:', err);
      return null;
    }
  }

  /** Restore a persisted run into the service (replaces current in-memory state). */
  loadRun(runId: string): LocalizeRunState | null {
    const run = this.getRun(runId);
    if (!run) {
      log.warn('[Localize] loadRun: run not found', { runId });
      return null;
    }
    if (this.running) {
      if (this.runId !== runId) {
        throw new Error('Another localization run is still in progress. Wait for it to finish first.');
      }
      // The persisted copy lags behind the live run, so return the live state.
      return { ...run, status: this.status, stage: this.stage, results: this.results };
    }
    const exportNames = buildExportFileNames(run.results.map((r) => r.sourcePath), run.targetLanguage);
    run.results.forEach((r, i) => {
      r.exportFileName = exportNames[i];
    });
    this.runId = runId;
    this.status = run.status;
    this.stage = run.stage;
    this.targetLanguage = run.targetLanguage;
    this.results = run.results;
    this.running = false;
    log.info('[Localize] loadRun applied', { runId, stage: run.stage, status: run.status, fileCount: run.fileCount });
    return run;
  }

  /** Delete a persisted run (and detach it if it is the active run). */
  deleteRun(runId: string): void {
    try {
      const db = getDatabase();
      db.prepare('DELETE FROM localization_runs WHERE id = ?').run(runId);
      if (this.runId === runId) this.runId = null;
      log.info('[Localize] deleteRun', { runId });
    } catch (err) {
      log.error('[Localize] deleteRun failed:', err);
    }
  }

  /**
   * Stage 1 — AI 生成：translate a batch of .dita files into the target language.
   * Fire-and-forget from the IPC layer; progress/stream events are emitted
   * through the provided emitter. On success moves to `review_localize`.
   */
  async startTranslation(
    filePaths: string[],
    targetLanguage: LocalizeLanguage,
    emitter: LocalizationEmitter
  ): Promise<void> {
    if (this.running) {
      log.warn('[Localize] startTranslation ignored — already running');
      return;
    }
    this.running = true;
    this.status = 'running';
    this.stage = 'localize';
    this.targetLanguage = targetLanguage;
    this.runId = uuidv4();
    this.results = [];
    const total = filePaths.length;
    const exportNames = buildExportFileNames(filePaths, targetLanguage);
    const promptOverrides = loadPromptOverrides();

    try {
      for (let i = 0; i < filePaths.length; i++) {
        const filePath = filePaths[i];
        const fileName = path.basename(filePath);
        emitter.onProgress({ stage: 'localize', fileName, index: i, total, status: 'started' });

        try {
          const originalContent = fs.readFileSync(filePath, 'utf-8');
          // P2a: relevance-filtered glossary for THIS file (design §2.7.3).
          const glossary = await this.resolveGlossaryContext(targetLanguage, originalContent);
          const agent = new DitaLocalizerAgent(this.provider, {
            promptOverride: promptOverrides.ditaLocalizer,
            maxTokens: 128000,
          });
          agent.setStreamCallback((chunk) => {
            emitter.onStream({ fileName, chunk });
          });

          const translated = await this.translateDocument(
            agent,
            originalContent,
            targetLanguage,
            glossary.text,
            fileName
          );
          // Validate the translation and auto-repair common XML issues
          // (unescaped `&`/`<`, unclosed tags) so the result is well-formed.
          const v = validateAndRepairDitaXml(translated);
          if (!v.valid) {
            log.warn('[Localize] translated DITA failed validation', {
              fileName,
              errors: v.errors.slice(0, 5),
            });
          } else if (v.repaired) {
            log.warn('[Localize] translated DITA auto-repaired', { fileName });
          }
          this.runTerminologySelfCheck(originalContent, v.content, glossary.hits, targetLanguage, fileName);

          this.results.push({
            sourcePath: filePath,
            fileName,
            exportFileName: exportNames[i],
            targetLanguage,
            originalContent,
            aiContent: v.content,
            content: v.content,
            status: 'done',
            validated: v.valid,
            repaired: v.repaired,
            validationErrors: v.errors,
            reviewComments: [],
            postEditComments: [],
          });
          emitter.onProgress({ stage: 'localize', fileName, index: i, total, status: 'done' });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          log.error('[Localize] translation failed', { fileName, error: message });
          this.results.push({
            sourcePath: filePath,
            fileName,
            exportFileName: exportNames[i],
            targetLanguage,
            originalContent: '',
            aiContent: '',
            content: '',
            status: 'failed',
            error: message,
            validated: false,
            reviewComments: [],
            postEditComments: [],
          });
          emitter.onProgress({ stage: 'localize', fileName, index: i, total, status: 'failed', message });
        }
      }

      // One bad file must not block the rest of the batch.
      if (this.results.every((r) => r.status === 'failed')) {
        this.status = 'failed';
      } else {
        this.stage = 'review_localize';
        this.status = 'paused:review_localize';
      }
      this.persist();
    } finally {
      this.running = false;
    }
  }

  /**
   * Stage 3 — AI review：apply any manual edits made during `review_localize`,
   * then review the translation quality of every localized file against its
   * original, producing per-file ReviewComment[].
   * On success moves to `human_localize_review`.
   */
  async continueFromReviewLocalize(editedDrafts: DocumentDraft[], emitter: LocalizationEmitter): Promise<void> {
    if (this.running) {
      log.warn('[Localize] continueFromReviewLocalize ignored — already running');
      return;
    }
    this.applyEdits(editedDrafts);
    this.running = true;
    this.status = 'running';
    this.stage = 'localize_ai_review';
    const promptOverrides = loadPromptOverrides();
    const done = this.results.filter((r) => r.status === 'done');
    const total = done.length;

    try {
      for (let i = 0; i < done.length; i++) {
        const r = done[i];
        emitter.onProgress({ stage: 'localize_ai_review', fileName: r.fileName, index: i, total, status: 'started' });
        try {
          const glossary = await this.resolveGlossaryContext(this.targetLanguage, r.originalContent);
          const agent = new DitaReviewerAgent(this.provider, {
            mode: 'localize_ai_review',
            promptOverride: promptOverrides?.['reviewer.localizeAiReview'],
            maxTokens: 128000,
          });
          agent.setStreamCallback((chunk) => {
            emitter.onStream({ fileName: r.fileName, chunk });
          });
          const aiComments = await agent.review(r.content, r.originalContent, r.targetLanguage, r.sourcePath, glossary.text);
          // P3: append deterministic R3/R4 findings from the glossary rule layer.
          const ruleComments = this.glossary?.checkLocalized(
            r.originalContent,
            r.content,
            glossary.hits,
            r.targetLanguage,
            r.sourcePath
          ) ?? [];
          r.reviewComments = mergeRuleComments(aiComments, ruleComments);
          emitter.onProgress({ stage: 'localize_ai_review', fileName: r.fileName, index: i, total, status: 'done' });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          log.error('[Localize] localize_ai_review failed', { fileName: r.fileName, error: message });
          r.reviewComments = [{ id: uuidv4(), draftId: r.sourcePath, type: 'info', explanation: message, accepted: false }];
          emitter.onProgress({ stage: 'localize_ai_review', fileName: r.fileName, index: i, total, status: 'failed', message });
        }
      }
      this.stage = 'human_localize_review';
      this.status = 'paused:human_localize_review';
      this.persist();
    } finally {
      this.running = false;
    }
  }

  /**
   * Stage 5 — AI 修改建议：apply the human edits from `human_localize_review`,
   * then run a post-edit AI review producing per-file postEditComments.
   * On success moves to `human_confirm`.
   */
  async submitHumanLocalizeReview(
    editedDrafts: DocumentDraft[],
    acceptedCommentIds: string[],
    emitter: LocalizationEmitter
  ): Promise<void> {
    if (this.running) {
      log.warn('[Localize] submitHumanLocalizeReview ignored — already running');
      return;
    }
    this.applyEdits(editedDrafts);
    this.markAcceptedComments(acceptedCommentIds, 'reviewComments');
    // Remember the post-human-review content so a later go-back to
    // post_edit_review can restore it (instead of losing the edits).
    for (const r of this.results) {
      if (r.status === 'done') r.humanLocalizeContent = r.content;
    }
    this.running = true;
    this.status = 'running';
    this.stage = 'post_edit_review';
    const promptOverrides = loadPromptOverrides();
    const done = this.results.filter((r) => r.status === 'done');
    const total = done.length;

    try {
      for (let i = 0; i < done.length; i++) {
        const r = done[i];
        emitter.onProgress({ stage: 'post_edit_review', fileName: r.fileName, index: i, total, status: 'started' });
        try {
          const glossary = await this.resolveGlossaryContext(this.targetLanguage, r.originalContent);
          const agent = new DitaReviewerAgent(this.provider, {
            mode: 'post_edit_review',
            promptOverride: promptOverrides?.['reviewer.postEditReview'],
            maxTokens: 128000,
          });
          agent.setStreamCallback((chunk) => {
            emitter.onStream({ fileName: r.fileName, chunk });
          });
          const aiComments = await agent.review(r.content, r.originalContent, r.targetLanguage, r.sourcePath, glossary.text);
          const ruleComments = this.glossary?.checkLocalized(
            r.originalContent,
            r.content,
            glossary.hits,
            r.targetLanguage,
            r.sourcePath
          ) ?? [];
          r.postEditComments = mergeRuleComments(aiComments, ruleComments);
          emitter.onProgress({ stage: 'post_edit_review', fileName: r.fileName, index: i, total, status: 'done' });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          log.error('[Localize] post_edit_review failed', { fileName: r.fileName, error: message });
          r.postEditComments = [{ id: uuidv4(), draftId: r.sourcePath, type: 'info', explanation: message, accepted: false }];
          emitter.onProgress({ stage: 'post_edit_review', fileName: r.fileName, index: i, total, status: 'failed', message });
        }
      }
      this.stage = 'human_confirm';
      this.status = 'paused:human_confirm';
      this.persist();
    } finally {
      this.running = false;
    }
  }

  /**
   * Stage 7 — export：apply the final human edits from `human_confirm` and mark
   * the run as done (files are written on demand via exportTo).
   */
  async submitHumanConfirm(editedDrafts: DocumentDraft[], acceptedCommentIds: string[]): Promise<void> {
    if (this.running) {
      log.warn('[Localize] submitHumanConfirm ignored — already running');
      return;
    }
    this.applyEdits(editedDrafts);
    this.markAcceptedComments(acceptedCommentIds, 'postEditComments');
    for (const r of this.results) {
      if (r.status === 'done') this.revalidate(r);
    }
    this.stage = 'export';
    this.status = 'done';
    this.persist();
  }

  /**
   * Revise a localized artifact from a human confirmation step. This is kept
   * on the localization service because standalone localization runs do not
   * have a WorkflowEngine/project thread, but use the same provider and the
   * same format-safe editing contract.
   */
  async aiEditArtifact(
    currentContent: string,
    instruction: string,
    format: AiArtifactFormat,
  ): Promise<string> {
    if (!currentContent.trim()) throw new Error('The current artifact is empty.');
    if (!instruction.trim()) throw new Error('An editing instruction is required.');
    const messages = [
      { role: 'system' as const, content: buildAiEditArtifactSystemPrompt(format) },
      { role: 'user' as const, content: buildAiEditArtifactUserPrompt(instruction, currentContent, format) },
    ];
    const result = await this.provider.complete(messages, { maxTokens: 128000 });
    const cleaned = stripAiArtifactEnvelope(result, format);
    if (!cleaned) throw new Error('The AI returned no content.');
    log.info('[Localize] aiEditArtifact completed', { format, resultLen: cleaned.length });
    return cleaned;
  }

  /**
   * Go back to an earlier stage and reset the state that comes after it.
   * An AI step and the human pause that feeds it are the same target: going back
   * to `localize_ai_review` reopens `review_localize`, and `post_edit_review`
   * reopens `human_localize_review`.
   */
  async goBackToStage(stage: LocalizationStage): Promise<void> {
    if (this.running) {
      log.warn('[Localize] goBackToStage ignored — already running');
      return;
    }
    if (stage === 'export') {
      log.warn('[Localize] goBackToStage ignored — invalid target', { stage });
      return;
    }
    if (stage === 'localize_ai_review') stage = 'review_localize';
    if (stage === 'post_edit_review') stage = 'human_localize_review';
    for (const r of this.results) {
      if (r.status !== 'done' || stage === 'human_confirm') continue;
      if (stage === 'human_localize_review') {
        // Restore the content as it was after human_localize_review edits.
        r.content = r.humanLocalizeContent ?? r.aiContent;
        r.postEditComments = [];
      } else {
        // Undo all human edits: restore the AI translation and clear review data.
        r.content = r.aiContent;
        r.reviewComments = [];
        r.postEditComments = [];
      }
    }
    this.stage = stage;
    this.status = stage === 'localize' ? 'idle' : `paused:${stage}`;
    this.persist();
    log.info('[Localize] goBackToStage', { stage, status: this.status });
  }

  /**
   * Write all successful translation results to the given directory.
   * Output file name: `<basename>.<lang>.dita` (avoids overwriting the source).
   * Each file is re-validated and auto-repaired right before writing, so the
   * exported XML is always as well-formed as possible (human edits during the
   * review stages may have broken the XML).
   * A file that cannot be written is reported and does not stop the others.
   */
  async exportTo(dir: string): Promise<LocalizeExportResult> {
    const files: string[] = [];
    const failed: LocalizeExportResult['failed'] = [];
    const sources = new Set(this.results.map((r) => path.resolve(r.sourcePath).toLowerCase()));
    for (const result of this.results) {
      if (result.status !== 'done') continue;
      try {
        if (!result.content.trim()) throw new Error('The localized content is empty.');
        this.revalidate(result);
        const destPath = path.join(dir, result.exportFileName);
        if (sources.has(path.resolve(destPath).toLowerCase())) {
          throw new Error('This would overwrite a source file. Choose another folder.');
        }
        fs.writeFileSync(destPath, result.content, 'utf-8');
        files.push(result.exportFileName);
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        log.error('[Localize] export failed', { fileName: result.exportFileName, error });
        failed.push({ fileName: result.exportFileName, error });
      }
    }
    this.persist();
    log.info('[Localize] exportTo done', { dir, count: files.length, failed: failed.length });
    return { destDir: dir, count: files.length, files, failed };
  }

  /** Re-validate (and auto-repair) a result whose content may have been edited. */
  private revalidate(result: LocalizationFileResult): void {
    const v = validateAndRepairDitaXml(result.content);
    result.content = v.content;
    result.validated = v.valid;
    result.repaired = v.repaired;
    result.validationErrors = v.errors;
  }

  // ── P2a: glossary-aware, chunked translation ──────────────────────────────

  /**
   * Build the glossary block for one source file.
   * Uses the matching engine when available (relevance-filtered), otherwise
   * falls back to the legacy full-table prompt block.
   */
  private async resolveGlossaryContext(
    targetLanguage: LocalizeLanguage,
    sourceText: string
  ): Promise<{ text: string; count: number; hits: GlossaryHit[] }> {
    if (this.glossary) {
      const context = await this.glossary.buildTranslationContext(targetLanguage, sourceText);
      if (context.count > 0) {
        log.info('[Localize] glossary matched for file', {
          targetLanguage,
          entries: context.count,
          tokens: context.tokens,
          truncated: context.truncated,
        });
      }
      return { text: context.text, count: context.count, hits: context.hits };
    }
    const legacy = this.mappingService.getMappingContext(targetLanguage, sourceText);
    return { text: legacy.text, count: legacy.count, hits: [] };
  }

  /**
   * Translate one DITA document.
   *
   * Documents larger than `chunkThresholdChars.translate` are split by
   * top-level `<section>` (design §2.7.4): the intro and every section are
   * translated as complete, well-formed DITA files and reassembled afterwards.
   * This avoids truncated output and keeps each prompt small.
   */
  private async translateDocument(
    agent: DitaLocalizerAgent,
    xml: string,
    targetLanguage: LocalizeLanguage,
    glossaryBlock: string,
    fileName: string
  ): Promise<string> {
    const threshold = this.glossary?.getSettings().chunkThresholdChars.translate ?? 30000;
    const chunks = planDocumentChunks(xml, threshold);
    if (!chunks || chunks.length <= 1) {
      if (!chunks && xml.length > threshold) {
        log.info('[Localize] document is large but has no splittable sections', {
          fileName,
          chars: xml.length,
        });
      }
      return agent.translateDita(xml, targetLanguage, glossaryBlock);
    }

    log.info('[Localize] translating document in chunks', {
      fileName,
      chars: xml.length,
      chunks: chunks.length,
    });

    const translated: string[] = [];
    for (const chunk of chunks) {
      translated.push(
        await this.translateChunk(
          agent,
          chunk.xml,
          targetLanguage,
          glossaryBlock,
          fileName,
          chunk.index,
          chunks.length
        )
      );
    }

    return assembleDocumentChunks(xml, translated);
  }

  /** Translate one chunk and log its position (design §2.7.4 progress). */
  private async translateChunk(
    agent: DitaLocalizerAgent,
    xml: string,
    targetLanguage: LocalizeLanguage,
    glossaryBlock: string,
    fileName: string,
    index: number,
    total: number
  ): Promise<string> {
    log.info('[Localize] translating chunk', {
      fileName,
      chunk: `${index}/${total}`,
      chars: xml.length,
      glossaryEntries: glossaryBlock
        ? glossaryBlock.split('\n').filter((line) => line.includes('\t') && !line.startsWith('#')).length
        : 0,
    });
    return agent.translateDita(xml, targetLanguage, glossaryBlock);
  }

  /** Deterministic R3 self-check (design §2.7.4 "译后自检"). */
  private runTerminologySelfCheck(
    sourceText: string,
    translatedText: string,
    hits: GlossaryHit[],
    targetLanguage: LocalizeLanguage,
    fileName: string
  ): void {
    if (!this.glossary || hits.length === 0) return;
    try {
      const issues = this.glossary.checkTranslation(sourceText, translatedText, hits, targetLanguage);
      if (issues.length > 0) {
        log.warn('[Localize] terminology self-check found deviations', {
          fileName,
          count: issues.length,
          sample: issues.slice(0, 3).map((i) => `${i.sourceTerm} → ${i.expected}`),
        });
      }
    } catch (err) {
      log.warn('[Localize] terminology self-check failed:', err);
    }
  }

  /** Apply human-edited drafts (id = sourcePath) back onto the results. */
  private applyEdits(editedDrafts: DocumentDraft[]): void {
    for (const draft of editedDrafts) {
      const result = this.results.find((r) => r.sourcePath === draft.id);
      if (result && result.status === 'done') {
        result.content = draft.content;
      }
    }
  }

  /** Mark the accepted review comments so the UI can show which were applied. */
  private markAcceptedComments(acceptedIds: string[], key: 'reviewComments' | 'postEditComments'): void {
    const accepted = new Set(acceptedIds ?? []);
    for (const r of this.results) {
      for (const c of r[key]) {
        c.accepted = accepted.has(c.id);
      }
    }
  }
}
