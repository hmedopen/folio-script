import test from 'node:test';
import assert from 'node:assert/strict';
import { indexedDB } from 'fake-indexeddb';
import { batchTranslateBubbles } from '../lib/batchTranslation.ts';
import type { BubbleItem } from '../types/workbench.ts';

(globalThis as any).indexedDB = indexedDB;

test('batch translator sends original image and structured OCR identities and geometry to Gemini', async () => {
  const previousFetch = globalThis.fetch;
  let sentPayload: any;
  globalThis.fetch = async (_input, init) => {
    sentPayload = JSON.parse(String(init?.body));
    return new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: JSON.stringify({
        translations: [{ id: 'page__region-1', translatedText: 'انتظرني' }],
      }) }] } }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  try {
    const result = await batchTranslateBubbles({
      bubbles: [{
        id: 'page__region-1', pageId: 'page', index: 2,
        box_2d: [100.25, 220.5, 340.75, 530.25], type: 'speech_bubbles', typerPrefix: '"":',
        sourceLanguage: 'ja', sourceText: '待って', originalSourceText: '待って', translatedText: '',
        rawTranslatedText: '', reviewFlags: [],
      } as BubbleItem],
      image: new Blob(['page-bytes'], { type: 'image/png' }),
      pageContext: 'Two characters are running.',
      apiKey: 'test-key',
      eloquenceLevel: 2,
      isHumanizerEnabled: false,
    });

    assert.equal(result.success, true);
    assert.equal(result.translationMap.get('page__region-1')?.rawText, 'انتظرني');
    const parts = sentPayload.contents[0].parts;
    assert.ok(parts.some((part: any) => part.inline_data?.mime_type === 'image/png'));
    const userText = parts.find((part: any) => typeof part.text === 'string').text;
    assert.match(userText, /page__region-1/);
    assert.match(userText, /\[100\.25, 220\.5, 340\.75, 530\.25\]/);
    assert.match(userText, /source language: ja/);
    assert.match(userText, /Two characters are running/);
  } finally {
    globalThis.fetch = previousFetch;
  }
});
