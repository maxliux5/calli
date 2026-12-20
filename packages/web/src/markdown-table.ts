/**
 * Content-based sizing for Markdown tables.
 *
 * `overflow-wrap: anywhere` on the surrounding prose lets a table column shrink to one character
 * and hides the fact that the table needs horizontal scrolling. These weights give every column a
 * floor derived from its header and longest cell, while the view-level thresholds decide whether
 * a phone should show the table as stacked rows instead.
 */

export interface TableMetrics {
  colCount: number;
  rowCount: number;
  /** Longest body-cell weight in each column, excluding the header. */
  colMaxWeights: number[];
  maxCellWeight: number;
  /** Sum of each row's cell weights, averaged over body rows. */
  avgRowWeight: number;
  colMinWidthsPx: number[];
  tableMinWidthPx: number | null;
  defaultCardOnMobile: boolean;
  showMobileToggle: boolean;
}

const WIDE_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Extended_Pictographic}　-〿！-｠￠-￦]/u;

/**
 * Collapse whitespace to single spaces, then count CJK and full-width characters as two and all
 * other code points (including the remaining single spaces) as one.
 */
export function tableTextWeight(text: string): number {
  const normalized = text.replace(/\s+/gu, ' ').trim();
  let weight = 0;
  for (const char of normalized) weight += WIDE_CHAR.test(char) ? 2 : 1;
  return weight;
}

function headerWidthPx(weight: number): number {
  return Math.min(144, Math.max(56, Math.ceil(weight * 7) + 28));
}

function cellWidthPx(weight: number): number {
  if (weight <= 12) return Math.max(56, Math.ceil(weight * 7) + 28);
  if (weight <= 60) {
    // 12 → 112 and 60 → 170, linearly between the two anchors.
    return 112 + ((weight - 12) / (60 - 12)) * (170 - 112);
  }
  // The long-cell ramp reaches its 240px ceiling at weight 120.
  return Math.min(240, 170 + ((weight - 60) / (120 - 60)) * (240 - 170));
}

/**
 * Four columns must fit a normal desktop reading measure even when every cell wants the 240px
 * ceiling. Shrink proportionally, but never below min(original, 110px); columns already at their
 * floor are held while the remaining budget is redistributed across the others.
 */
function fitDesktopWidths(widths: number[]): number[] {
  const total = widths.reduce((sum, width) => sum + width, 0);
  if (widths.length > 4 || total <= 720) return widths;

  const floors = widths.map((width) => Math.min(width, 110));
  const result = [...widths];
  let active = widths.map((_, index) => index);
  let fixedSum = 0;

  while (active.length > 0) {
    const activeTotal = active.reduce((sum, index) => sum + widths[index], 0);
    const ratio = activeTotal > 0 ? (720 - fixedSum) / activeTotal : 1;
    const locked = active.filter((index) => widths[index] * ratio < floors[index]);
    if (locked.length === 0) {
      for (const index of active) result[index] = widths[index] * ratio;
      break;
    }
    const lockedSet = new Set(locked);
    for (const index of locked) {
      result[index] = floors[index];
      fixedSum += floors[index];
    }
    active = active.filter((index) => !lockedSet.has(index));
  }

  const rounded = result.map((width) => Math.round(width));
  let roundedTotal = rounded.reduce((sum, width) => sum + width, 0);
  // Rounding four columns can add a pixel or two. Take it back from the widest column that still
  // has room above its floor, preserving the <=720 guarantee.
  while (roundedTotal > 720) {
    let candidate = -1;
    for (let index = 0; index < rounded.length; index++) {
      if (rounded[index] <= floors[index]) continue;
      if (candidate < 0 || rounded[index] > rounded[candidate]) candidate = index;
    }
    if (candidate < 0) break;
    rounded[candidate]--;
    roundedTotal--;
  }
  return rounded;
}

export function analyzeTableMetrics(headers: string[], rows: string[][], hasSpans: boolean): TableMetrics {
  const rowCount = rows.length;
  let colCount = headers.length;
  for (const row of rows) {
    if (row.length > colCount) colCount = row.length;
  }
  const colMaxWeights = Array<number>(colCount).fill(0);
  let totalRowWeight = 0;
  let maxCellWeight = 0;

  for (const row of rows) {
    let rowWeight = 0;
    for (let col = 0; col < colCount; col++) {
      const weight = tableTextWeight(row[col] ?? '');
      rowWeight += weight;
      if (weight > colMaxWeights[col]) colMaxWeights[col] = weight;
      if (weight > maxCellWeight) maxCellWeight = weight;
    }
    totalRowWeight += rowWeight;
  }

  const colMinWidthsPx = fitDesktopWidths(Array.from({ length: colCount }, (_, col) => {
    const headerPx = headerWidthPx(tableTextWeight(headers[col] ?? ''));
    const cellPx = cellWidthPx(colMaxWeights[col]);
    return Math.round(Math.max(headerPx, cellPx));
  }));
  const widthSum = colMinWidthsPx.reduce((sum, width) => sum + width, 0);

  let tableMinWidthPx: number | null = null;
  if (colCount >= 4) tableMinWidthPx = Math.max(widthSum, 520);
  else if (widthSum > 340) tableMinWidthPx = widthSum;

  const avgRowWeight = rowCount > 0 ? totalRowWeight / rowCount : 0;
  const defaultCardOnMobile = !hasSpans
    && colCount >= 3
    && rowCount >= 1
    && (maxCellWeight >= 90 || avgRowWeight >= 180);
  const showMobileToggle = !hasSpans
    && colCount >= 2
    && rowCount >= 1
    && (defaultCardOnMobile || (tableMinWidthPx !== null && tableMinWidthPx > 360));

  return {
    colCount,
    rowCount,
    colMaxWeights,
    maxCellWeight,
    avgRowWeight,
    colMinWidthsPx,
    tableMinWidthPx,
    defaultCardOnMobile,
    showMobileToggle,
  };
}
