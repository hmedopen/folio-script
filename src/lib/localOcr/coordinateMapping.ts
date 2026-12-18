import type { TileTransformRecord } from '../../types/localOcr.ts';
import {
  normalizedBoxToOriginalPixelBox,
  originalPixelBoxToNormalized1000,
  originalPixelPolygonToNormalized1000,
} from '../coordinateTransforms';

/**
 * Maps a bounding box from tile detector input space [ymin, xmin, ymax, xmax] (pixels in 0..inputDim)
 * back to original page pixel coordinates, clamping to the valid page bounds.
 */
export function tileInputBoxToOriginalPixels(
  tileInputBox: [number, number, number, number],
  tile: TileTransformRecord,
  sourceWidth: number,
  sourceHeight: number
): [number, number, number, number] {
  const [inYmin, inXmin, inYmax, inXmax] = tileInputBox;
  if (
    tileInputBox.some((value) => !Number.isFinite(value)) ||
    inYmin >= inYmax || inXmin >= inXmax || tile.scaleX <= 0 || tile.scaleY <= 0
  ) return [0, 0, 0, 0];

  const validInputW = tile.inputWidth - tile.padRight;
  const validInputH = tile.inputHeight - tile.padBottom;

  const clampedInYmin = Math.max(0, Math.min(validInputH, inYmin));
  const clampedInXmin = Math.max(0, Math.min(validInputW, inXmin));
  const clampedInYmax = Math.max(0, Math.min(validInputH, inYmax));
  const clampedInXmax = Math.max(0, Math.min(validInputW, inXmax));

  const localYmin = clampedInYmin / tile.scaleY;
  const localXmin = clampedInXmin / tile.scaleX;
  const localYmax = clampedInYmax / tile.scaleY;
  const localXmax = clampedInXmax / tile.scaleX;

  const pageYmin = Math.max(0, Math.min(sourceHeight, tile.originY + localYmin));
  const pageXmin = Math.max(0, Math.min(sourceWidth, tile.originX + localXmin));
  const pageYmax = Math.max(0, Math.min(sourceHeight, tile.originY + localYmax));
  const pageXmax = Math.max(0, Math.min(sourceWidth, tile.originX + localXmax));

  const y1 = Math.min(pageYmin, pageYmax);
  const y2 = Math.max(pageYmin, pageYmax);
  const x1 = Math.min(pageXmin, pageXmax);
  const x2 = Math.max(pageXmin, pageXmax);

  return [y1, x1, y2, x2];
}

/**
 * Converts a normalized [ymin, xmin, ymax, xmax] box in [0, 1] relative to tile input
 * into original page pixel coordinates.
 */
export function normalizedTileUnitBoxToOriginalPixels(
  unitBox: [number, number, number, number],
  tile: TileTransformRecord,
  sourceWidth: number,
  sourceHeight: number
): [number, number, number, number] {
  return tileInputBoxToOriginalPixels(
    [
      unitBox[0] * tile.inputHeight,
      unitBox[1] * tile.inputWidth,
      unitBox[2] * tile.inputHeight,
      unitBox[3] * tile.inputWidth,
    ],
    tile,
    sourceWidth,
    sourceHeight
  );
}

/**
 * Maps a crop-local polygon [[x, y], ...] back to original page pixel coordinates.
 */
export function cropPolygonToOriginalPixels(
  polygon: Array<[number, number]>,
  cropOriginX: number,
  cropOriginY: number,
  sourceWidth: number,
  sourceHeight: number
): Array<[number, number]> {
  return polygon.map(([cx, cy]) => [
    Math.max(0, Math.min(sourceWidth, cropOriginX + cx)),
    Math.max(0, Math.min(sourceHeight, cropOriginY + cy)),
  ]);
}

/**
 * Computes an axis-aligned bounding box [ymin, xmin, ymax, xmax] from pixel polygon vertices.
 */
export function pixelPolygonToPixelBox(
  polygon: Array<[number, number]>,
  sourceWidth: number,
  sourceHeight: number
): [number, number, number, number] {
  if (!polygon || polygon.length === 0) {
    return [0, 0, 0, 0];
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of polygon) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return [0, 0, 0, 0];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return [
    Math.max(0, Math.min(sourceHeight, minY)),
    Math.max(0, Math.min(sourceWidth, minX)),
    Math.max(0, Math.min(sourceHeight, maxY)),
    Math.max(0, Math.min(sourceWidth, maxX)),
  ];
}

/**
 * Converts original page pixel coordinates [ymin, xmin, ymax, xmax] to Folio Script's
 * canonical 0-1000 normalized contract without quantizing small detections.
 */
export function originalPixelsToNormalized1000(
  pixelBox: [number, number, number, number],
  sourceWidth: number,
  sourceHeight: number
): [number, number, number, number] {
  return originalPixelBoxToNormalized1000(pixelBox, sourceWidth, sourceHeight);
}

/**
 * Converts normalized 0-1000 coordinates back to original page pixel coordinates.
 */
export function normalized1000ToOriginalPixels(
  normBox: [number, number, number, number],
  sourceWidth: number,
  sourceHeight: number
): [number, number, number, number] {
  return normalizedBoxToOriginalPixelBox(normBox, sourceWidth, sourceHeight);
}

/**
 * Computes a padded pixel crop region on the original page for OCR recognition.
 */
export function computePaddedPixelCrop(
  pixelBox: [number, number, number, number],
  sourceWidth: number,
  sourceHeight: number,
  paddingPixels = 14
): { x: number; y: number; width: number; height: number } {
  const [ymin, xmin, ymax, xmax] = pixelBox;
  const x = Math.max(0, Math.floor(xmin - paddingPixels));
  const y = Math.max(0, Math.floor(ymin - paddingPixels));
  const right = Math.min(sourceWidth, Math.ceil(xmax + paddingPixels));
  const bottom = Math.min(sourceHeight, Math.ceil(ymax + paddingPixels));
  return {
    x,
    y,
    width: Math.max(1, right - x),
    height: Math.max(1, bottom - y),
  };
}

/**
 * Computes Andrew's monotone chain 2D convex hull for a set of points.
 * Guarantees a clean, non-self-intersecting closed polygon.
 */
export function computeConvexHull(
  points: Array<[number, number]>
): Array<[number, number]> {
  if (points.length <= 2) return [...points];

  // Remove duplicates and sort primarily by X, secondarily by Y
  const uniqueMap = new Map<string, [number, number]>();
  for (const p of points) {
    uniqueMap.set(`${p[0]},${p[1]}`, p);
  }
  const sorted = Array.from(uniqueMap.values()).sort((a, b) =>
    a[0] === b[0] ? a[1] - b[1] : a[0] - b[0]
  );

  if (sorted.length <= 2) return sorted;

  const cross = (o: [number, number], a: [number, number], b: [number, number]) =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);

  const lower: Array<[number, number]> = [];
  for (const p of sorted) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) {
      lower.pop();
    }
    lower.push(p);
  }

  const upper: Array<[number, number]> = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    const p = sorted[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) {
      upper.pop();
    }
    upper.push(p);
  }

  lower.pop();
  upper.pop();
  return [...lower, ...upper];
}

/**
 * Normalizes pixel polygon vertices to Folio Script's canonical 0-1000 coordinate space.
 */
export function pixelPolygonToNormalized1000(
  polygon: Array<[number, number]>,
  sourceWidth: number,
  sourceHeight: number
): Array<[number, number]> {
  return originalPixelPolygonToNormalized1000(polygon, sourceWidth, sourceHeight);
}
