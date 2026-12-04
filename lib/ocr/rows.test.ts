import { describe, expect, it, vi } from "vitest";
import {
  boxAngle,
  boxHeight,
  buildColumnRows,
  buildRows,
  LOW_SCORE,
  parseScannedBoxes,
  parseScannedLines,
  pickScannedReceipt,
  reconciles,
} from "@/lib/ocr/rows";
import type { OcrLine, Quad, TextBox } from "@/lib/ocr/types";

/** An axis-aligned box from its left x, centre y, width and height, rotated by `deg` about (0,0). */
function box(x: number, cy: number, w: number, h: number, deg = 0): Quad {
  const r = (deg * Math.PI) / 180;
  const rot = (px: number, py: number) => ({
    x: px * Math.cos(r) - py * Math.sin(r),
    y: px * Math.sin(r) + py * Math.cos(r),
  });
  return [rot(x, cy - h / 2), rot(x + w, cy - h / 2), rot(x + w, cy + h / 2), rot(x, cy + h / 2)];
}

const tb = (text: string, b: Quad, score = 0.99): TextBox => ({ box: b, text, score });

/**
 * Name boxes at x=20, price boxes at x=400, one row every 40 px, 30 px tall. `priceOffset`
 * moves every price down (or up); half a line is half the 30 px text height.
 */
function receipt(deg = 0, priceOffset = 0): TextBox[] {
  const rows: [string, string][] = [
    ["Pancakes", "8.50"],
    ["Hash Browns", "4.25"],
    ["Orange Juice", "3.75"],
    ["Total", "16.50"],
  ];
  return rows.flatMap(([name, price], i) => [
    tb(name, box(20, 100 + i * 40, name.length * 15, 30, deg)),
    tb(price, box(400, 100 + i * 40 + priceOffset, 70, 30, deg)),
  ]);
}

const texts = (lines: OcrLine[]) => lines.map((l) => l.text);
const expected = ["Pancakes 8.50", "Hash Browns 4.25", "Orange Juice 3.75", "Total 16.50"];

describe("buildRows", () => {
  it("joins a straight receipt's name and price boxes into rows, top to bottom", () => {
    expect(texts(buildRows(receipt()))).toEqual(expected);
  });

  it("is independent of the order boxes arrive in", () => {
    expect(texts(buildRows([...receipt()].reverse()))).toEqual(expected);
  });

  it.each([-6, -3, 3, 6])("deskews a receipt tilted %d°", (deg) => {
    // At 6°, a price 380 px right of its name sits ~40 px (a whole row) lower: without the
    // deskew it would land on the next row.
    expect(texts(buildRows(receipt(deg)))).toEqual(expected);
  });

  it("keeps a price printed half a line below its name on the name's row", () => {
    expect(texts(buildRows(receipt(0, 15)))).toEqual(expected);
  });

  it("keeps a price printed half a line above its name on the name's row", () => {
    expect(texts(buildRows(receipt(0, -15)))).toEqual(expected);
  });

  it("handles a tilted photo with a half-line price offset together", () => {
    expect(texts(buildRows(receipt(4, 15)))).toEqual(expected);
  });

  it("orders a row's boxes left to right", () => {
    const lines = buildRows([
      tb("12.00", box(400, 50, 70, 30)),
      tb("Burger", box(20, 50, 90, 30)),
      tb("2", box(5, 50, 10, 30)),
    ]);
    expect(texts(lines)).toEqual(["2 Burger 12.00"]);
  });

  it("scores a row by its least confident box", () => {
    const lines = buildRows([tb("Soup", box(20, 50, 60, 30), 0.97), tb("6.5O", box(400, 50, 70, 30), 0.71)]);
    expect(lines).toEqual([{ text: "Soup 6.5O", score: 0.71 }]);
  });

  it("drops empty boxes and returns nothing for no boxes", () => {
    expect(buildRows([])).toEqual([]);
    expect(buildRows([tb("  ", box(0, 0, 10, 10))])).toEqual([]);
  });

  it("measures box angle and height", () => {
    expect(boxAngle(box(0, 0, 100, 20))).toBeCloseTo(0);
    expect(boxAngle(box(0, 0, 100, 20, 10))).toBeCloseTo((10 * Math.PI) / 180);
    expect(boxHeight(box(0, 0, 100, 20, 10))).toBeCloseTo(20);
  });
});

describe("parseScannedLines", () => {
  const lines: OcrLine[] = [
    { text: "THE DINER", score: 0.95 },
    { text: "Pancakes 8.50", score: 0.99 },
    { text: "Hash Browns 4.2S", score: 0.62 },
    { text: "Coffee 3.00", score: LOW_SCORE },
    { text: "Total 15.70", score: 0.99 },
  ];

  it("parses the rebuilt lines exactly as paste would", () => {
    const parsed = parseScannedLines(lines, { minorDigits: 2 });
    expect(parsed.items.map((i) => [i.name, i.priceCents])).toContainEqual(["Pancakes", 850]);
    expect(parsed.items.map((i) => [i.name, i.priceCents])).toContainEqual(["Coffee", 300]);
    expect(parsed.totals.totalCents).toBe(1570);
  });

  it("marks drafts from low-score lines low, and leaves the rest alone", () => {
    const parsed = parseScannedLines(
      [
        { text: "Pancakes 8.50", score: 0.99 },
        { text: "Toast 2.00", score: 0.8 },
      ],
      { minorDigits: 2 },
    );
    expect(parsed.items.map((i) => [i.name, i.confidence])).toEqual([
      ["Pancakes", "high"],
      ["Toast", "low"],
    ]);
  });

  it("never upgrades a draft the parser already marked low", () => {
    // A quantity above 50 is flagged low by the parser itself.
    const parsed = parseScannedLines([{ text: "99 Napkins 1.00", score: 0.99 }], { minorDigits: 2 });
    expect(parsed.items[0]?.confidence).toBe("low");
  });
});

// ---------------------------------------------------------------------------------------
// #71: the column-aware grouping, picked by reconciliation. Synthetic layouts only.

const priced = (p: ReturnType<typeof parseScannedLines>) => p.items.map((i) => [i.name, i.priceCents]);

/**
 * A curled strip: names one row every 40 px, each price sagging a little more than the one
 * above, the last (the subtotal's) a whole row below its name.
 */
function saggingReceipt(): TextBox[] {
  const names = ["Pancakes", "Waffles", "Bacon", "Eggs", "Toast", "Juice", "Coffee", "Tea", "Subtotal"];
  const prices = ["1.00", "2.00", "3.00", "4.00", "5.00", "6.00", "7.00", "8.00", "36.00"];
  return names.flatMap((name, i) => [
    tb(name, box(20, 100 + i * 40, name.length * 15, 30)),
    tb(prices[i], box(400, 100 + i * 40 + (40 * i) / (names.length - 1), 70, 30)),
  ]);
}

/**
 * Failure mode 1: a mark on the left edge of the first row only, long names, one row every
 * 30 px. The names' centres fall right of the text's middle, so the column-aware grouping
 * treats them as the price column and its drift correction stacks them onto one row.
 * `subtotal` is what's printed; 35.00 is one item more than the boxes read (a dropped box).
 */
function markedReceipt(subtotal = "35.00"): TextBox[] {
  const rows: [string, string][] = [
    ["Grilled Chicken Sandwich", "12.00"],
    ["Caesar Salad With Croutons", "9.00"],
    ["Sparkling Mineral Water", "4.00"],
    ["Chocolate Lava Cake Slice", "7.00"],
    ["Subtotal", subtotal],
  ];
  return [
    tb("*", box(5, 100, 10, 30)),
    ...rows.flatMap(([name, price], i) => [
      tb(name, box(40, 100 + i * 30, name.length * 15, 30)),
      tb(price, box(420, 100 + i * 30, 70, 30)),
    ]),
  ];
}

/**
 * Failure mode 2: a tall header just above the first item, and every price printed 16 px
 * above its name (within the default's half-line tolerance). The first price overlaps the
 * header more than its own row, so the column-aware grouping hangs it on the header and its
 * drift correction moves every price after it up a row too. A printed subtotal of 13.00 is
 * one dollar off what the boxes read (a misread digit).
 */
function highPriceReceipt(subtotal = "13.00"): TextBox[] {
  const rows: [string, string][] = [
    ["Soup", "2.00"],
    ["Salad", "3.00"],
    ["Bread", "4.00"],
    ["Pie", "5.00"],
    ["Subtotal", subtotal],
  ];
  return [
    tb("THE DINER", box(20, 66, 135, 40)),
    ...rows.flatMap(([name, price], i) => [
      tb(name, box(20, 100 + i * 40, name.length * 15, 30)),
      tb(price, box(400, 100 + i * 40 - 16, 70, 30)),
    ]),
  ];
}

const opts = { minorDigits: 2 };

describe("buildColumnRows", () => {
  it("reads a straight receipt like buildRows", () => {
    expect(texts(buildColumnRows(receipt()))).toEqual(expected);
    expect(buildColumnRows([])).toEqual([]);
  });

  it("follows a price column that sags a whole row by the end of the strip", () => {
    expect(texts(buildColumnRows(saggingReceipt()))).toEqual([
      "Pancakes 1.00",
      "Waffles 2.00",
      "Bacon 3.00",
      "Eggs 4.00",
      "Toast 5.00",
      "Juice 6.00",
      "Coffee 7.00",
      "Tea 8.00",
      "Subtotal 36.00",
    ]);
  });

  it("collapses names onto one row when only the first row has a left-edge mark (failure mode 1)", () => {
    expect(texts(buildColumnRows(markedReceipt()))[0]).toBe(
      "* Grilled Chicken Sandwich Caesar Salad With Croutons 12.00 9.00 4.00 7.00 35.00",
    );
  });

  it("shifts every price up a row when the first sits high (failure mode 2)", () => {
    expect(texts(buildColumnRows(highPriceReceipt())).slice(0, 2)).toEqual(["THE DINER 2.00", "Soup 3.00"]);
  });
});

describe("parseScannedBoxes: the default grouping, or the column-aware fallback", () => {
  it("the default grouping misreads a sagging column, and the fallback reconciles: use the fallback", () => {
    const boxes = saggingReceipt();
    expect(reconciles(parseScannedLines(buildRows(boxes), opts))).toBe(false);

    const parsed = parseScannedBoxes(boxes, opts);
    expect(reconciles(parsed)).toBe(true);
    expect(priced(parsed)).toEqual([
      ["Pancakes", 100],
      ["Waffles", 200],
      ["Bacon", 300],
      ["Eggs", 400],
      ["Toast", 500],
      ["Juice", 600],
      ["Coffee", 700],
      ["Tea", 800],
    ]);
    expect(parsed.check).toEqual({ itemsCents: 3600, subtotalCents: 3600 });
  });

  it.each([
    ["names collapse into one row", markedReceipt],
    ["prices shift up a row", highPriceReceipt],
  ])("keeps the default when the fallback doesn't reconcile either (%s)", (_, make) => {
    const boxes = make();
    const byDefault = parseScannedLines(buildRows(boxes), opts);
    const byColumn = parseScannedLines(buildColumnRows(boxes), opts);
    // Neither reconciles, and the two disagree: only the selection rule keeps the default.
    expect(reconciles(byDefault)).toBe(false);
    expect(reconciles(byColumn)).toBe(false);
    expect(priced(byColumn)).not.toEqual(priced(byDefault));

    expect(parseScannedBoxes(boxes, opts)).toEqual(byDefault);
  });

  it.each([
    ["a straight receipt", () => receipt()],
    ["failure mode 1 geometry, reconciling", () => markedReceipt("32.00")],
    ["failure mode 2 geometry, reconciling", () => highPriceReceipt("14.00")],
  ])("never runs the fallback when the default already reconciles (%s)", (_, make) => {
    const boxes = make();
    const fallback = vi.fn(() => buildColumnRows(boxes));
    const parsed = pickScannedReceipt(buildRows(boxes), fallback, opts);
    expect(reconciles(parsed)).toBe(true);
    expect(fallback).not.toHaveBeenCalled();
    expect(parsed).toEqual(parseScannedLines(buildRows(boxes), opts));
    expect(parseScannedBoxes(boxes, opts)).toEqual(parsed);
  });

  it("keeps the default when nothing printed can be checked against", () => {
    const boxes = [tb("Soup", box(20, 100, 60, 30)), tb("4.00", box(400, 100, 70, 30))];
    const fallback = vi.fn(() => buildColumnRows(boxes));
    const parsed = pickScannedReceipt(buildRows(boxes), fallback, opts);
    expect(parsed.check).toBeUndefined();
    expect(fallback).toHaveBeenCalledOnce();
    expect(parsed).toEqual(parseScannedLines(buildRows(boxes), opts));
  });

  it("marks the fallback's low-score lines low, as for the default", () => {
    const boxes = saggingReceipt().map((b) => (b.text === "Toast" ? { ...b, score: 0.5 } : b));
    const parsed = parseScannedBoxes(boxes, opts);
    expect(parsed.items.find((i) => i.name === "Toast")?.confidence).toBe("low");
    expect(parsed.items.find((i) => i.name === "Juice")?.confidence).toBe("high");
  });
});
