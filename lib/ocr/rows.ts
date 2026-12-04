// lib/ocr/rows.ts: recognised text boxes → receipt lines (#66).
//
// The detector finds text *boxes*, not lines: a receipt row is usually two or more boxes (the
// name on the left, the price on the right) with a wide gap between them. This rebuilds rows
// the way the #29 evaluation did:
//
//   1. Deskew: rotate every box centre by minus the median box angle, so a tilted photo's
//      rows become horizontal.
//   2. Group: walk the boxes top to bottom; a box joins the current row if its centre is
//      within `tolerance` × the median box height of the row's mean centre, else it starts a
//      new row. 0.55 keeps a price printed half a line below its name on the name's row
//      without pulling in the next row.
//   3. Order each row left to right and join with a space.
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

export function buildRows(boxes: readonly TextBox[], tolerance = ROW_TOLERANCE): OcrLine[] {
  const kept = boxes.filter((b) => b.text.trim() !== "");
  if (kept.length === 0) return [];

  const angle = median(kept.map((b) => boxAngle(b.box)));
  const cos = Math.cos(-angle);
  const sin = Math.sin(-angle);
  const limit = tolerance * median(kept.map((b) => boxHeight(b.box)));

  const placed = kept
    .map((b) => {
      const c = centre(b.box);
      return { b, x: c.x * cos - c.y * sin, y: c.x * sin + c.y * cos };
    })
    .sort((p, q) => p.y - q.y || p.x - q.x);

  const rows: { sumY: number; members: typeof placed }[] = [];
  for (const p of placed) {
    const row = rows[rows.length - 1];
    if (row && Math.abs(p.y - row.sumY / row.members.length) <= limit) {
      row.members.push(p);
      row.sumY += p.y;
    } else {
      rows.push({ sumY: p.y, members: [p] });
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
