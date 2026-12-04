#!/usr/bin/env node
// Generates e2e/data/scan-receipt.png: a synthetic receipt photo for the scanner e2e (#66).
//
// The repo is public and the owner's receipt photos stay private, so the scanner's test
// image is rendered from the invented text below: monospace type on off-white paper, laid
// on a darker table and tilted a little so the row rebuild's deskew is exercised. No real
// receipt is involved. Uses Playwright's Chromium (already a dev dependency) to draw it.
//
//   node scripts/generate-scan-fixture.mjs
//
// The PNG is committed so the e2e always reads the same pixels; re-run this only when the
// receipt text changes, and update e2e/scan-receipt.spec.ts's expectations with it.

import { chromium } from "@playwright/test";
import { fileURLToPath } from "node:url";

const OUT = fileURLToPath(new URL("../e2e/data/scan-receipt.png", import.meta.url));

/** [left, right] columns; right-aligned prices like a till prints them. */
export const LINES = [
  ["LANTERN & OAK", ""],
  ["14 Example Row", ""],
  ["Table 9    Guests 3", ""],
  ["", ""],
  ["Margherita Pizza", "14.50"],
  ["Caesar Salad", "9.25"],
  ["2 Iced Tea", "6.00"],
  ["Garlic Knots", "5.75"],
  ["", ""],
  ["Subtotal", "35.50"],
  ["Tax", "3.11"],
  ["Total", "38.61"],
  ["", ""],
  ["Thank you!", ""],
];

const rows = LINES.map(([l, r]) =>
  l === "" && r === "" ? `<div class="row">&nbsp;</div>` : `<div class="row"><span>${l}</span><span>${r}</span></div>`,
).join("");

const html = `<!doctype html><html><head><style>
  html, body { margin: 0; background: #3b3a36; }
  #table { width: 760px; height: 1040px; display: flex; align-items: center; justify-content: center; }
  #paper {
    width: 520px; padding: 44px 40px 56px; background: #f4f1e8; color: #222;
    font: 600 26px/1.55 "DejaVu Sans Mono", "Liberation Mono", Menlo, Consolas, monospace;
    transform: rotate(-1.6deg); box-shadow: 0 6px 24px rgba(0,0,0,.45);
  }
  .row { display: flex; justify-content: space-between; white-space: pre; }
</style></head><body><div id="table"><div id="paper">${rows}</div></div></body></html>`;

const browser = await chromium.launch(
  process.env.PW_CHROMIUM_PATH ? { executablePath: process.env.PW_CHROMIUM_PATH } : {},
);
const page = await browser.newPage({ deviceScaleFactor: 1 });
await page.setContent(html);
await page.locator("#table").screenshot({ path: OUT });
await browser.close();
console.log(`wrote ${OUT}`);
