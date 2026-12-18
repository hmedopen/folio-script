/**
 * Folio Script: System #3 — Manga Scanning & Classification Engine
 * Scan Data Adapter
 * 
 * Bridges canonical PageScanResult <-> workspace BubbleItem[]
 * Enforces:
 * - Separation of generic text classification from custom typers
 * - Never overwriting manually selected typers
 * - Preserving SFX and all detected content in scan data
 * - Keeping BubbleItem clean without corrupting canonical scan structures
 */

import type { BubbleItem, ReviewFlagItem } from '../types/workbench';
import type { CustomTyperConfig, TyperSettings } from '../types/typers';
import { resolveCanonicalTyper } from '../types/typers';
import type {
  OcrLineSegment,
  PageScanResult,
  TextRegion,
  GenericTextClass,
  ScanIssue,
} from '../types/scanning';
import {
  originalPixelBoxToNormalized1000,
  pixelPolygonBounds,
  validateNormalizedBox,
  validatePixelBox,
  validatePixelPolygon,
} from './coordinateTransforms';
import { derivedNormalizedToOriginalPixels } from './localOcr/coordinatePipeline';

function validatePixelBoxWithoutDimensions(box: unknown): [number, number, number, number] | null {
  if (!Array.isArray(box) || box.length !== 4 || box.some((value) => typeof value !== 'number' || !Number.isFinite(value))) return null;
  const [ymin, xmin, ymax, xmax] = box as number[];
  return ymin >= 0 && xmin >= 0 && ymin < ymax && xmin < xmax
    ? [ymin, xmin, ymax, xmax]
    : null;
}

function validatePixelPolygonWithoutDimensions(polygon: unknown): Array<[number, number]> | null {
  if (!Array.isArray(polygon) || polygon.length < 3) return null;
  const points: Array<[number, number]> = [];
  for (const point of polygon) {
    if (
      !Array.isArray(point) || point.length !== 2 ||
      point.some((value) => typeof value !== 'number' || !Number.isFinite(value) || value < 0)
    ) return null;
    points.push([point[0], point[1]]);
  }
  return points;
}

export function normalizeOcrLineSegments(
  segments: OcrLineSegment[] | undefined,
  sourceWidth: number,
  sourceHeight: number
): NonNullable<BubbleItem['lineSegments']> {
  if (!Array.isArray(segments)) return [];
  const hasSourceDimensions = sourceWidth > 0 && sourceHeight > 0;
  const normalized = [] as NonNullable<BubbleItem['lineSegments']>;

  for (const segment of segments) {
    if (!segment || typeof segment !== 'object' || !segment.geometry || typeof segment.geometry !== 'object') continue;
    const geometry = segment.geometry;
    let box: [number, number, number, number] | null = null;
    if (geometry.pixelBox && hasSourceDimensions) {
      const pixels = validatePixelBox(geometry.pixelBox, sourceWidth, sourceHeight);
      if (pixels) box = originalPixelBoxToNormalized1000(pixels, sourceWidth, sourceHeight);
    } else if (geometry.coordinateSpace === 'normalized_1000') {
      box = validateNormalizedBox(geometry.box_2d);
    } else if (geometry.coordinateSpace === 'original' && hasSourceDimensions) {
      const pixels = validatePixelBox(geometry.box_2d, sourceWidth, sourceHeight);
      if (pixels) box = originalPixelBoxToNormalized1000(pixels, sourceWidth, sourceHeight);
    }
    if (!box) continue;

    let polygon: Array<[number, number]> | undefined;
    if (geometry.pixelPolygon && hasSourceDimensions) {
      const pixels = validatePixelPolygon(geometry.pixelPolygon, sourceWidth, sourceHeight);
      if (pixels) polygon = pixels.map(([x, y]) => [
        (x / sourceWidth) * 1000,
        (y / sourceHeight) * 1000,
      ]);
    } else if (geometry.coordinateSpace === 'normalized_1000' && Array.isArray(geometry.polygon)) {
      const points = geometry.polygon;
      if (points.length >= 3 && points.every((point) =>
        Array.isArray(point) && point.length === 2 && point.every((value) =>
          typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1000
        )
      )) polygon = points.map(([x, y]) => [x, y] as [number, number]);
    } else if (geometry.coordinateSpace === 'original' && geometry.polygon && hasSourceDimensions) {
      const pixels = validatePixelPolygon(geometry.polygon, sourceWidth, sourceHeight);
      if (pixels) polygon = pixels.map(([x, y]) => [
        (x / sourceWidth) * 1000,
        (y / sourceHeight) * 1000,
      ]);
    }

    normalized.push({
      lineId: segment.lineId,
      geometry: { coordinateSpace: 'normalized_1000', box_2d: box, ...(polygon ? { polygon } : {}) },
      text: segment.text,
      recognitionConfidence: segment.recognitionConfidence,
      detectionConfidence: segment.detectionConfidence,
      isVertical: segment.isVertical,
    });
  }
  return normalized;
}

/**
 * Deterministic mapping from GenericTextClass to default Typer Config.
 * Used ONLY when assigning initial defaults. Does NOT overwrite manual choices.
 */
export function defaultTyperForClass(
  primaryClass: GenericTextClass,
  configuredTypers: CustomTyperConfig[]
): { id: string; prefix: string } {
  const typers = configuredTypers && configuredTypers.length > 0 ? configuredTypers : [];

  const findTyper = (keys: string[]) => {
    for (const k of keys) {
      const match = typers.find(
        (t) =>
          t.id.toLowerCase() === k.toLowerCase() ||
          t.name.toLowerCase().includes(k.toLowerCase())
      );
      if (match) return match;
    }
    return undefined;
  };

  switch (primaryClass) {
    case 'dialogue': {
      const matched = findTyper(['speech_bubbles', 'dialogue']);
      if (matched) return { id: matched.id, prefix: matched.prefix };
      break;
    }
    case 'thought': {
      const matched = findTyper(['thought_bubbles', 'thought']);
      if (matched) return { id: matched.id, prefix: matched.prefix };
      break;
    }
    case 'vocalization': {
      const matched = findTyper(['shouting', 'scream', 'speech_bubbles']);
      if (matched) return { id: matched.id, prefix: matched.prefix };
      break;
    }
    case 'narration': {
      const matched = findTyper(['square_bubbles', 'box', 'outside_text']);
      if (matched) return { id: matched.id, prefix: matched.prefix };
      break;
    }
    case 'caption':
    case 'environmental_text': {
      const matched = findTyper(['outside_text', 'small_text']);
      if (matched) return { id: matched.id, prefix: matched.prefix };
      break;
    }
    case 'sfx': {
      const matched = findTyper(['sfx', 'sound_effects']);
      if (matched) return { id: matched.id, prefix: matched.prefix };
      break;
    }
    case 'unknown':
    default:
      return { id: 'none', prefix: '' };
  }

  // Fallback to first configured typer or 'none'
  if (typers.length > 0) {
    return { id: typers[0].id, prefix: typers[0].prefix };
  }
  return { id: 'none', prefix: '' };
}

/**
 * Converts a ScanIssue into a workspace ReviewFlagItem.
 */
export function scanIssueToReviewFlag(issue: ScanIssue, index: number): ReviewFlagItem {
  const categoryMap: Record<string, any> = {
    OCR_AMBIGUOUS: 'ocr_error',
    REGION_BOUNDARY_UNCERTAIN: 'missed_bubble',
    BUBBLE_ASSOCIATION_AMBIGUOUS: 'ambiguous_flow',
    PANEL_ASSOCIATION_AMBIGUOUS: 'reading_order',
    READING_ORDER_CONFLICT: 'reading_order',
    CLASSIFICATION_AMBIGUOUS: 'typer_tag',
    TEXT_CLIPPED: 'ocr_error',
    DUPLICATE_CANDIDATE: 'remove_bubble',
  };

  const category = categoryMap[issue.flag] || 'ocr_error';

  return {
    id: issue.issueId || `flag-scan-${Date.now()}-${index}`,
    category,
    severity: issue.severity,
    reasonAr: issue.reason,
    status: 'pending',
    evidence: issue.evidence,
    confidence: 0.85,
    createdAt: Date.now(),
  };
}

/**
 * Adapts canonical PageScanResult to workspace BubbleItem[].
 * Respects existing manual edits and manual typers.
 */
export function scanResultToBubbleItems(
  scan: PageScanResult,
  typerSettings: TyperSettings,
  existingBubbles?: BubbleItem[]
): BubbleItem[] {
  const existingMap = new Map<string, BubbleItem>();
  if (existingBubbles && existingBubbles.length > 0) {
    existingBubbles.forEach((b) => existingMap.set(b.id, b));
  }

  // Build issue map by regionId
  const issuesByRegion = new Map<string, ScanIssue[]>();
  for (const issue of scan.issues || []) {
    for (const rId of issue.affectedRegionIds || []) {
      if (!issuesByRegion.has(rId)) {
        issuesByRegion.set(rId, []);
      }
      issuesByRegion.get(rId)!.push(issue);
    }
  }

  const sourceWidth = scan.sourceDimensions?.width || 0;
  const sourceHeight = scan.sourceDimensions?.height || 0;
  const hasSourceDimensions = sourceWidth > 0 && sourceHeight > 0;

  return scan.regions.flatMap((region, idx) => {
    const validatedPixelPolygon = region.geometry.pixelPolygon
      ? hasSourceDimensions
        ? validatePixelPolygon(region.geometry.pixelPolygon, sourceWidth, sourceHeight)
        : validatePixelPolygonWithoutDimensions(region.geometry.pixelPolygon)
      : undefined;
    if (region.geometry.pixelPolygon && !validatedPixelPolygon) return [];
    const pixelPolygon = validatedPixelPolygon || undefined;

    const validatedPixelBox = region.geometry.pixelBox
      ? hasSourceDimensions
        ? validatePixelBox(region.geometry.pixelBox, sourceWidth, sourceHeight)
        : validatePixelBoxWithoutDimensions(region.geometry.pixelBox)
      : pixelPolygon
        ? hasSourceDimensions
          ? validatePixelBox(pixelPolygonBounds(pixelPolygon), sourceWidth, sourceHeight)
          : validatePixelBoxWithoutDimensions(pixelPolygonBounds(pixelPolygon))
        : undefined;
    if ((region.geometry.pixelBox || pixelPolygon) && !validatedPixelBox) return [];
    const pixelBox = validatedPixelBox || undefined;

    const normalizedBox = pixelBox && hasSourceDimensions
      ? originalPixelBoxToNormalized1000(pixelBox, sourceWidth, sourceHeight)
      : validateNormalizedBox(region.geometry.box_2d);
    if (!normalizedBox) return [];

    const resolvedPixelBox = pixelBox || (hasSourceDimensions
      ? validatePixelBox(
          derivedNormalizedToOriginalPixels(normalizedBox, sourceWidth, sourceHeight),
          sourceWidth,
          sourceHeight
        ) || undefined
      : undefined);
    if (hasSourceDimensions && !resolvedPixelBox) return [];

    const existing = existingMap.get(region.regionId);
    const isManuallyEdited = existing?.isManuallyEdited || region.isManuallyEdited || false;

    // Resolve Typer:
    // If the bubble was manually edited or had a user-selected typer, PRESERVE IT!
    let selectedType: string;
    let selectedPrefix: string;

    if (existing && existing.type && existing.type !== 'none') {
      const canonical = resolveCanonicalTyper(existing.type, typerSettings.typers);
      selectedType = canonical.id;
      selectedPrefix = existing.typerPrefix !== undefined ? existing.typerPrefix : canonical.prefix;
    } else if (region.interpretation?.typerId && region.interpretation.typerId !== 'none') {
      const canonical = resolveCanonicalTyper(region.interpretation.typerId, typerSettings.typers);
      selectedType = canonical.id;
      selectedPrefix = region.interpretation.typerPrefix || canonical.prefix;
    } else {
      // Automatic initial assignment from generic classification
      const def = defaultTyperForClass(region.classification.primaryClass, typerSettings.typers);
      selectedType = def.id;
      selectedPrefix = def.prefix;
    }

    // Source Text:
    // If user edited source text manually, preserve user edit; originalSourceText retains raw OCR
    const sourceText = isManuallyEdited && existing?.sourceText !== undefined
      ? existing.sourceText
      : region.rawOCR;
    const originalSourceText = region.rawOCR;

    // Translation:
    // Preserve existing translation and history if available
    const translatedText = existing?.translatedText || '';
    const rawTranslatedText = existing?.rawTranslatedText || '';
    const humanizedTranslatedText = existing?.humanizedTranslatedText || '';
    const translationHistory = existing?.translationHistory || [];

    // Review Flags:
    // Convert new scan issues affecting this region
    const regionIssues = issuesByRegion.get(region.regionId) || [];
    const newFlags: ReviewFlagItem[] = regionIssues.map((iss, fIdx) =>
      scanIssueToReviewFlag(iss, fIdx)
    );

    // Merge with existing pending flags without duplicates
    const existingFlags = existing?.reviewFlags || [];
    const mergedFlags = [...existingFlags];
    for (const nf of newFlags) {
      if (!mergedFlags.some((ef) => ef.reasonAr === nf.reasonAr)) {
        mergedFlags.push(nf);
      }
    }
    const normalizedLineSegments = normalizeOcrLineSegments(region.lineSegments, sourceWidth, sourceHeight);

    return [{
      id: region.regionId,
      pageId: scan.pageId,
      index: region.order.sequenceIndex || idx + 1,
      box_2d: normalizedBox,
      pixelBox: resolvedPixelBox,
      pixelPolygon,
      regionId: existing?.regionId || region.regionId,
      ocrPolygon: region.geometry.polygon || existing?.ocrPolygon,
      ocrAlternatives: region.ocrAlternatives || existing?.ocrAlternatives,
      lineSegments: normalizedLineSegments.length > 0
        ? normalizedLineSegments
        : existing?.lineSegments,
      interpretation: region.interpretation || existing?.interpretation,
      type: selectedType,
      typerPrefix: selectedPrefix,
      sourceLanguage: region.sourceLanguage || 'ja',
      sourceText,
      originalSourceText,
      translatedText,
      rawTranslatedText,
      humanizedTranslatedText,
      translationHistory,
      reviewFlags: mergedFlags,
      confidence: region.confidence?.ocr ?? 0.9,
      isManuallyEdited,
      updatedAt: Date.now(),
    }];
  });
}

/**
 * Synchronizes workspace BubbleItem[] back to canonical PageScanResult.
 */
export function updateScanResultFromBubbleItems(
  scan: PageScanResult,
  bubbles: BubbleItem[]
): PageScanResult {
  const bubbleMap = new Map(bubbles.map((b) => [b.id, b]));

  const updatedRegions: TextRegion[] = scan.regions.map((region) => {
    const bubble = bubbleMap.get(region.regionId);
    if (!bubble) return region;

    const pixelBox = bubble.pixelBox ?? (
      scan.sourceDimensions
        ? derivedNormalizedToOriginalPixels(bubble.box_2d, scan.sourceDimensions.width, scan.sourceDimensions.height)
        : region.geometry.pixelBox
    );

    return {
      ...region,
      geometry: {
        ...region.geometry,
        box_2d: bubble.box_2d,
        pixelBox,
        pixelPolygon: bubble.pixelPolygon ?? region.geometry.pixelPolygon,
      },
      rawOCR: bubble.originalSourceText || region.rawOCR,
      order: {
        ...region.order,
        sequenceIndex: bubble.index,
      },
      isManuallyEdited: bubble.isManuallyEdited,
    };
  });

  // Handle any bubbles added manually by the user that weren't in original scan
  for (const bubble of bubbles) {
    if (!scan.regions.some((r) => r.regionId === bubble.id)) {
      const pixelBox = bubble.pixelBox ?? (
        scan.sourceDimensions
          ? derivedNormalizedToOriginalPixels(bubble.box_2d, scan.sourceDimensions.width, scan.sourceDimensions.height)
          : undefined
      );

      const newRegion: TextRegion = {
        regionId: bubble.id,
        geometry: {
          coordinateSpace: 'normalized_1000',
          box_2d: bubble.box_2d,
          pixelBox,
          pixelPolygon: bubble.pixelPolygon,
        },
        rawOCR: bubble.sourceText || '',
        confidence: {
          imageQuality: 1.0,
          regionDetection: 1.0,
          ocr: 1.0,
          association: 1.0,
          readingOrder: 1.0,
          classification: 1.0,
        },
        classification: {
          primaryClass: 'dialogue',
          confidence: 1.0,
          needsReview: false,
        },
        associations: {},
        order: {
          sequenceIndex: bubble.index,
          confidence: 1.0,
          rationale: 'Manually added by user in workspace',
        },
        flags: [],
        isManuallyEdited: true,
      };
      updatedRegions.push(newRegion);
    }
  }

  // Sort regions by sequenceIndex
  updatedRegions.sort((a, b) => a.order.sequenceIndex - b.order.sequenceIndex);

  return {
    ...scan,
    regions: updatedRegions,
  };
}
