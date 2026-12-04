import { describe, expect, it } from "vitest";
import { boxAngle, boxHeight, buildRows, LOW_SCORE, parseScannedLines } from "@/lib/ocr/rows";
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

  it("follows a price column that drifts lower down the receipt, ending a full row off", () => {
    // A curved strip: each price sags a little more than the one above; the last sits a
    // whole row (40 px) below its name, level with where a next row would be.
    const names = ["Pancakes", "Waffles", "Bacon", "Eggs", "Toast", "Juice", "Coffee", "Tea"];
    const boxes = names.flatMap((name, i) => [
      tb(name, box(20, 100 + i * 40, name.length * 15, 30)),
      tb(`${i + 1}.00`, box(400, 100 + i * 40 + (40 * i) / (names.length - 1), 70, 30)),
    ]);
    expect(texts(buildRows(boxes))).toEqual(names.map((n, i) => `${n} ${i + 1}.00`));
  });

  it("keeps a lone total on its own row, not glued to footer text, on a sagging strip", () => {
    const sag = [0, 6, 12, 18];
    const items = ["Soup", "Salad", "Bread", "Pie"].flatMap((name, i) => [
      tb(name, box(20, 100 + i * 40, 60, 30)),
      tb(`${i + 2}.00`, box(400, 100 + i * 40 + sag[i], 70, 30)),
    ]);
    const boxes = [
      ...items,
      tb("Total", box(20, 260, 75, 30)),
      // Closer to the footer's centre than to "Total"'s, but the column above has been
      // sagging by ~6 px a row: corrected, it belongs to "Total".
      tb("14.00", box(400, 286, 70, 30)),
      tb("Thank you", box(20, 300, 135, 30)),
    ];
    expect(texts(buildRows(boxes))).toEqual([
      "Soup 2.00",
      "Salad 3.00",
      "Bread 4.00",
      "Pie 5.00",
      "Total 14.00",
      "Thank you",
    ]);
  });

  it("gives a price exactly halfway between two rows to the upper row", () => {
    const lines = buildRows([
      tb("Total", box(20, 100, 75, 30)),
      tb("9.00", box(400, 120, 60, 30)),
      tb("Thank you", box(20, 140, 135, 30)),
    ]);
    expect(texts(lines)).toEqual(["Total 9.00", "Thank you"]);
  });

  it("never joins a price to a row more than one line height away", () => {
    const lines = buildRows([
      tb("Total", box(20, 100, 75, 30)),
      tb("9.00", box(400, 135, 60, 30)),
    ]);
    expect(texts(lines)).toEqual(["Total", "9.00"]);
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
