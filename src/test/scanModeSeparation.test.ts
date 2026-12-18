import test from 'node:test';
import assert from 'node:assert/strict';
import { scanMangaPageHybridWithMeta } from '../lib/hybridScan.ts';
import { SettingsService } from '../services/settings/settingsService.ts';
import { settingsService } from '../services/settings/settingsService.ts';
import { scanQueue } from '../lib/scanQueue.ts';
import { useWorkbenchStore } from '../store/workbenchStore.ts';

const page = {
  scanId: 'gemini-scan', pageId: 'p', sourceImageId: 'p',
  sourceDimensions: { width: 10, height: 10 }, readingConvention: 'ltr' as const,
  status: 'complete' as const, panels: [], regions: [], issues: [],
  transformLedger: { transformId: 't', sourceImageId: 'p', sourceWidth: 10, sourceHeight: 10,
    workingWidth: 10, workingHeight: 10, scaleX: 1, scaleY: 1, rotation: 0,
    cropOriginX: 0, cropOriginY: 0, coordinateSpace: 'normalized_1000' as const },
  createdAt: Date.now(), version: 1,
};
const baseDeps = {
  getPageBlob: async () => new Blob(['page']),
  extractImageDimensions: async () => ({ width: 10, height: 10 }),
};

test('Precision stays local when fallback is enabled and never invokes Gemini on local OCR failure', async () => {
  let gemini = 0;
  const outcome = await scanMangaPageHybridWithMeta({ pageId: 'p', apiKey: 'test-key', sourceLanguageHint: 'en',
    scanProfile: 'precision', allowGeminiFallback: true,
    hybridDeps: { ...baseDeps, getModelProvider: () => null,
      runGeminiFullFallback: async () => { gemini++; return page; } },
  });
  assert.equal(gemini, 0);
  assert.equal(outcome.scanResult.status, 'failed');
});

test('Fast bypasses model provider, local detection, and local OCR, even when local models are unavailable', async () => {
  let local = 0;
  let gemini = 0;
  const outcome = await scanMangaPageHybridWithMeta({ pageId: 'p', apiKey: 'test-key', sourceLanguageHint: 'en', scanProfile: 'fast',
    hybridDeps: { ...baseDeps, getModelProvider: () => { throw new Error('models unavailable'); },
      runLocalOcr: async () => { local++; throw new Error('must not run'); },
      runGeminiFullFallback: async () => { gemini++; return page; } },
  });
  assert.equal(local, 0);
  assert.equal(gemini, 1);
  assert.equal(outcome.scanResult, page);
});

test('SettingsService restores the selected scan profile from localStorage on initialization', () => {
  const originalWindow = globalThis.window;
  const originalStorage = globalThis.localStorage;
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
    clear: () => values.clear(), key: (index: number) => [...values.keys()][index] ?? null,
    get length() { return values.size; },
  };
  globalThis.localStorage = storage as unknown as Storage;
  globalThis.window = { localStorage: storage } as unknown as Window & typeof globalThis;
  try {
    const first = new SettingsService();
    assert.equal(first.setSettingValue('scanning.profile', 'precision').success, true);
    const restarted = new SettingsService();
    assert.equal(restarted.getEffectiveValue('scanning.profile').value, 'precision');
  } finally {
    globalThis.window = originalWindow;
    globalThis.localStorage = originalStorage;
  }
});

test('Scan Page and Scan All queue the current selected profile for the scan engine', () => {
  const originalEnqueue = scanQueue.enqueue;
  const originalProfile = settingsService.getEffectiveValue('scanning.profile').value;
  const queued: any[][] = [];
  scanQueue.enqueue = ((items: any[]) => { queued.push(items); }) as typeof scanQueue.enqueue;
  try {
    settingsService.setSettingValue('scanning.profile', 'precision');
    useWorkbenchStore.getState().scanSinglePage('single', 0);
    assert.equal(queued[0][0].options.scanProfile, 'precision');

    settingsService.setSettingValue('scanning.profile', 'fast');
    useWorkbenchStore.getState().startBatchScan([
      { pageId: 'batch-1', pageIndex: 0 }, { pageId: 'batch-2', pageIndex: 1 },
    ]);
    assert.equal(queued[1].length, 2);
    assert.ok(queued[1].every((item) => item.options.scanProfile === 'fast'));
  } finally {
    scanQueue.enqueue = originalEnqueue;
    settingsService.setSettingValue('scanning.profile', originalProfile);
  }
});
