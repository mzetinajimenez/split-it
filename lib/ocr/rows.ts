// lib/ocr/rows.ts: recognised text boxes → receipt lines (#66).
//
// The detector finds text *boxes*, not lines: a receipt row is usually two or more boxes (the
// name on the left, the price on the right) with a wide gap between them. Rebuilding rows:
//
//   1. Deskew: rotate every box by minus the median box angle, so a tilted photo's rows
//      become horizontal.
//   2. Rows from the left column: boxes whose centre is left of the text's horizontal middle
//      (names, quantities, labels) are grouped top to bottom; a box joins the current row if
//      its centre is within ROW_TOLERANCE × the median box height of the row's mean centre.
//   3. Right-column boxes (prices) are then assigned top to bottom to the row they overlap
//      vertically the most, the upper row on a tie, and never a row more than one median
//      box height away (then they start a row of their own). Each assignment is corrected
//      by the drift seen on the price above it, so a price column that sags progressively
//      lower than its names (a curved strip) keeps following its rows instead of sliding
//      onto the next one, and a lone total halfway between two rows stays with the upper.
//   4. Order each row left to right and join with a space.
//
// Pure: no DOM, no randomness.

import { parseReceipt } from "@/lib/receipt/parse";
import type { ParsedReceipt } from "@/lib/types";
import type { OcrLine, Point, Quad, TextBox } from "@/lib/ocr/types";

export const ROW_TOLERANCE = 0.55;

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

const centre = (q: Quad): Point => ({
  x: (q[0].x + q[1].x + q[2].x + q[3].x) / 4,
  y: (q[0].y + q[1].y + q[2].y + q[3].y) / 4,
});

/** Angle of the box's top edge, radians (positive = sloping down to the right). */
export const boxAngle = (q: Quad): number => Math.atan2(q[1].y - q[0].y, q[1].x - q[0].x);

/** Left-edge length: the box's text height. */
export const boxHeight = (q: Quad): number => Math.hypot(q[3].x - q[0].x, q[3].y - q[0].y);

interface Placed {
  b: TextBox;
  /** Deskewed centre. */
  x: number;
  y: number;
  /** Half the box's height. */
  half: number;
}

interface Row {
  /** Mean deskewed centre of the row's left-column boxes (or its first box). */
  y: number;
  half: number;
  members: Placed[];
}

const overlap = (a0: number, a1: number, b0: number, b1: number) => Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));

export function buildRows(boxes: readonly TextBox[], tolerance = ROW_TOLERANCE): OcrLine[] {
  const kept = boxes.filter((b) => b.text.trim() !== "");
  if (kept.length === 0) return [];

  const angle = median(kept.map((b) => boxAngle(b.box)));
  const cos = Math.cos(-angle);
  const sin = Math.sin(-angle);
  const lineHeight = median(kept.map((b) => boxHeight(b.box)));

  const placed: Placed[] = kept
    .map((b) => {
      const c = centre(b.box);
      return { b, x: c.x * cos - c.y * sin, y: c.x * sin + c.y * cos, half: boxHeight(b.box) / 2 };
    })
    .sort((p, q) => p.y - q.y || p.x - q.x);

  const midX = (Math.min(...placed.map((p) => p.x)) + Math.max(...placed.map((p) => p.x))) / 2;
  const left = placed.filter((p) => p.x <= midX);
  const right = placed.filter((p) => p.x > midX);

  // 2. Rows from the left column, by centre distance.
  const rows: Row[] = [];
  for (const p of left) {
    const row = rows[rows.length - 1];
    if (row && Math.abs(p.y - row.y) <= tolerance * lineHeight) {
      row.members.push(p);
      row.y += (p.y - row.y) / row.members.length;
      row.half = Math.max(row.half, p.half);
    } else {
      rows.push({ y: p.y, half: p.half, members: [p] });
    }
  }

  // 3. Right-column boxes: most vertical overlap, upper on a tie, within one line height,
  //    corrected by the drift of the last assigned right-column box.
  let drift = 0;
  for (const p of right) {
    const y = p.y - drift;
    let best: Row | null = null;
    let bestOverlap = -1;
    for (const row of rows) {
      if (Math.abs(row.y - y) > lineHeight) continue;
      const o = overlap(y - p.half, y + p.half, row.y - row.half, row.y + row.half);
      // Rows are kept top to bottom, so a strict ">" keeps the upper row on a tie.
      if (o > bestOverlap + 1e-6) {
        best = row;
        bestOverlap = o;
      }
    }
    if (best) {
      best.members.push(p);
      drift = p.y - best.y;
    } else {
      const row: Row = { y, half: p.half, members: [p] };
      const at = rows.findIndex((r) => r.y > y);
      rows.splice(at === -1 ? rows.length : at, 0, row);
    }
  }

  return rows.map(({ members }) => {
    members.sort((p, q) => p.x - q.x);
    return {
      text: members.map((m) => m.b.text.trim()).join(" "),
      score: Math.min(...members.map((m) => m.b.score)),
    };
  });
}

/** Scores below this make a line's drafts `confidence: "low"` (they still need review). */
export const LOW_SCORE = 0.9;

/**
 * Rebuilt lines → the same ParsedReceipt the paste sheet produces. Line i of the joined text
 * is `lines[i]`, so a draft's 1-based `line` finds its score; a low score marks it low.
 */
export function parseScannedLines(
  lines: readonly OcrLine[],
  opts: { minorDigits?: number } = {},
  lowScore = LOW_SCORE,
): ParsedReceipt {
  const parsed = parseReceipt(lines.map((l) => l.text).join("\n"), opts);
  return {
    ...parsed,
    items: parsed.items.map((item) => {
      const score = lines[item.line - 1]?.score ?? 0;
      return score < lowScore ? { ...item, confidence: "low" as const } : item;
    }),
  };
}
