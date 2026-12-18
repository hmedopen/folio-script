import test from 'node:test';
import assert from 'node:assert/strict';
import { indexedDB } from 'fake-indexeddb';
import {
  getPageDomainState,
  resetDatabaseConnection,
  savePageDomainState,
} from '../services/db.ts';
import { DEFAULT_TYPER_SETTINGS } from '../types/typers.ts';
import type { LocalOcrScanResult, ModelStatusInfo } from '../types/localOcr.ts';
import type { PageScanResult, TextRegion } from '../types/scanning.ts';
import {
  originalPixelsToNormalized1000,
  normalized1000ToOriginalPixels,
} from '../lib/localOcr/coordinateMapping.ts';
import { scanResultToBubbleItems } from '../lib/scanAdapter.ts';
import { scanMangaPageHybridWithMeta, validateHybridContextOutput } from '../lib/hybridScan.ts';
import { validateSystem3ScanOutput } from '../lib/translationValidator.ts';
import {
  createCenteredClickBox,
  finalizeTwoPointBox,
  renderedPointToNormalized,
} from '../features/manual-selection/selection/geometry.ts';
import { buildCanonicalDomainStateFromOcr } from '../lib/domain/ocrIngestion.ts';
import { applyBubblePatchToDomainState, domainStateToBubbleViews } from '../lib/domain/bubbleItemView.ts';
import { groupLinesToTextRegions } from '../lib/localOcr/lineGrouping.ts';
import { hitTestWorkspace } from '../lib/workspace/geometryService.ts';
import { validatePixelBox } from '../lib/coordinateTransforms.ts';

(globalThis as any).indexedDB = indexedDB;

const IMAGE_DIMENSIONS = [
  [1000, 1000],
  [1000, 2000],
  [800, 8000],
  [800, 16000],
  [800, 30000],
] as const;

function controlledRegion(width: number, height: number, id = 'text-1'): TextRegion {
  const x = width * 0.4;
  const y = height * 0.3;
  const pixelBox: [number, number, number, number] = [y, x, y + 12, x + 40];
  const normalizedBox = originalPixelsToNormalized1000(pixelBox, width, height);
  const pixelPolygon: Array<[number, number]> = [
    [x, y],
    [x + 40, y],
    [x + 40, y + 12],
    [x, y + 12],
  ];
  const grouped = groupLinesToTextRegions(
    [{
      candidateId: id,
      kind: 'text_bubble',
      pixelBox,
      normalizedBox,
      rawScore: 0.99,
      sourceTileIds: ['controlled-tile'],
      boundaryUncertain: false,
      flags: [],
      associatedBubbleId: `bubble-${id}`,
      associationConfidence: 1,
    }],
    new Map([[id, [{
      lineId: `line-${id}`,
      candidateId: id,
      text: 'HELLO',
      rawRecognitionScore: 0.99,
      pixelPolygon,
      pixelBox,
      normalizedBox,
      isVertical: false,
    }]]]),
    { language: 'en', sourceWidth: width, sourceHeight: height }
  );
  assert.equal(grouped.textRegions.length, 1);
  return grouped.textRegions[0];
}

function makeLocalResult(pageId: string, width: number, height: number, region: TextRegion): LocalOcrScanResult {
  return {
    scanId: `local-${pageId}`,
    pageId,
    status: 'complete',
    sourceDimensions: { width, height },
    readingConvention: 'webtoon_v',
    languageHint: 'en',
    resolvedRoute: 'en_ppocrv6_small',
    bubbleRegions: [],
    textRegions: [region],
    lineSegments: [],
    tiles: [],
    modelsUsed: {
      detectorModelId: 'detector-test',
      detectorRevision: 'test',
      ocrModelId: 'ocr-test',
      ocrRevision: 'test',
      routeId: 'en_ppocrv6_small',
      ocrRuntimeUsed: 'ort_web_adapter',
      executionProvider: 'wasm',
      simdEnabled: true,
      threadsUsed: 1,
    },
    timings: {
      initMs: 0,
      decodeMs: 0,
      detectorMs: 0,
      ocrMs: 0,
      postprocessMs: 0,
      totalMs: 0,
      tileCount: 1,
      cropCount: 1,
      measuredMemoryBytes: null,
    },
    partialFailures: [],
    warnings: [],
    toCanonicalPageScanResult: () => ({
      scanId: `local-${pageId}`,
      pageId,
      sourceImageId: pageId,
      sourceDimensions: { width, height },
      readingConvention: 'webtoon_v',
      status: 'complete',
      panels: [],
      regions: [region],
      issues: [],
      transformLedger: {
        transformId: `tf-${pageId}`,
        sourceImageId: pageId,
        sourceWidth: width,
        sourceHeight: height,
        workingWidth: width,
        workingHeight: height,
        scaleX: 1,
        scaleY: 1,
        rotation: 0,
        cropOriginX: 0,
        cropOriginY: 0,
        coordinateSpace: 'normalized_1000',
      },
      createdAt: Date.now(),
      version: 1,
    }),
  };
}

function readyProvider() {
  const status = (modelId: string): ModelStatusInfo => ({
    modelId,
    state: 'installed',
    installedRevision: 'test',
    verifiedBytes: 1,
    expectedBytes: 1,
    missingFiles: [],
    corruptFiles: [],
    policy: {
      developmentOnly: false,
      downloadPermitted: true,
      activationPermitted: true,
      redistributionApproved: true,
      commercialDistributionCleared: true,
      provenanceUnresolved: false,
      rejectionReason: null,
    },
  });
  return {
    getManifest: async () => ({ manifestVersion: 1, models: [] }),
    getStatus: async (modelId = 'detector-test') => status(modelId),
    downloadModel: async () => { throw new Error('No model downloads expected.'); },
    cancelDownload: async () => true,
    removeModel: async () => { throw new Error('No model removal expected.'); },
    readModelAssets: async (modelId: string) => ({ modelId, revisionLabel: 'test', files: {} }),
  } as any;
}

test('source-pixel normalization round-trips small OCR boxes on square, portrait, and very tall images', () => {
  for (const [width, height] of IMAGE_DIMENSIONS) {
    const source: [number, number, number, number] = [height * 0.3, width * 0.4, height * 0.3 + 12, width * 0.4 + 40];
    const normalized = originalPixelsToNormalized1000(source, width, height);
    const restored = normalized1000ToOriginalPixels(normalized, width, height);
    assert.deepEqual(restored, source, `${width}x${height}`);
  }
});

test('local OCR line grouping and scan adaptation preserve 4x4 through 40x150 detections without normalized minimum expansion', () => {
  const width = 800;
  const height = 30000;
  const dimensions = [[4, 4], [12, 40], [40, 12], [40, 150]] as const;

  for (const [boxWidth, boxHeight] of dimensions) {
    const pixelBox: [number, number, number, number] = [9000, 320, 9000 + boxHeight, 320 + boxWidth];
    const normalizedBox = originalPixelsToNormalized1000(pixelBox, width, height);
    const candidateId = `candidate-${boxWidth}-${boxHeight}`;
    const grouped = groupLinesToTextRegions(
      [{
        candidateId,
        kind: 'text_bubble',
        pixelBox,
        normalizedBox,
        rawScore: 0.99,
        sourceTileIds: ['tile-1'],
        boundaryUncertain: false,
        flags: [],
        associatedBubbleId: `bubble-${candidateId}`,
        associationConfidence: 1,
      }],
      new Map([[candidateId, [{
        lineId: `line-${candidateId}`,
        candidateId,
        text: 'small',
        rawRecognitionScore: 0.99,
        pixelPolygon: [
          [pixelBox[1], pixelBox[0]],
          [pixelBox[3], pixelBox[0]],
          [pixelBox[3], pixelBox[2]],
          [pixelBox[1], pixelBox[2]],
        ],
        pixelBox,
        normalizedBox,
        isVertical: false,
      }]]]),
      { language: 'en', sourceWidth: width, sourceHeight: height }
    );

    const region = grouped.textRegions[0];
    assert.deepEqual(region.geometry.pixelBox, pixelBox);
    assert.deepEqual(region.geometry.box_2d, normalizedBox);
    region.lineSegments = [...(region.lineSegments || []), {
      lineId: `original-space-line-${candidateId}`,
      geometry: { coordinateSpace: 'original', box_2d: pixelBox, pixelBox },
      text: 'small',
      recognitionConfidence: 0.99,
    }];

    const adapted = scanResultToBubbleItems({
      pageId: candidateId,
      sourceDimensions: { width, height },
      regions: [region],
      issues: [],
    } as unknown as PageScanResult, DEFAULT_TYPER_SETTINGS);
    assert.equal(adapted.length, 1);
    assert.deepEqual(adapted[0].pixelBox, pixelBox);
    assert.deepEqual(adapted[0].box_2d, normalizedBox);
    const convertedLine = adapted[0].lineSegments?.find((line) => line.lineId === `original-space-line-${candidateId}`);
    assert.deepEqual(convertedLine?.geometry.box_2d, normalizedBox);
  }
});

test('OCR pixel validation preserves small boxes and rejects degenerate, inverted, non-finite, and out-of-bounds boxes', () => {
  assert.deepEqual(validatePixelBox([100, 100, 104, 104], 800, 30000), [100, 100, 104, 104]);
  assert.equal(validatePixelBox([100, 100, 100, 104], 800, 30000), null);
  assert.equal(validatePixelBox([104, 100, 100, 104], 800, 30000), null);
  assert.equal(validatePixelBox([100, 100, Number.NaN, 104], 800, 30000), null);
  assert.equal(validatePixelBox([100, 790, 104, 801], 800, 30000), null);
});

test('production hybrid-to-IndexedDB path preserves 40x12 OCR geometry across all representative dimensions', async () => {
  resetDatabaseConnection();
  try {
    for (const [width, height] of IMAGE_DIMENSIONS) {
      const pageId = `geometry-${width}x${height}`;
      const region = controlledRegion(width, height, `region-${width}x${height}`);
      const sourceBox = region.geometry.pixelBox!;
      const sourcePolygon = region.geometry.pixelPolygon!;
      const duplicate = structuredClone(region);
      duplicate.regionId = `${region.regionId}-lower-confidence-duplicate`;
      duplicate.geometry.pixelBox = [sourceBox[0] + 1, sourceBox[1] + 1, sourceBox[2] + 1, sourceBox[3] + 1];
      duplicate.geometry.pixelPolygon = sourcePolygon.map(([x, y]) => [x + 1, y + 1]);
      duplicate.geometry.box_2d = originalPixelsToNormalized1000(duplicate.geometry.pixelBox, width, height);
      duplicate.confidence = { ...duplicate.confidence, ocr: 0.2, regionDetection: 0.2 };

      const outcome = await scanMangaPageHybridWithMeta({
        pageId,
        apiKey: 'test-key',
        sourceLanguageHint: 'en',
        scanProfile: 'precision',
        allowGeminiFallback: true,
        hybridDeps: {
          getPageBlob: async () => new Blob(['controlled'], { type: 'image/png' }),
          extractImageDimensions: async () => ({ width, height }),
          getModelProvider: readyProvider,
          runLocalOcr: async () => ({
            ...makeLocalResult(pageId, width, height, region),
            textRegions: [region, duplicate],
          }),
          runGeminiFullFallback: async () => { throw new Error('Unexpected full-page fallback.'); },
          runGeminiContextPass: async ({ candidates }) => ({
            pageContext: '',
            readingOrder: candidates.map((candidate) => candidate.regionId),
            orderingAmbiguities: [],
            panels: [],
            regionDecisions: [],
            additionalRegions: [],
            detectedCharacters: [],
            detectedGlossaryTerms: [],
            detectedRelationships: [],
          }),
        },
      });

      const scan = outcome.scanResult;
      assert.equal(scan.regions.length, 1, `${width}x${height}: duplicate candidate collapsed`);
      const hybridRegion = scan.regions[0];
      assert.ok(hybridRegion, `${width}x${height}: hybrid region exists`);
      assert.deepEqual(hybridRegion.geometry.pixelBox, sourceBox);
      assert.deepEqual(hybridRegion.geometry.pixelPolygon, sourcePolygon);
      const normalizedPixels = normalized1000ToOriginalPixels(hybridRegion.geometry.box_2d, width, height);
      normalizedPixels.forEach((value, edge) => assert.ok(
        Math.abs(value - sourceBox[edge]) <= 1,
        `${width}x${height}: normalized edge ${edge} drifted by ${Math.abs(value - sourceBox[edge])} px`
      ));

      const bubbles = scanResultToBubbleItems(scan, DEFAULT_TYPER_SETTINGS);
      assert.equal(bubbles.length, 1);
      assert.deepEqual(bubbles[0].pixelBox, sourceBox);
      assert.deepEqual(bubbles[0].pixelPolygon, sourcePolygon);
      assert.equal(bubbles[0].sourceText, 'HELLO');

      const { pageDomainState } = buildCanonicalDomainStateFromOcr({
        pageId,
        sourceDimensions: { width, height },
        textRegions: scan.regions,
      });
      const contentId = pageDomainState.readingSequence[0];
      let repeatedState = pageDomainState;
      for (let index = 0; index < 10; index++) {
        repeatedState = applyBubblePatchToDomainState(repeatedState, contentId, {
          box_2d: region.geometry.box_2d,
        });
      }
      const repeatedBubble = domainStateToBubbleViews(repeatedState)[0];
      assert.ok(repeatedBubble.pixelBox);
      repeatedBubble.pixelBox.forEach((value, edge) => assert.ok(Math.abs(value - sourceBox[edge]) <= 1));

      await savePageDomainState(pageDomainState);
      const restoredState = await getPageDomainState(pageId);
      assert.ok(restoredState);
      const restoredBubble = domainStateToBubbleViews(restoredState)[0];
      assert.ok(restoredBubble);
      assert.deepEqual(restoredBubble.pixelBox, sourceBox);
      assert.deepEqual(restoredBubble.pixelPolygon, sourcePolygon);
      assert.ok(Math.abs(restoredBubble.box_2d[2] - region.geometry.box_2d[2]) < 1e-10);
      assert.equal(restoredBubble.sourceText, 'HELLO');
    }
  } finally {
    resetDatabaseConnection();
  }
});

test('Gemini scan parser preserves fractional coordinates and rejects collapsed or malformed boxes', () => {
  const parsed = validateSystem3ScanOutput(JSON.stringify({
    panels: [{ panelId: 'p1', box_2d: [0.125, 10.25, 999.875, 990.5] }],
    regions: [
      { regionId: 'fractional', box_2d: [123.4567, 42.125, 123.8567, 92.125], rawOCR: 'small' },
      { regionId: 'collapsed', box_2d: [200, 100, 200, 130], rawOCR: 'bad' },
      { regionId: 'inverted', box_2d: [300, 120, 250, 140], rawOCR: 'bad' },
      { regionId: 'out-of-range', box_2d: [0, 0, 1001, 10], rawOCR: 'bad' },
      { regionId: 'non-finite', box_2d: [0, 0, 'Infinity', 10], rawOCR: 'bad' },
    ],
  }));

  assert.equal(parsed.isValid, true);
  assert.deepEqual(parsed.data?.regions.map((region) => region.box_2d), [
    [123.4567, 42.125, 123.8567, 92.125],
  ]);
  assert.deepEqual(parsed.data?.panels[0].box_2d, [0.125, 10.25, 999.875, 990.5]);
  assert.equal(parsed.warnings.length, 4);

  const providerPixels = normalized1000ToOriginalPixels(parsed.data!.regions[0].box_2d, 800, 30000);
  assert.ok(Math.abs((providerPixels[2] - providerPixels[0]) - 12) < 0.001);
  assert.ok(Math.abs((providerPixels[3] - providerPixels[1]) - 40) < 0.001);
});

test('hybrid context parser preserves valid fractional boxes and drops malformed additions', () => {
  const parsed = validateHybridContextOutput(JSON.stringify({
    panels: [
      { panelId: 'valid', box_2d: [0.125, 5.25, 999.875, 995.5] },
      { panelId: 'collapsed', box_2d: [200, 200, 200, 300] },
    ],
    regionDecisions: [{ regionId: 'local-1', refinedBox2d: [123.4567, 42.125, 123.8567, 92.125] }],
    additionalRegions: [
      { regionId: 'extra', box_2d: [123.4567, 42.125, 123.8567, 92.125], rawOCR: 'extra' },
      { regionId: 'bad', box_2d: [800, 800, 1200, 900], rawOCR: 'bad' },
    ],
  }));

  assert.equal(parsed.isValid, true);
  assert.deepEqual(parsed.data?.panels.map((panel) => panel.box_2d), [[0.125, 5.25, 999.875, 995.5]]);
  assert.deepEqual(parsed.data?.regionDecisions[0].refinedBox2d, [123.4567, 42.125, 123.8567, 92.125]);
  assert.deepEqual(parsed.data?.additionalRegions.map((region) => region.box_2d), [[123.4567, 42.125, 123.8567, 92.125]]);
});

test('manual click boxes are 8x8 source pixels at center and page edges across dimensions and zoom levels', () => {
  for (const [width, height] of IMAGE_DIMENSIONS) {
    for (const zoom of [0.5, 1, 2.5, 4]) {
      const imageRect = { left: -120 * zoom, top: 300 * zoom, width: width * zoom, height: height * zoom };
      for (const [x, y] of [[500, 500], [0, 0], [1000, 0], [0, 1000], [1000, 1000]]) {
        const clientX = imageRect.left + (x / 1000) * imageRect.width;
        const clientY = imageRect.top + (y / 1000) * imageRect.height;
        const point = renderedPointToNormalized(clientX, clientY, imageRect);
        assert.ok(point);
        const box = createCenteredClickBox(point!, width, height, 8);
        assert.ok(box);
        const [ymin, xmin, ymax, xmax] = normalized1000ToOriginalPixels(box!, width, height);
        assert.ok(Math.abs((ymax - ymin) - 8) < 0.1, `${width}x${height} height at ${zoom}x`);
        assert.ok(Math.abs((xmax - xmin) - 8) < 0.1, `${width}x${height} width at ${zoom}x`);
        assert.ok(ymin >= 0 && xmin >= 0 && ymax <= height && xmax <= width);
      }
    }
  }
});

test('small normalized overlays round-trip through zoom and pan and remain hit-testable', () => {
  const width = 800;
  const height = 30000;
  const sourcePixelBox: [number, number, number, number] = [12006, 320, 12018, 360];
  const box_2d = originalPixelsToNormalized1000(sourcePixelBox, width, height);
  const bubble = {
    id: 'sub-unit-bubble',
    pageId: 'long-page',
    index: 1,
    box_2d,
  } as any;
  const hitParams = {
    sourceDimensions: { width: 1000, height: 1000 },
    viewportDimensions: { width: 1000, height: 1000 },
    zoom: 100,
    pan: { x: 0, y: 0 },
  };

  for (const zoom of [0.5, 1, 2.5, 4]) {
    const imageRect = { left: -135 * zoom, top: 270 * zoom, width: width * zoom, height: height * zoom };
    const sourceCenterX = (sourcePixelBox[1] + sourcePixelBox[3]) / 2;
    const sourceCenterY = (sourcePixelBox[0] + sourcePixelBox[2]) / 2;
    const clientX = imageRect.left + (sourceCenterX / width) * imageRect.width;
    const clientY = imageRect.top + (sourceCenterY / height) * imageRect.height;
    const normalized = renderedPointToNormalized(clientX, clientY, imageRect);
    assert.ok(normalized);

    const hit = hitTestWorkspace({ x: normalized![0], y: normalized![1] }, [bubble], hitParams, {
      handleTolerancePx: 0,
    });
    assert.equal(hit.hitBubble?.id, bubble.id, `${zoom}x pointer hit`);

    const restoredPixels = normalized1000ToOriginalPixels(box_2d, width, height);
    restoredPixels.forEach((value, edge) => assert.ok(Math.abs(value - sourcePixelBox[edge]) < 1));
  }
});

test('manual drags preserve physical dimensions in every direction, at edges, below 6px, and across zoom levels', () => {
  for (const [width, height] of IMAGE_DIMENSIONS) {
    for (const zoom of [0.5, 1, 2.5, 4]) {
      const imageRect = { left: -120 * zoom, top: 300 * zoom, width: width * zoom, height: height * zoom };
      const boxSpecs: Array<{ box: [number, number, number, number]; expectedW: number; expectedH: number }> = [
        { box: [height * 0.3, width * 0.4, height * 0.3 + 12, width * 0.4 + 40], expectedW: 40, expectedH: 12 },
        { box: [0, 0, 12, 40], expectedW: 40, expectedH: 12 },
        { box: [height - 12, width - 40, height, width], expectedW: 40, expectedH: 12 },
      ];
      for (const { box: sourceBox, expectedW, expectedH } of boxSpecs) {
        const normalizedBox = originalPixelsToNormalized1000(sourceBox, width, height);
        const start: [number, number] = [normalizedBox[1], normalizedBox[0]];
        const end: [number, number] = [normalizedBox[3], normalizedBox[2]];
        const drags: Array<[[number, number], [number, number]]> = [
          [start, end], [end, start], [[end[0], start[1]], [start[0], end[1]]], [[start[0], end[1]], [end[0], start[1]]],
        ];
        for (const [a, b] of drags) {
          const startClient = [imageRect.left + (a[0] / 1000) * imageRect.width, imageRect.top + (a[1] / 1000) * imageRect.height] as const;
          const endClient = [imageRect.left + (b[0] / 1000) * imageRect.width, imageRect.top + (b[1] / 1000) * imageRect.height] as const;
          const sourceStart = renderedPointToNormalized(startClient[0], startClient[1], imageRect);
          const sourceEnd = renderedPointToNormalized(endClient[0], endClient[1], imageRect);
          assert.ok(sourceStart && sourceEnd);
          const box = finalizeTwoPointBox(sourceStart!, sourceEnd!, width, height, 6);
          assert.ok(box, `${width}x${height} ${zoom}x drag`);
          const restored = normalized1000ToOriginalPixels(box!, width, height);
          assert.ok(Math.abs((restored[3] - restored[1]) - expectedW) < 0.1);
          assert.ok(Math.abs((restored[2] - restored[0]) - expectedH) < 0.1);
          assert.ok(restored[0] >= 0 && restored[1] >= 0 && restored[2] <= height && restored[3] <= width);
        }
      }

      const tinyBox = originalPixelsToNormalized1000([height - 5, width - 5, height, width], width, height);
      assert.equal(finalizeTwoPointBox([tinyBox[1], tinyBox[0]], [tinyBox[3], tinyBox[2]], width, height, 6), null);
    }
  }

  const width = 800;
  const height = 30000;
  const expected = [421.25, 712.5] as const;
  for (const zoom of [0.5, 1, 2.5, 4]) {
    const imageRect = { left: -120 * zoom, top: 300 * zoom, width: width * zoom, height: height * zoom };
    const pointer = {
      clientX: imageRect.left + (expected[0] / 1000) * imageRect.width,
      clientY: imageRect.top + (expected[1] / 1000) * imageRect.height,
    };
    const normalized = renderedPointToNormalized(pointer.clientX, pointer.clientY, imageRect);
    assert.deepEqual(normalized, [...expected]);
    assert.deepEqual(createCenteredClickBox(normalized!, width, height, 8), createCenteredClickBox([...expected], width, height, 8));
  }
});
