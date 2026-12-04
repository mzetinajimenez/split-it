// lib/receipt/parse.ts: pasted receipt text → draft items + detected totals (spec §6).
//
// Pure and deterministic: no React, no DOM, no clock, no randomness. Never throws, for any
// input. The output is a *draft*: it always goes to the review UI (DraftReview), never
// straight into a bill.
//
// Two passes. The first reads one line at a time: a line is an item only if it ends in a
// price token. The second pairs lines the first couldn't place on their own, for text that
// came from a camera (OCR, iOS Live Text, Google Lens) rather than a keyboard (#65):
//
//   - a wrapped price: a name-only line followed by a price-only line is one item;
//   - a column split: N label lines followed by exactly N price-only lines are zipped in
//     order (items marked low confidence); unequal runs are left alone, never guessed.
//
// OCR confusables are fixed in the trailing price token only (`S75.00`, `1O.50`), totals
// keywords are matched fuzzily when they are the whole label (`Tota1`, `lax`, `rip`), and
// suggested-tip lines (`18%: (Tip $35.64 Total $251.22)`) are neither items nor totals.
//
// Every amount is read by `parseMoney` (lib/money.ts) from a normalised digit string, so no
// float ever touches money here.
//
// Seam left for later (out of scope for v1, see #9): decimal-comma locales ("12,50") land
// in `ignored` as `no_price`.

import { MAX_CENTS, minorDigits, parseMoney } from "@/lib/money";
import type { Cents, DraftItem, ParsedReceipt } from "@/lib/types";

type IgnoredReason = ParsedReceipt["ignored"][number]["reason"];
type TotalsKey = keyof ParsedReceipt["totals"];

const DEFAULT_MINOR_DIGITS = 2;

/** Largest quantity we read as a quantity at all (1–3 digits); above 50 is flagged low. */
const MAX_PLAUSIBLE_QUANTITY = 50;

/** Longer lines are noise (a pasted blob, not a receipt line). */
const MAX_LINE_LENGTH = 300;

// ---------------------------------------------------------------------------------------
// Minor digits → a currency parseMoney understands
// ---------------------------------------------------------------------------------------

/** Representative ISO 4217 codes, one per minor-digit count that Intl knows about. */
const REPRESENTATIVE_CURRENCIES = ["USD", "JPY", "KWD", "CLF"];

/**
 * `parseMoney` takes a currency, `parseReceipt` takes a digit count. Map the count to a
 * currency with that many minor digits. An unsupported count (not an integer, or one no
 * representative currency has) falls back to 2, so the parser still never throws.
 */
function currencyForDigits(digits: number | undefined): { currency: string; digits: number } {
  if (digits !== undefined && Number.isInteger(digits)) {
    for (const currency of REPRESENTATIVE_CURRENCIES) {
      if (minorDigits(currency) === digits) return { currency, digits };
    }
  }
  return { currency: "USD", digits: DEFAULT_MINOR_DIGITS };
}

// ---------------------------------------------------------------------------------------
// The trailing price token
// ---------------------------------------------------------------------------------------

const SYMBOLS = "$€£¥￥";

interface PriceToken {
  /** Index in the line where the token starts. */
  start: number;
  /** Signed minor units. */
  cents: Cents;
}

const tokenCache = new Map<number, RegExp>();

/**
 * The trailing price token, anchored at the end of the line:
 *
 *   [-] [symbol] [-] digits(,ddd)* [.minor] [-] [symbol] [ISO code | 1–2 letter tax flag | 円]
 *
 * With minor digits > 0 the `.` and exactly that many digits are required, so "Table 12"
 * or a ZIP code is never a USD price. The token must start the line, follow whitespace, or
 * follow a dot leader of two or more dots ("Burger.....12.00") or an `@` ("3@4.50"). A single "." or a "/", ":"
 * or "-" right before it means it is part of something else (a date, a time, a phone
 * number), so it doesn't match. At most one minus sign, leading or trailing ("3.00-").
 */
function tokenRe(digits: number): RegExp {
  let re = tokenCache.get(digits);
  if (re === undefined) {
    const sym = `[${SYMBOLS}]`;
    const whole = `(\\d{1,3}(?:,\\d{3})+|\\d+)`;
    const frac = digits > 0 ? `\\.(\\d{${digits}})` : `()`;
    // A trailing ISO code, 円, or a 1–2 letter tax flag ("12.00 T", "4.29N", "2.00 B").
    const tail = `(?:\\s*([A-Z]{3}|[A-Za-z]{1,2}|円))?`;
    re = new RegExp(
      `(?<=^|\\s|\\.\\.|@)(-)?\\s?(${sym})?\\s?(-)?${whole}${frac}(?![\\d.,])(-)?\\s?(${sym})?${tail}\\s*$`,
      "u",
    );
    tokenCache.set(digits, re);
  }
  return re;
}

/** Find and read the trailing price token, or null if the line doesn't end in one. */
function readTrailingPrice(line: string, digits: number, currency: string): PriceToken | null {
  const m = tokenRe(digits).exec(line);
  if (!m) return null;
  const [, leadMinus, symBefore, midMinus, whole, frac, trailMinus, symAfter, suffix] = m;
  // With 0 minor digits any integer would do, so a bare one ("Table 14", "Guests: 4") needs
  // three digits to count; ¥, 円, an ISO code or a thousands separator vouches for any size.
  const marked = symBefore || symAfter || (suffix && !/^[A-Za-z]{1,2}$/.test(suffix)) || whole.includes(",");
  if (digits === 0 && !marked && whole.length < 3) return null;
  const minuses = (leadMinus ? 1 : 0) + (midMinus ? 1 : 0) + (trailMinus ? 1 : 0);
  if (minuses > 1) return null;
  const amount = parseMoney(frac ? `${whole}.${frac}` : whole, currency);
  if (amount === null) return null;
  return { start: m.index, cents: minuses === 1 && amount !== 0 ? -amount : amount };
}

// ---------------------------------------------------------------------------------------
// Keywords
// ---------------------------------------------------------------------------------------

const PAYMENT_RE = /\b(?:visa|mastercard|master card|amex|american express|cash|change|card|auth|authorization|approval|approved|tend|tender(?:ed)?)\b|お預か?り|お釣り?|おつり|釣銭/iu;

/**
 * Japanese lines that look like tax but aren't an amount to add: 内税 (tax already included
 * in the prices) and a taxable-base line (外税10%対象 ¥5,320). Neither items nor totals.
 */
const NOT_TAX_RE = /内税|内消費税|税込|対象/u;

const KEYWORDS: { key: TotalsKey; re: RegExp }[] = [
  { key: "subtotalCents", re: /\bsub[\s-]?total\b|小[計计]/gi },
  { key: "taxCents", re: /\b(?:sales\s+)?tax(?:es)?\b|\bvat\b|\bgst\b|\bhst\b|外税|消費税/gi },
  { key: "tipCents", re: /\btip\b|\bgratuity\b/gi },
  { key: "totalCents", re: /\btotal\b|\bamount\s+due\b|\bbalance\s+due\b|[合総总][計计]/gi },
];

/** "incl. tax", "before tip", "pre-tax", "w/ gratuity": a keyword that only qualifies another. */
const QUALIFIER_BEFORE_RE = /(?:\bincl\.?|\bincluding|\bexcl\.?|\bexcluding|\bbefore|\bafter|\bwith|\bw\/|\bplus|\bpre-?|\bpost-?|\+)\s*$/i;

/**
 * Which totals bucket a line belongs to, if any. "Subtotal" never counts as "total". When
 * several keywords appear, qualified ones ("Total incl. tax") are skipped and the last of
 * the rest wins ("Total tax" is tax).
 */
function classifyKeyword(text: string): TotalsKey | null {
  let best: { key: TotalsKey; index: number } | null = null;
  const subtotalSpans: [number, number][] = [];
  for (const { key, re } of KEYWORDS) {
    re.lastIndex = 0;
    for (let m = re.exec(text); m !== null; m = re.exec(text)) {
      const start = m.index;
      const end = start + m[0].length;
      if (key === "subtotalCents") subtotalSpans.push([start, end]);
      else if (key === "totalCents" && subtotalSpans.some(([s, e]) => start >= s && end <= e)) continue;
      if (QUALIFIER_BEFORE_RE.test(text.slice(0, start))) continue;
      if (best === null || start > best.index) best = { key, index: start };
    }
  }
  return best?.key ?? null;
}

// ---------------------------------------------------------------------------------------
// Quantity forms and name cleanup
// ---------------------------------------------------------------------------------------

/** A quantity of 1–3 digits that is at least 1. */
function readQty(s: string): number | null {
  const n = Number(s);
  return Number.isInteger(n) && n >= 1 ? n : null;
}

interface NameQty {
  name: string;
  quantity: number;
}

/** `2 x Foo`, `2x Foo`, `Foo x2`, `Foo (2)`, `2 Foo` (tried in that order); else quantity 1. */
function splitQuantity(rest: string): NameQty {
  const forms: [RegExp, number, number][] = [
    [/^(\d{1,3})\s*[x×]\s+(.+)$/iu, 1, 2], // 2 x Foo, 2x Foo (with a space)
    [/^(\d{1,3})[x×](\S.*)$/iu, 1, 2], // 2xFoo
    [/^(.+?)\s+[x×]\s?(\d{1,3})$/iu, 2, 1], // Foo x2, Foo x 2
    [/^(.+?)\s*\((\d{1,3})\)$/u, 2, 1], // Foo (2)
    [/^(\d{1,3})\s+(.+)$/u, 1, 2], // 2 Foo
  ];
  for (const [re, qtyGroup, nameGroup] of forms) {
    const m = re.exec(rest);
    if (!m) continue;
    const quantity = readQty(m[qtyGroup]);
    if (quantity !== null) return { name: m[nameGroup], quantity };
  }
  return { name: rest, quantity: 1 };
}

const EDGE_JUNK_RE = /^[\s.:;,|*~_=+#>•·…\-–—]+|[\s.:;,|*~_=+#>•·…\-–—]+$/gu;

/**
 * Trim, collapse whitespace, strip dot leaders and stray edge punctuation, and drop
 * standalone item codes (runs of 6+ digits, e.g. a big-box SKU or UPC) together with the
 * T/F tax flag that often follows one ("MILK 2% GAL 007874235187 F").
 */
function cleanName(raw: string): string {
  return raw
    .replace(/\.{2,}|…+|_{2,}|-{2,}/gu, " ")
    // A bare Japanese item count ("5点") is not part of a name; "3点盛り" is.
    .replace(/(?<!\S)\d{1,3}\s?点(?!\S)/gu, " ")
    .replace(/(?<!\S)\d{6,}(?:\s+[TFtf])?(?!\S)/gu, " ")
    .replace(/\s+/gu, " ")
    .replace(EDGE_JUNK_RE, "")
    .trim();
}

function letterCount(s: string): number {
  return (s.match(/\p{L}/gu) ?? []).length;
}

const DATE_OR_TIME_RE = /\b\d{1,4}[/.-]\d{1,2}[/.-]\d{2,4}\b|\b\d{1,2}:\d{2}\b/u;

// ---------------------------------------------------------------------------------------
// OCR: confusables in the price token, fuzzy keywords, suggested tips
// ---------------------------------------------------------------------------------------

/**
 * Fix OCR confusables in the line's last token only, so a name is never rewritten: a
 * leading `S`/`s` read for `$` ("S75.00"), `O`/`o` read for `0` and `Z` read for `2` between
 * digits ("1O.50", "12.O5", "9.Z9"). A tax flag or ISO code after the token is kept.
 * Returns the fixed line, or null when there was nothing to fix.
 */
function fixPriceConfusables(line: string, digits: number): string | null {
  const m = /(^|\s)(\S+)((?:\s+(?:[A-Z]{3}|[A-Za-z]{1,2}))?\s*)$/u.exec(line);
  if (!m) return null;
  const token = m[2];
  if (!/\d/u.test(token)) return null;
  let fixed = token
    .replace(/(?<=\d)[Oo]+(?=[\d.,])|(?<=[\d.,])[Oo]+(?=\d)/gu, (o) => "0".repeat(o.length))
    .replace(/(?<=\d)Z+(?=[\d.,])|(?<=[\d.,])Z+(?=\d)/gu, (z) => "2".repeat(z.length));
  // `$` has no business on a 0-minor-digit bill, and there "S500" is likelier a name.
  if (digits > 0) fixed = fixed.replace(/^(-?)[Ss](?=-?\d)/u, "$1$");
  if (fixed === token) return null;
  return line.slice(0, m.index) + m[1] + fixed + m[3];
}

/**
 * OCR-mangled totals labels ("Subtota]", "Tota1", "Tota)", "lax", "rip", "lip"). These
 * only count when the keyword is the whole label (a percentage aside), so an item that
 * merely contains a look-alike word ("Lip balm") stays an item.
 */
const FUZZY_LABELS: { key: TotalsKey; re: RegExp }[] = [
  { key: "subtotalCents", re: /^sub[\s-]?t[o0]ta[l1i|\])!]?$/iu },
  { key: "totalCents", re: /^(?:grand\s+)?t[o0]ta[l1i|\])!]?$/iu },
  { key: "taxCents", re: /^(?:sales\s+)?[tl1i|]ax(?:es)?$/iu },
  { key: "tipCents", re: /^[tlr1i|]ip$/iu },
];

const PERCENT_RE = /\(?\s*\d{1,3}(?:\.\d+)?\s*%\s*\)?/gu;

/** Levenshtein distance, capped: returns `max + 1` as soon as it must exceed `max`. */
function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      rowMin = Math.min(rowMin, cur[j]);
    }
    if (rowMin > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}

function fuzzyKeyword(words: string): TotalsKey | null {
  const label = words.replace(PERCENT_RE, " ").replace(/\s+/gu, " ").replace(/^[\s.:;,*~_=+#>•·…\-–—]+|[\s.:;,*~_=+#>•·…\-–—]+$/gu, "");
  for (const { key, re } of FUZZY_LABELS) if (re.test(label)) return key;
  // A misread first letter ("rotal", "fotal", "Iotal", "5ubtotal"): the whole label within
  // one edit of "total" or "subtotal". Long enough (≥ 5) that a real word rarely lands there.
  const flat = label.toLowerCase().replace(/^grand\s+/u, "").replace(/[\s-]/gu, "");
  if (flat.length >= 5) {
    if (editDistance(flat, "subtotal", 1) <= 1) return "subtotalCents";
    if (editDistance(flat, "total", 1) <= 1) return "totalCents";
  }
  return null;
}

/** Strict keywords first, then the fuzzy whole-label ones. */
function totalsKeyword(words: string): TotalsKey | null {
  return classifyKeyword(words) ?? fuzzyKeyword(words);
}

/** A number that isn't a percentage. */
const AMOUNT_RE = /(?<![\d.,])\d[\d,]*(?:\.\d+)?(?![\d.,%])(?!\s*%)/gu;

/**
 * A suggested-tip line ("18%: (Tip $35.64 Total $251.22)", "Suggested gratuity"). These
 * print what a tip *would* be, so they are neither items nor totals.
 */
function isSuggestedTip(line: string): boolean {
  if (/\bsuggest/iu.test(line) || /\btip\s+guide\b/iu.test(line)) return true;
  if (!/\d\s*%/u.test(line) || !/\b(?:tip|gratuity)\b/iu.test(line)) return false;
  return (line.match(AMOUNT_RE) ?? []).length >= 2;
}

// ---------------------------------------------------------------------------------------
// One item from a name part and a price
// ---------------------------------------------------------------------------------------

/**
 * Read quantity and name from `rest` (the line without its price token) and build the
 * item. Null when the line is noise: no letters left, or qty × unit overflows.
 */
function buildItem(rest: string, cents: Cents, line: number, forceLow: boolean): DraftItem | null {
  // `2 @ 6.00  12.00`: the line total wins. `2 @ 6.00`: quantity × unit.
  let quantity: number;
  let name: string;
  let priceCents = cents;
  const atWithTotal = /(?<!\S)(\d{1,3})\s*@\s*(?:[$€£¥￥]\s?)?[\d,]+(?:\.\d+)?(?:\s*(?:ea|each|\/ea))?(?!\S)/iu.exec(rest);
  const atBare = /(?<!\S)(\d{1,3})\s*@\s*$/u.exec(rest);
  if (atBare && readQty(atBare[1]) !== null) {
    quantity = readQty(atBare[1]) as number;
    name = rest.slice(0, atBare.index);
    priceCents = quantity * cents;
    if (!Number.isSafeInteger(priceCents) || Math.abs(priceCents) > MAX_CENTS) return null;
  } else if (atWithTotal && readQty(atWithTotal[1]) !== null) {
    quantity = readQty(atWithTotal[1]) as number;
    name = rest.slice(0, atWithTotal.index) + " " + rest.slice(atWithTotal.index + atWithTotal[0].length);
  } else {
    ({ name, quantity } = splitQuantity(cleanName(rest)));
  }

  name = cleanName(name);
  const letters = letterCount(name);
  if (letters === 0) return null;

  const low = forceLow || letters < 2 || quantity > MAX_PLAUSIBLE_QUANTITY || DATE_OR_TIME_RE.test(rest);
  return { name, quantity, priceCents, line, confidence: low ? "low" : "high" };
}

// ---------------------------------------------------------------------------------------
// parseReceipt
// ---------------------------------------------------------------------------------------

type LabelRecord = Extract<LineRecord, { kind: "label" }>;
type PriceRecord = Extract<LineRecord, { kind: "price" }>;

/**
 * Whether equal-length label and price runs may be zipped. At least one label must be a
 * name. When the label column carries a subtotal, the prices zipped onto the names above it
 * must add up to the price zipped onto it; otherwise the columns are off by a line (a header
 * read into the name column, a price OCR missed) and zipping would shift every price.
 */
function columnsAlign(labels: LabelRecord[], prices: PriceRecord[]): boolean {
  if (!labels.some((l) => l.keyword === null)) return false;
  const sub = labels.findIndex((l) => l.keyword === "subtotalCents");
  if (sub === -1) return true;
  let sum = 0;
  for (let n = 0; n < sub; n++) if (labels[n].keyword === null) sum += prices[n].cents;
  return sum === prices[sub].cents;
}

/** Item names that are charges on top of the goods, so a total isn't just the items. */
const FEE_RE = /\bfees?\b|\bsurcharge\b|\bservice\s+charge\b|\bdelivery\b|\bdeposit\b|\bcrv\b/iu;

/** The reconciliation check (see parseReceipt), or undefined. */
function reconcile(
  result: ParsedReceipt,
  totalsLine: Partial<Record<TotalsKey, number>>,
  extras: boolean,
): ParsedReceipt["check"] {
  const sumAbove = (line: number): { cents: Cents; count: number } | null => {
    let cents = 0;
    let count = 0;
    for (const it of result.items) {
      if (it.line >= line) continue;
      cents += it.priceCents;
      count++;
    }
    return Number.isSafeInteger(cents) ? { cents, count } : null;
  };
  const { subtotalCents, totalCents } = result.totals;
  if (subtotalCents !== undefined) {
    const sum = sumAbove(totalsLine.subtotalCents ?? 0);
    return sum === null ? undefined : { itemsCents: sum.cents, subtotalCents };
  }
  if (totalCents === undefined || extras || result.items.some((it) => FEE_RE.test(it.name))) return undefined;
  const sum = sumAbove(totalsLine.totalCents ?? 0);
  // Nothing above the total to compare (no items found): the review already says so.
  if (sum === null || sum.count === 0) return undefined;
  return { itemsCents: sum.cents, subtotalCents: totalCents, basis: "total" };
}

/** Tabs and unusual spaces read as plain spaces, then trimmed: the text `ignored` reports. */
function normalizeLine(raw: string): string {
  return raw.replace(/[\t  -​　]/gu, " ").trim();
}

/** What the first pass made of one non-blank line. */
type LineRecord =
  | { kind: "item"; item: DraftItem }
  | { kind: "ignored"; line: number; text: string; reason: IgnoredReason }
  /** No price: a name that could take a wrapped price, or a totals keyword (`keyword`). */
  | { kind: "label"; line: number; text: string; keyword: TotalsKey | null }
  /** Nothing but a price token. */
  | { kind: "price"; line: number; text: string; cents: Cents };

/**
 * Parse pasted receipt text (spec §6). `opts.minorDigits` is the bill currency's minor-unit
 * digits (2 for USD, 0 for JPY); it defaults to 2. Line numbers are 1-based. Blank lines
 * are skipped silently; every other line lands in exactly one of `items` or `ignored`. A
 * wrapped or column-split price line that was merged into an item stays in `ignored` as
 * `noise` (the item carries the name's line), so every line is still accounted for.
 *
 * `check` is set whenever a subtotal was detected: the sum of the draft items printed above
 * it (fees below a subtotal aren't part of it) next to the printed subtotal, so the review
 * UI can flag a shifted or misread price. With no subtotal (common on grocery and pharmacy
 * receipts) it compares against the total instead (`basis: "total"`), but only when no tax,
 * tip or fee line was seen; otherwise `check` is left unset.
 *
 * Never throws: a non-string `text` is read as empty.
 */
export function parseReceipt(text: string, opts?: { minorDigits?: number }): ParsedReceipt {
  const result: ParsedReceipt = { items: [], totals: {}, ignored: [] };
  const source = typeof text === "string" ? text : "";
  const { currency, digits } = currencyForDigits(opts?.minorDigits);
  const lines = source.split(/\r\n|\r|\n/);
  const records: LineRecord[] = [];
  /** Where the first printed subtotal and total sit: only the items above make up `check`. */
  const totalsLine: Partial<Record<TotalsKey, number>> = {};
  /** A tax or tip line (other than a printed zero) means the total isn't just the items. */
  let extras = false;
  const setTotal = (key: TotalsKey, cents: Cents, line: number) => {
    if ((key === "taxCents" || key === "tipCents") && cents !== 0) extras = true;
    // First printed value wins.
    if (result.totals[key] !== undefined || cents < 0) return;
    result.totals[key] = cents;
    totalsLine[key] = line;
  };

  // Pass 1: each line on its own.
  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const line = normalizeLine(lines[i]);
    if (line === "") continue;
    const ignore = (reason: IgnoredReason) => records.push({ kind: "ignored", line: lineNo, text: line, reason });
    // No receipt line is this long; refusing it keeps every regex below linear-time cheap.
    if (line.length > MAX_LINE_LENGTH) {
      ignore("noise");
      continue;
    }

    let read = line;
    let price = readTrailingPrice(line, digits, currency);
    if (price === null) {
      const fixed = fixPriceConfusables(line, digits);
      if (fixed !== null) {
        price = readTrailingPrice(fixed, digits, currency);
        if (price !== null) read = fixed;
      }
    }
    const rest = price === null ? line : read.slice(0, price.start).trim();
    // Keyword matching reads OCR's letter-zero confusion as the letter ("T0TAL", "SUBT0TAL").
    const words = rest.replace(/(?<=\p{L})0|0(?=\p{L})/gu, "o");

    // Payment lines are ignored whether or not they carry an amount ("VISA 45.67", "Change 4.33").
    if (PAYMENT_RE.test(words)) {
      ignore("payment");
      continue;
    }
    if (isSuggestedTip(line)) {
      ignore(price === null ? "no_price" : "noise");
      continue;
    }
    if (NOT_TAX_RE.test(words)) {
      ignore(price === null ? "no_price" : "total");
      continue;
    }

    const keyword = totalsKeyword(words);
    if (price === null) {
      if (keyword === "taxCents" || keyword === "tipCents") extras = true;
      const nameLike = !DATE_OR_TIME_RE.test(line) && letterCount(cleanName(line)) >= 2;
      if (keyword !== null || nameLike) records.push({ kind: "label", line: lineNo, text: line, keyword });
      else ignore("no_price");
      continue;
    }

    if (keyword !== null) {
      // Keyword lines are never items.
      setTotal(keyword, price.cents, lineNo);
      ignore("total");
      continue;
    }

    if (cleanName(rest) === "") {
      records.push({ kind: "price", line: lineNo, text: line, cents: price.cents });
      continue;
    }

    const item = buildItem(rest, price.cents, lineNo, false);
    if (item === null) ignore("noise");
    else records.push({ kind: "item", item });
  }

  // Pass 2: pair label runs with the price-only run right after them.
  const paired = new Map<number, LineRecord>();
  const pair = (label: LabelRecord, price: PriceRecord, low: boolean) => {
    if (label.keyword !== null) {
      setTotal(label.keyword, price.cents, label.line);
      paired.set(label.line, { kind: "ignored", line: label.line, text: label.text, reason: "total" });
    } else {
      const item = buildItem(label.text, price.cents, label.line, low);
      if (item === null) return;
      paired.set(label.line, { kind: "item", item });
    }
    paired.set(price.line, { kind: "ignored", line: price.line, text: price.text, reason: "noise" });
  };
  for (let i = 0; i < records.length; ) {
    if (records[i].kind !== "label") {
      i++;
      continue;
    }
    let j = i;
    while (j < records.length && records[j].kind === "label") j++;
    let k = j;
    while (k < records.length && records[k].kind === "price") k++;
    const labels = records.slice(i, j) as LabelRecord[];
    const prices = records.slice(j, k) as PriceRecord[];
    const last = labels[labels.length - 1];
    if (prices.length === 1 && last.keyword === null) {
      // Wrapped price: the name right above takes it. Never a totals line.
      pair(last, prices[0], false);
    } else if (prices.length >= 2 && prices.length === labels.length && columnsAlign(labels, prices)) {
      // Column split: zip in order. Still a guess about alignment, so every item is low.
      labels.forEach((label, n) => pair(label, prices[n], true));
    }
    i = Math.max(k, i + 1);
  }

  const totalLine = totalsLine.totalCents ?? Infinity;
  const subtotalLine = totalsLine.subtotalCents ?? Infinity;
  for (const record of records) {
    const r = paired.get(record.kind === "item" ? record.item.line : record.line) ?? record;
    if (r.kind === "item" && r.item.line > totalLine) {
      // Past the total it's footer text glued to a stray amount, not an item.
      result.ignored.push({ line: r.item.line, text: normalizeLine(lines[r.item.line - 1]), reason: "noise" });
    } else if (r.kind === "item" && r.item.line > subtotalLine) {
      // Between subtotal and total: likely a charge whose keyword OCR dropped ("NYC Sales
      // 14.06"). Keep it visible, but unticked.
      result.items.push({ ...r.item, confidence: "low" });
    } else if (r.kind === "item") result.items.push(r.item);
    else if (r.kind === "label") result.ignored.push({ line: r.line, text: r.text, reason: "no_price" });
    else if (r.kind === "price") result.ignored.push({ line: r.line, text: r.text, reason: "noise" });
    else result.ignored.push({ line: r.line, text: r.text, reason: r.reason });
  }

  result.check = reconcile(result, totalsLine, extras);

  return result;
}
