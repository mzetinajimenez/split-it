import { describe, expect, it } from "vitest";
import { MAX_CENTS } from "@/lib/money";
import type { DraftItem, ParsedReceipt } from "@/lib/types";
import { parseReceipt } from "./parse";

/** mulberry32: tiny seeded PRNG (hand-rolled so the fuzz test needs no dependency). */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Base seed for every randomized test. Nightly CI sets PROPERTY_SEED to a random integer to
 * explore new cases; locally and on PRs it falls back to a fixed default, so runs are
 * reproducible. A failure message names the seed: re-run with `PROPERTY_SEED=<n> npm test`.
 */
const DEFAULT_SEED = 20261125;
const BASE_SEED = (() => {
  const raw = process.env.PROPERTY_SEED?.trim();
  const n = raw ? Number(raw) : Number.NaN;
  return Number.isSafeInteger(n) ? n : DEFAULT_SEED;
})();

/** A seeded randomized test: each gets its own stream (BASE_SEED + offset), and failures print the seed. */
function property(name: string, offset: number, body: (rand: () => number, seed: number) => void) {
  it(name, () => {
    const seed = (BASE_SEED + offset) >>> 0;
    try {
      body(mulberry32(seed), seed);
    } catch (err) {
      if (err instanceof Error) {
        err.message = `${err.message}\n  ↳ seeded property failed: reproduce with PROPERTY_SEED=${BASE_SEED} (stream seed ${seed})`;
      }
      throw err;
    }
  });
}

/** Parse a single line and return its one item, or null (asserting nothing else became an item). */
function item(line: string, minorDigits?: number): Omit<DraftItem, "line"> | null {
  const r = parseReceipt(line, minorDigits === undefined ? undefined : { minorDigits });
  expect(r.items.length).toBeLessThanOrEqual(1);
  if (r.items.length === 0) return null;
  const { line: _line, ...rest } = r.items[0];
  void _line;
  return rest;
}

function reasonOf(line: string, minorDigits?: number) {
  const r = parseReceipt(line, minorDigits === undefined ? undefined : { minorDigits });
  return r.ignored[0]?.reason ?? null;
}

describe("parseReceipt: price token", () => {
  it.each([
    ["Burger 12.00", 1200],
    ["Burger $12.00", 1200],
    ["Burger $ 12.00", 1200],
    ["Burger €12.00", 1200],
    ["Burger £12.00", 1200],
    ["Burger 12.00€", 1200],
    ["Platter 1,234.50", 123450],
    ["Platter $1,234,567.89", 123456789 > MAX_CENTS ? null : 123456789],
    ["Burger 12.00 T", 1200],
    ["Burger 12.00 F", 1200],
    ["Burger 12.00 USD", 1200],
    ["Burger\t12.00", 1200],
    ["Burger.....12.00", 1200],
    ["Burger 0.00", 0],
  ])("%j → %s", (line, cents) => {
    expect(item(line)?.priceCents ?? null).toBe(cents);
  });

  it.each([
    ["Happy hour -3.00", -300],
    ["Happy hour -$3.00", -300],
    ["Happy hour $-3.00", -300],
    ["Coupon 3.00-", -300],
  ])("a minus sign makes a negative line: %j → %s", (line, cents) => {
    expect(item(line)?.priceCents).toBe(cents);
  });

  it.each([
    "Burger 12", // USD needs the minor digits
    "Burger 12.5",
    "Burger 12.505",
    "Burger 12,50", // decimal comma: out of scope, a seam for later
    "Burger 1,23.00", // malformed grouping
    "Burger --3.00",
    "Burger12.00", // glued to the name: not a token
    "Burger 7.5O", // OCR letter O
  ])("%j has no price", (line) => {
    expect(item(line)).toBeNull();
    expect(reasonOf(line)).toBe("no_price");
  });

  it("reads 0 minor digits (JPY): integers, ¥, thousands, 円", () => {
    expect(item("Ramen 980", 0)?.priceCents).toBe(980);
    expect(item("Ramen ¥1,280", 0)?.priceCents).toBe(1280);
    expect(item("ラーメン 980円", 0)?.priceCents).toBe(980);
    expect(item("Ramen ¥980 JPY", 0)?.priceCents).toBe(980);
    expect(item("Ramen 9.80", 0)).toBeNull();
  });

  it("reads 3 minor digits (KWD)", () => {
    expect(item("Machboos 2.750", 3)?.priceCents).toBe(2750);
    expect(item("Machboos 2.75", 3)).toBeNull();
  });

  it("falls back to 2 minor digits for an unsupported count", () => {
    for (const minorDigits of [1, -1, 2.5, Number.NaN, 99]) {
      expect(item("Burger 12.00", minorDigits)?.priceCents).toBe(1200);
    }
  });

  it("rejects an amount above MAX_CENTS", () => {
    expect(item("Yacht 1,000,000.00")).toBeNull();
  });
});

describe("parseReceipt: quantity forms", () => {
  it.each([
    ["2 x Burger 24.00", "Burger", 2, 2400],
    ["2 X Burger 24.00", "Burger", 2, 2400],
    ["2 × Burger 24.00", "Burger", 2, 2400],
    ["2x Burger 24.00", "Burger", 2, 2400],
    ["2xBurger 24.00", "Burger", 2, 2400],
    ["2 Burger 24.00", "Burger", 2, 2400],
    ["Burger x2 24.00", "Burger", 2, 2400],
    ["Burger x 2 24.00", "Burger", 2, 2400],
    ["Burger (2) 24.00", "Burger", 2, 2400],
    ["Burger 2 @ 6.00  12.00", "Burger", 2, 1200], // the line total wins
    ["Burger 2 @ 6.00  13.00", "Burger", 2, 1300], // even when it disagrees
    ["2 @ 6.00 Burger 12.00", "Burger", 2, 1200],
    ["Burger 2 @ $6.00 ea 12.00", "Burger", 2, 1200],
    ["Burger 2 @ 6.00", "Burger", 2, 1200], // no total: qty × unit
    ["Burger 3@4.50", "Burger", 3, 1350],
    ["Burger 24.00", "Burger", 1, 2400],
  ])("%j → %s × %s = %s", (line, name, quantity, priceCents) => {
    expect(item(line)).toEqual({ name, quantity, priceCents, confidence: "high" });
  });

  it("does not read 0 as a quantity", () => {
    expect(item("0 x Burger 24.00")).toMatchObject({ name: "0 x Burger", quantity: 1 });
  });

  it("qty × unit that overflows MAX_CENTS is noise, not an item", () => {
    expect(item("Gold 999 @ 999,999.00")).toBeNull();
    expect(reasonOf("Gold 999 @ 999,999.00")).toBe("noise");
  });
});

describe("parseReceipt: keyword lines fill totals", () => {
  it.each([
    ["Subtotal 45.00", "subtotalCents"],
    ["SUB-TOTAL 45.00", "subtotalCents"],
    ["Sub Total 45.00", "subtotalCents"],
    ["Tax 3.71", "taxCents"],
    ["Sales Tax 8.875% 3.71", "taxCents"],
    ["Taxes & Fees 3.71", "taxCents"],
    ["VAT 20% 3.71", "taxCents"],
    ["GST 3.71", "taxCents"],
    ["HST 13% 3.71", "taxCents"],
    ["Tip 9.00", "tipCents"],
    ["Gratuity 18% 9.00", "tipCents"],
    ["Total 57.71", "totalCents"],
    ["GRAND TOTAL 57.71", "totalCents"],
    ["Amount Due 57.71", "totalCents"],
    ["Balance Due: $57.71", "totalCents"],
    ["T0TAL 57.71", "totalCents"], // OCR zero-for-O
    ["Total incl. tax 57.71", "totalCents"], // a qualified keyword doesn't count
    ["Pre-tax total 45.00", "totalCents"],
    ["Total tax 3.71", "taxCents"], // otherwise the last keyword wins
  ] as const)("%j → %s", (line, key) => {
    const r = parseReceipt(line);
    expect(r.items).toEqual([]);
    expect(Object.keys(r.totals)).toEqual([key]);
    expect(r.ignored).toEqual([{ line: 1, text: line, reason: "total" }]);
  });

  it("the first printed value wins; later ones are still ignored as total", () => {
    const r = parseReceipt("Total 10.00\nTotal 99.00");
    expect(r.totals).toEqual({ totalCents: 1000 });
    expect(r.ignored.map((i) => i.reason)).toEqual(["total", "total"]);
  });

  it("a keyword line without a price is no_price, and a wrapped price never attaches to it", () => {
    const r = parseReceipt("TOTAL\n57.71");
    expect(r.totals).toEqual({});
    expect(r.items).toEqual([]);
    expect(r.ignored.map((i) => i.reason)).toEqual(["no_price", "noise"]);
  });

  it("a negative keyword amount is not taken as a total", () => {
    expect(parseReceipt("Tax -1.00").totals).toEqual({});
  });
});

describe("parseReceipt: payment and noise", () => {
  it.each([
    "VISA ****1234 57.71",
    "Mastercard 57.71",
    "AMEX 57.71",
    "Cash 60.00",
    "Change 2.29",
    "Card 57.71",
    "Auth #123456",
    "Approval 00412A",
    "Tender 60.00",
    "DEBIT TEND 57.71",
  ])("%j is payment", (line) => {
    expect(reasonOf(line)).toBe("payment");
    expect(parseReceipt(line).items).toEqual([]);
  });

  it.each([
    "11/25/26",
    "11/25/2026",
    "2026-11-25",
    "7:42",
    "7:42 PM",
    "19:42:07",
    "11/25/26 7:42 PM",
    "(555) 123-4567",
    "555-123-4567",
    "Tel 555.123.4567",
    "THE COPPER KETTLE",
    "Table 14",
  ])("%j produces no item (USD and JPY)", (line) => {
    expect(parseReceipt(line).items).toEqual([]);
    expect(parseReceipt(line, { minorDigits: 0 }).items).toEqual([]);
  });

  it.each(["12.00", ". 4.00", "--- 4.00", "18% 31.68 20% 35.20"])("%j has no name: noise", (line) => {
    expect(item(line)).toBeNull();
    expect(reasonOf(line)).toBe("noise");
  });

  it("blank lines are skipped and line numbers stay 1-based", () => {
    const r = parseReceipt("\n\nBurger 12.00\r\n   \r\nFries 4.00\rHeader");
    expect(r.items.map((i) => [i.line, i.name])).toEqual([
      [3, "Burger"],
      [5, "Fries"],
    ]);
    expect(r.ignored).toEqual([{ line: 6, text: "Header", reason: "no_price" }]);
  });

  it("an absurdly long line is noise", () => {
    expect(reasonOf(`${"a".repeat(400)} 12.00`)).toBe("noise");
  });
});

describe("parseReceipt: names", () => {
  it.each([
    ["  Steak   Frites   29.00", "Steak Frites"],
    ["Burger ......... 12.00", "Burger"],
    ["Burger … 12.00", "Burger"],
    ["| Margherita Pizza ~ 16.50", "Margherita Pizza"],
    ["* Fries: 4.00", "Fries"],
    ["MILK 2% GAL 007874235187 F 3.48", "MILK 2% GAL"],
    ["Fries (large) 4.00", "Fries (large)"],
    ["Coffee box (serves 10) 2 @ 24.00 48.00", "Coffee box (serves 10)"],
  ])("%j → %j", (line, name) => {
    expect(item(line)?.name).toBe(name);
  });
});

describe("parseReceipt: confidence", () => {
  it("is low for a name under 2 letters", () => {
    expect(item("A 1.00")?.confidence).toBe("low");
    expect(item("A1 1.00")?.confidence).toBe("low");
    expect(item("AB 1.00")?.confidence).toBe("high");
  });

  it("is low for a quantity over 50", () => {
    expect(item("51 x Wings 51.00")).toMatchObject({ quantity: 51, confidence: "low" });
    expect(item("50 x Wings 50.00")).toMatchObject({ quantity: 50, confidence: "high" });
  });

  it("is low when the line looks like a date or a time", () => {
    expect(item("Pickup 11/25/26 12.00")?.confidence).toBe("low");
    expect(item("Order ready 7:42 12.00")?.confidence).toBe("low");
  });
});

describe("parseReceipt: OCR wrapped price (#65)", () => {
  it("a name-only line followed by a price-only line is one item", () => {
    const r = parseReceipt("Calzone\n            14.25");
    expect(r.items).toEqual([{ name: "Calzone", quantity: 1, priceCents: 1425, line: 1, confidence: "high" }]);
    // The merged price line stays accounted for.
    expect(r.ignored).toEqual([{ line: 2, text: "14.25", reason: "noise" }]);
  });

  it("reads quantity forms on the name line, and skips blank lines between", () => {
    expect(parseReceipt("2 x Garlic Knots\n\n$9.00").items).toMatchObject([{ name: "Garlic Knots", quantity: 2, priceCents: 900 }]);
    expect(parseReceipt("Wings 3 @\n4.50").items).toMatchObject([{ name: "Wings", quantity: 3, priceCents: 1350 }]);
  });

  it("only the name right above takes the price", () => {
    const r = parseReceipt("PIER SIX GRILL\nHarbor Plate\n18.00");
    expect(r.items).toMatchObject([{ name: "Harbor Plate", line: 2, priceCents: 1800 }]);
    expect(r.ignored[0]).toEqual({ line: 1, text: "PIER SIX GRILL", reason: "no_price" });
  });

  it.each(["Subtotal", "TAX", "Tip", "Total", "Amount due", "Tota1", "Subtota]", "lax", "rip"])(
    "never attaches a price to the totals line %j",
    (label) => {
      const r = parseReceipt(`Burger 12.00\n${label}\n12.00`);
      expect(r.items).toHaveLength(1);
      expect(r.items[0].name).toBe("Burger");
      expect(r.totals).toEqual({});
      expect(r.ignored.map((i) => i.reason)).toEqual(["no_price", "noise"]);
    },
  );

  it("does not attach across an item line, a date or a payment line", () => {
    expect(parseReceipt("Calzone\nFries 4.00\n14.25").items.map((i) => i.name)).toEqual(["Fries"]);
    expect(parseReceipt("11/28/26 7:15 PM\n14.25").items).toEqual([]);
    expect(parseReceipt("Visa\n14.25").items).toEqual([]);
  });
});

describe("parseReceipt: OCR column split (#65)", () => {
  it("zips N name lines with exactly N price lines, in order, all low", () => {
    const r = parseReceipt("11/28/26\nBeet Salad\n2 Flatbread\nLeek Soup\n14.00\n22.00\n9.50");
    expect(r.items).toEqual([
      { name: "Beet Salad", quantity: 1, priceCents: 1400, line: 2, confidence: "low" },
      { name: "Flatbread", quantity: 2, priceCents: 2200, line: 3, confidence: "low" },
      { name: "Leek Soup", quantity: 1, priceCents: 950, line: 4, confidence: "low" },
    ]);
    expect(r.ignored.map((i) => [i.line, i.reason])).toEqual([[1, "no_price"], [5, "noise"], [6, "noise"], [7, "noise"]]);
  });

  it("zips totals labels in the column into totals, not items", () => {
    const r = parseReceipt("Beet Salad\nLeek Soup\nSubtotal\nTax\nTotal\n14.00\n9.50\n23.50\n2.09\n25.59");
    expect(r.items.map((i) => [i.name, i.priceCents, i.confidence])).toEqual([["Beet Salad", 1400, "low"], ["Leek Soup", 950, "low"]]);
    expect(r.totals).toEqual({ subtotalCents: 2350, taxCents: 209, totalCents: 2559 });
    expect(r.check).toEqual({ itemsCents: 2350, subtotalCents: 2350 });
  });

  it.each([
    ["more names than prices", "Beet Salad\nLeek Soup\nPear Tart\n14.00\n9.50"],
    ["more prices than names", "Beet Salad\nLeek Soup\n14.00\n9.50\n6.00"],
  ])("does not zip unequal runs: %s", (_, text) => {
    const r = parseReceipt(text);
    expect(r.items).toEqual([]);
    expect(r.ignored.every((i) => i.reason === "no_price" || i.reason === "noise")).toBe(true);
  });

  it("does not zip a run of only totals labels", () => {
    const r = parseReceipt("Subtotal\nTotal\n10.00\n10.80");
    expect(r.items).toEqual([]);
    expect(r.totals).toEqual({});
  });

  it("does not zip equal runs that are off by a line (the subtotal doesn't reconcile)", () => {
    // A header read into the name column balances the tax read into the price column:
    // zipping would shift every price by one, and the subtotal would get the tax.
    const r = parseReceipt("MOSS CAFE\nOat Latte\nRye Toast\nSubtotal\n4.75\n6.25\n11.00\n0.98");
    expect(r.items).toEqual([]);
    expect(r.totals).toEqual({});
  });
});

describe("parseReceipt: OCR confusables in the price token (#65)", () => {
  it.each([
    ["Lobster Roll S75.00", "Lobster Roll", 7500],
    ["Lobster Roll s75.00", "Lobster Roll", 7500],
    ["Lobster Roll S75.00 T", "Lobster Roll", 7500],
    ["Clam Chowder 1O.50", "Clam Chowder", 1050],
    ["Clam Chowder 12.O5", "Clam Chowder", 1205],
    ["Clam Chowder 1oo.00", "Clam Chowder", 10000],
    ["Clam Chowder S1O.50", "Clam Chowder", 1050],
  ])("%j → %s = %s", (line, name, priceCents) => {
    expect(item(line)).toMatchObject({ name, priceCents });
  });

  it("never touches the name", () => {
    expect(item("SOS Sauce 2.00")?.name).toBe("SOS Sauce");
    expect(item("Side O Slaw S4.00")?.name).toBe("Side O Slaw");
    expect(item("Model S5 Combo 9.00")?.name).toBe("Model S5 Combo");
    expect(item("OSO 1O Shot S6.00")?.name).toBe("OSO 1O Shot");
    expect(parseReceipt("Salmon S\n4.00").items[0]?.name).toBe("Salmon S");
  });

  it.each([
    ["Ginger Chews 9.Z9", 929],
    ["Ginger Chews 1Z.50", 1250],
    ["Ginger Chews $2Z.00", 2200],
    ["Ginger Chews 9.Z9N", 929],
  ])("reads Z as 2 between digits: %j → %s", (line, priceCents) => {
    expect(item(line)).toMatchObject({ name: "Ginger Chews", priceCents });
  });

  it("never reads Z as 2 in a name, or outside digits", () => {
    expect(item("Z Bar 2.00")?.name).toBe("Z Bar");
    expect(item("Pizza 1Z 12.00")?.name).toBe("Pizza 1Z");
    expect(item("Pizza Z.50")).toBeNull();
  });

  it("only fixes O between digits", () => {
    expect(item("Burger 7.5O")).toBeNull();
    expect(item("Burger O.50")).toBeNull();
  });

  it("doesn't read S as $ on a 0-minor-digit bill", () => {
    expect(item("Ramen S980", 0)).toBeNull();
    expect(item("Ramen 1O80", 0)?.priceCents).toBe(1080);
  });
});

describe("parseReceipt: tax-flag letters after a price (#65)", () => {
  it.each([
    ["Oat Milk 64oz 4.29N", "Oat Milk 64oz", 429],
    ["Rye Crackers 3.99 T", "Rye Crackers", 399],
    ["Lemon Soap 12.50 F", "Lemon Soap", 1250],
    ["Paper Towels 2.00 B", "Paper Towels", 200],
    ["Paper Towels 2.00 NT", "Paper Towels", 200],
    ["Paper Towels $2.00 X", "Paper Towels", 200],
    ["Paper Towels 2.00b", "Paper Towels", 200],
  ])("%j → %j = %s, still an item", (line, name, priceCents) => {
    expect(item(line)).toEqual({ name, quantity: 1, priceCents, confidence: "high" });
  });

  it("a flagged price-only line still takes part in a wrapped price", () => {
    expect(parseReceipt("Oat Milk 64oz\n4.29N").items).toMatchObject([{ name: "Oat Milk 64oz", priceCents: 429 }]);
  });

  it("doesn't strip a leading letter from a name", () => {
    expect(item("N Oat Milk 4.29N")?.name).toBe("N Oat Milk");
    expect(item("B Vitamins 8.00 B")?.name).toBe("B Vitamins");
  });

  it("three letters are still an ISO code, and a flag alone doesn't make a JPY price", () => {
    expect(item("Burger 12.00 USD")?.priceCents).toBe(1200);
    expect(item("Burger 12.00 ABCD")).toBeNull();
    expect(parseReceipt("Gate 12 A", { minorDigits: 0 }).items).toEqual([]);
    expect(item("Ramen 980 N", 0)?.priceCents).toBe(980);
  });
});

describe("parseReceipt: OCR-mangled totals and tip lines (#65)", () => {
  it.each([
    ["Subtota] 45.00", "subtotalCents"],
    ["SUBTOTA1 45.00", "subtotalCents"],
    ["Tota1 57.71", "totalCents"],
    ["Tota) 57.71", "totalCents"],
    ["TOTAI 57.71", "totalCents"],
    ["lax 3.71", "taxCents"],
    ["Lax (8.875%) 3.71", "taxCents"],
    ["rip 9.00", "tipCents"],
    ["lip: 9.00", "tipCents"],
  ] as const)("%j → %s", (line, key) => {
    const r = parseReceipt(line);
    expect(r.items).toEqual([]);
    expect(Object.keys(r.totals)).toEqual([key]);
    expect(r.ignored).toEqual([{ line: 1, text: line, reason: "total" }]);
  });

  it("a look-alike word inside an item name stays an item", () => {
    expect(item("Lip Balm 3.00")?.name).toBe("Lip Balm");
    expect(item("Gravlax 14.00")?.name).toBe("Gravlax");
    expect(item("Short Rib 24.00")?.name).toBe("Short Rib");
    expect(item("Rip Tide IPA 8.00")?.name).toBe("Rip Tide IPA");
  });

  it.each([
    "18%: (Tip $35.64 Total $251.22)",
    "18%: (Tip $35.64 Total $251.22",
    "20% Tip 39.60 Total 255.18",
    "Suggested gratuity",
    "Suggested Tip: 18% $35.64",
  ])("the suggested-tip line %j is neither an item nor a total", (line) => {
    const r = parseReceipt(line);
    expect(r.items).toEqual([]);
    expect(r.totals).toEqual({});
    expect(r.ignored).toHaveLength(1);
    expect(["no_price", "noise"]).toContain(r.ignored[0].reason);
  });

  it("a real gratuity line is still the tip", () => {
    expect(parseReceipt("Gratuity 18% 9.00").totals).toEqual({ tipCents: 900 });
  });

  it("a price under a suggested-tip line doesn't attach to it", () => {
    expect(parseReceipt("18%: (Tip $35.64 Total $251.22)\n35.64").items).toEqual([]);
  });
});

describe("parseReceipt: totals labels with a misread first letter (#65)", () => {
  it.each([
    ["rotal $251.22", "totalCents"],
    ["fotal 251.22", "totalCents"],
    ["Iotal 251.22", "totalCents"],
    ["lOTAL 251.22", "totalCents"],
    ["Grand rotal 251.22", "totalCents"],
    ["Totals 251.22", "totalCents"],
    ["5ubtotal 230.00", "subtotalCents"],
    ["Subtofal 230.00", "subtotalCents"],
    ["Sub rotal 230.00", "subtotalCents"],
  ] as const)("%j → %s, not an item", (line, key) => {
    const r = parseReceipt(line);
    expect(r.items).toEqual([]);
    expect(Object.keys(r.totals)).toEqual([key]);
  });

  it.each(["Tonal Bowl 12.00", "Petal Tea 4.00", "Royal 9.00", "Coral 9.00", "Fatal 9.00", "Tofu 9.00"])(
    "%j is still an item",
    (line) => {
      expect(item(line)).not.toBeNull();
    },
  );

  it("tax and tip stay on their explicit lists", () => {
    expect(item("Wax 3.00")?.name).toBe("Wax");
    expect(item("Tap 3.00")?.name).toBe("Tap");
  });
});

describe("parseReceipt: after the total, and between subtotal and total (#65)", () => {
  it("priced lines after the first total are ignored, not items", () => {
    const r = parseReceipt("Burger 12.00\nTotal 12.00\nScan the QR to book your next visit 4.29\nFries 4.00");
    expect(r.items.map((i) => i.name)).toEqual(["Burger"]);
    expect(r.ignored).toEqual([
      { line: 2, text: "Total 12.00", reason: "total" },
      { line: 3, text: "Scan the QR to book your next visit 4.29", reason: "noise" },
      { line: 4, text: "Fries 4.00", reason: "noise" },
    ]);
  });

  it("a wrapped item after the total is ignored too, and a total label without its price doesn't count", () => {
    expect(parseReceipt("Total 12.00\nFries\n4.00").items).toEqual([]);
    expect(parseReceipt("TOTAL\nFries 4.00").items.map((i) => i.name)).toEqual(["Fries"]);
  });

  it("an item between subtotal and total is low confidence, and check ignores it", () => {
    const r = parseReceipt("Burger 12.00\nSubtotal 12.00\nNYc Sales 1.07\nTotal 13.07");
    expect(r.items).toEqual([
      { name: "Burger", quantity: 1, priceCents: 1200, line: 1, confidence: "high" },
      { name: "NYc Sales", quantity: 1, priceCents: 107, line: 3, confidence: "low" },
    ]);
    expect(r.check).toEqual({ itemsCents: 1200, subtotalCents: 1200 });
  });

  it("with a subtotal and no total, everything after the subtotal is low", () => {
    expect(parseReceipt("Burger 12.00\nSubtotal 12.00\nService Fee 2.00").items.map((i) => i.confidence)).toEqual(["high", "low"]);
  });
});

describe("parseReceipt: Japanese labels on a JPY receipt (#65)", () => {
  const jp = (text: string) => parseReceipt(text, { minorDigits: 0 });

  it.each([
    ["小計 ¥5,320", "subtotalCents", 5320],
    ["合計 ¥5,850", "totalCents", 5850],
    ["合計 5点 ¥5,850", "totalCents", 5850],
    ["総合計 ¥5,850", "totalCents", 5850],
    ["外税 ¥530", "taxCents", 530],
    ["消費税 10% ¥530", "taxCents", 530],
    ["合計 ￥5,850", "totalCents", 5850],
    // OCR models that emit simplified characters (PP-OCR) read 計 as 计.
    ["小计 ¥5,320", "subtotalCents", 5320],
    ["合计 ¥5,850", "totalCents", 5850],
    ["合计 5点 ¥5,850", "totalCents", 5850],
    ["总计 ¥5,850", "totalCents", 5850],
    ["総計 ¥5,850", "totalCents", 5850],
  ] as const)("%j → %s = %s", (line, key, cents) => {
    const r = jp(line);
    expect(r.items).toEqual([]);
    expect(r.totals).toEqual({ [key]: cents });
  });

  it.each(["内税 ¥532", "(内消費税等 ¥532)", "内消費税等 ¥532", "外税10%対象 ¥5,320", "税込合計対象 ¥5,850"])(
    "%j is neither an item nor tax",
    (line) => {
      const r = jp(line);
      expect(r.items).toEqual([]);
      expect(r.totals).toEqual({});
    },
  );

  it.each(["お預り ¥10,000", "お預かり ¥10,000", "お釣 ¥4,150", "お釣り ¥4,150", "おつり ¥4,150"])("%j is payment", (line) => {
    expect(jp(line).ignored[0].reason).toBe("payment");
  });

  it("a simplified-character receipt keeps 合计 out of the items", () => {
    const r = jp("抹茶ラテ ¥560\n小计 ¥560\n合计 ¥560");
    expect(r.items.map((i) => i.name)).toEqual(["抹茶ラテ"]);
    expect(r.totals).toEqual({ subtotalCents: 560, totalCents: 560 });
    expect(r.check).toEqual({ itemsCents: 560, subtotalCents: 560 });
  });

  it("a fish dish isn't mistaken for change", () => {
    expect(jp("釣りアジ刺身 ¥980").items[0]?.name).toBe("釣りアジ刺身");
  });

  it("a bare 点 count is not a name; a dish with 点 in it is", () => {
    expect(jp("5点 ¥5,850").items).toEqual([]);
    expect(jp("5点 ¥5,850").ignored[0].reason).toBe("noise");
    expect(jp("唐揚げ 3点盛り ¥890").items[0]?.name).toBe("唐揚げ 3点盛り");
    expect(jp("唐揚げ 3点 ¥890").items[0]?.name).toBe("唐揚げ");
  });

  it("reads the full-width yen sign", () => {
    expect(jp("ラーメン ￥980").items[0]?.priceCents).toBe(980);
  });
});

describe("parseReceipt: reconciliation check (#65)", () => {
  it("is absent with neither a subtotal nor a total", () => {
    expect(parseReceipt("Burger 12.00\nFries 4.00").check).toBeUndefined();
  });

  it("with no subtotal printed, compares against the total (basis: total)", () => {
    expect(parseReceipt("Oat Milk 4.29N\nRye Crackers 3.99 T\nTotal 8.28").check).toEqual({
      itemsCents: 828,
      subtotalCents: 828,
      basis: "total",
    });
    expect(parseReceipt("Oat Milk 4.29\nTotal 9.00").check).toEqual({ itemsCents: 429, subtotalCents: 900, basis: "total" });
  });

  it.each([
    ["a tax line", "Oat Milk 4.29\nTax 0.34\nTotal 4.63"],
    ["a tax line without its price", "Oat Milk 4.29\nTax\nTotal 4.63"],
    ["a tip line", "Burger 12.00\nTip 2.40\nTotal 14.40"],
    ["a fee item", "Burger 12.00\nDelivery Fee 2.99\nTotal 14.99"],
    ["a bottle deposit", "Sparkling Water 3.00\nBottle Deposit 0.30\nTotal 3.30"],
    ["no items above the total", "Total 12.00\nBurger 12.00"],
  ])("with no subtotal, leaves check unset when there is %s", (_, text) => {
    expect(parseReceipt(text).check).toBeUndefined();
  });

  it("a printed zero tax doesn't block the total comparison", () => {
    expect(parseReceipt("Oat Milk 4.29\nTax 0.00\nTotal 4.29").check).toEqual({ itemsCents: 429, subtotalCents: 429, basis: "total" });
  });

  it("prefers the subtotal when both are printed", () => {
    expect(parseReceipt("Burger 12.00\nSubtotal 12.00\nTax 1.00\nTotal 13.00").check).toEqual({ itemsCents: 1200, subtotalCents: 1200 });
  });

  it("sums the items above the subtotal, in integer cents", () => {
    const r = parseReceipt("Burger 12.00\nFries 4.10\nSoda 2.20\nSubtotal 18.30\nService Fee 1.00\nTotal 19.30");
    expect(r.check).toEqual({ itemsCents: 1830, subtotalCents: 1830 });
  });

  it("reports a mismatch as-is (a shifted or misread price)", () => {
    expect(parseReceipt("Burger 12.00\nFries 4.00\nSubtotal 18.00").check).toEqual({ itemsCents: 1600, subtotalCents: 1800 });
  });

  it("counts discounts, and uses the first printed subtotal", () => {
    const r = parseReceipt("Burger 12.00\nHappy hour -3.00\nSubtotal 9.00\nSubtotal 99.00");
    expect(r.check).toEqual({ itemsCents: 900, subtotalCents: 900 });
  });
});

describe("parseReceipt: robustness", () => {
  it("never throws on odd input", () => {
    const odd: unknown[] = [undefined, null, 42, {}, [], "", "\u0000", "￿".repeat(1000), "9".repeat(10_000), "$", "-", "@", "x", "((((", "1 @"];
    for (const input of odd) {
      expect(() => parseReceipt(input as string)).not.toThrow();
      expect(parseReceipt(input as string)).toMatchObject({ items: expect.any(Array), totals: {}, ignored: expect.any(Array) });
    }
  });

  it("is deterministic", () => {
    const text = "2 x Burger 24.00\nTax 2.00\nTotal 26.00\nVISA 26.00";
    expect(parseReceipt(text)).toEqual(parseReceipt(text));
  });

  const FRAGMENTS = [
    "Burger", "2 x ", "2x", " x2", " (3)", " @ ", "12.00", "$4.50", "¥1,200", "-3.00", "3.00-", "1,234.56",
    "Subtotal", "Tax", "VAT", "Tip", "Total", "Amount Due", "VISA", "Cash", "Change", "11/25/26", "7:42",
    "(555) 123-4567", ".....", "  ", "\t", "\n", "\r\n", "T", "F", "USD", "円", "0", "99", "€", "£", "|", "~",
    "生ビール", "🍔", " ", "…", "%",
    // OCR shapes (#65): confusables, mangled keywords, suggested tips, wrapped/column runs.
    "S12.00", "1O.50", "9.Z9", "4.29N", " B", "Tota1", "rotal", "小計", "合計", "内税", "5点", "￥", "お釣り", "Subtota]", "lax", "rip", "18%: (Tip $3.00 Total $20.00)", "Calzone\n14.25\n",
  ];
  const ALPHABET = "abcXYZ0123456789 .,-$€£¥@x×()/:;|*~#\t\n";
  const DIGIT_OPTIONS = [undefined, 0, 2, 3, 1, -1, 2.5, Number.NaN];

  function randomString(rand: () => number): string {
    const parts: string[] = [];
    const n = Math.floor(rand() * 40);
    for (let i = 0; i < n; i++) {
      const pick = rand();
      if (pick < 0.5) parts.push(FRAGMENTS[Math.floor(rand() * FRAGMENTS.length)]);
      else if (pick < 0.9) parts.push(ALPHABET[Math.floor(rand() * ALPHABET.length)]);
      else parts.push(String.fromCodePoint(Math.floor(rand() * 0x10ffff) & ~0x800)); // stays clear of lone surrogates mostly
    }
    return parts.join("");
  }

  function assertValid(r: ParsedReceipt, text: string): void {
    const lineCount = text.split(/\r\n|\r|\n/).length;
    for (const it of r.items) {
      expect(typeof it.name).toBe("string");
      expect(it.name.trim()).toBe(it.name);
      expect(it.name.length).toBeGreaterThan(0);
      expect(Number.isInteger(it.quantity) && it.quantity >= 1).toBe(true);
      expect(Number.isSafeInteger(it.priceCents) && Math.abs(it.priceCents) <= MAX_CENTS).toBe(true);
      expect(Number.isInteger(it.line) && it.line >= 1 && it.line <= lineCount).toBe(true);
      expect(["high", "low"]).toContain(it.confidence);
    }
    for (const ig of r.ignored) {
      expect(["no_price", "payment", "total", "noise"]).toContain(ig.reason);
      expect(Number.isInteger(ig.line) && ig.line >= 1 && ig.line <= lineCount).toBe(true);
      expect(typeof ig.text).toBe("string");
    }
    for (const [key, cents] of Object.entries(r.totals)) {
      expect(["subtotalCents", "taxCents", "tipCents", "totalCents"]).toContain(key);
      expect(Number.isSafeInteger(cents) && (cents as number) >= 0 && (cents as number) <= MAX_CENTS).toBe(true);
    }
    if (r.check !== undefined) {
      // Against the subtotal whenever one was detected, else against the total.
      if (r.check.basis === "total") {
        expect(r.totals.subtotalCents).toBeUndefined();
        expect(r.check.subtotalCents).toBe(r.totals.totalCents);
      } else {
        expect(r.check.subtotalCents).toBe(r.totals.subtotalCents);
      }
      expect(Number.isSafeInteger(r.check.itemsCents)).toBe(true);
    } else {
      expect(r.totals.subtotalCents).toBeUndefined();
    }
    // Every non-blank line lands in exactly one bucket.
    const seen = [...r.items.map((i) => i.line), ...r.ignored.map((i) => i.line)].sort((a, b) => a - b);
    expect(new Set(seen).size).toBe(seen.length);
    const nonBlank = text.split(/\r\n|\r|\n/).filter((l) => l.replace(/[\s  -​　]/gu, "") !== "").length;
    expect(seen.length).toBe(nonBlank);
  }

  property("returns a valid ParsedReceipt for 500 random strings", 9, (rand) => {
    for (let i = 0; i < 500; i++) {
      const text = randomString(rand);
      const minorDigits = DIGIT_OPTIONS[Math.floor(rand() * DIGIT_OPTIONS.length)];
      let r: ParsedReceipt;
      try {
        r = parseReceipt(text, { minorDigits });
      } catch (err) {
        throw new Error(`parseReceipt threw on case ${i} ${JSON.stringify(text)}: ${String(err)}`);
      }
      assertValid(r, text);
    }
  });
});
