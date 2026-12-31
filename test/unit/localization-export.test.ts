import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AIProvider } from '../../src/main/modules/ai-providers/base.provider';
import type { MappingService } from '../../src/main/modules/localization/mapping.service';
import type { LocalizationFileResult } from '../../src/shared/types/localization.types';

const db = vi.hoisted(() => ({ row: undefined as unknown }));

vi.mock('electron', () => ({ app: { getPath: () => '' }, BrowserWindow: { getAllWindows: (): unknown[] => [] } }));
vi.mock('electron-log', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/main/modules/storage/database', () => ({
  getDatabase: () => ({ prepare: () => ({ get: () => db.row, run: vi.fn(), all: (): unknown[] => [] }) }),
}));

import { LocalizationService } from '../../src/main/modules/localization/localization.service';

const XML = '<?xml version="1.0"?><concept id="a"><title>T</title><conbody><p>x</p></conbody></concept>';

const result = (sourcePath: string, overrides: Partial<LocalizationFileResult> = {}): LocalizationFileResult => ({
  sourcePath,
  fileName: path.basename(sourcePath),
  exportFileName: 'topic.zh-CN.dita',
  targetLanguage: 'zh-CN',
  originalContent: XML,
  aiContent: XML,
  content: XML,
  status: 'done',
  validated: true,
  reviewComments: [],
  postEditComments: [],
  ...overrides,
});

function loadService(results: LocalizationFileResult[]): LocalizationService {
  db.row = {
    id: 'r1',
    status: 'done',
    stage: 'export',
    target_language: 'zh-CN',
    state_json: JSON.stringify({ status: 'done', stage: 'export', targetLanguage: 'zh-CN', results }),
    created_at: '',
    updated_at: '',
  };
  const service = new LocalizationService({} as AIProvider, {} as MappingService);
  service.loadRun('r1');
  return service;
}

describe('LocalizationService export', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stw-export-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('writes same-named files separately and reports files that could not be exported', async () => {
    const service = loadService([
      result('/a/topic.dita'),
      result('/b/topic.dita'),
      result('/c/empty.dita', { content: ' ' }),
      result('/d/bad.dita', { status: 'failed' }),
    ]);
    const exported = await service.exportTo(dir);
    expect(fs.readdirSync(dir).sort()).toEqual(['topic (2).zh-CN.dita', 'topic.zh-CN.dita']);
    expect(exported.count).toBe(2);
    expect(exported.failed.map((f) => f.fileName)).toEqual(['empty.zh-CN.dita']);
  });

  it('never overwrites a source file', async () => {
    const source = path.join(dir, 'topic.zh-CN.dita');
    fs.writeFileSync(source, 'source');
    const exported = await loadService([result('/a/topic.dita'), result(source)]).exportTo(dir);
    expect(fs.readFileSync(source, 'utf-8')).toBe('source');
    expect(exported.failed).toHaveLength(1);
    expect(exported.count).toBe(1);
  });

  it('reopens the human pause when going back to the AI step it feeds', async () => {
    const service = loadService([result('/a/topic.dita', { humanLocalizeContent: '<p>human</p>' })]);
    await service.goBackToStage('post_edit_review');
    expect(service.getStage()).toBe('human_localize_review');
    expect(service.getStatus()).toBe('paused:human_localize_review');
    expect(service.getResults()[0].content).toBe('<p>human</p>');
  });
});
