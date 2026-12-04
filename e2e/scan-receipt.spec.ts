import { expect, test } from "./fixtures";
import { seedBill } from "./helpers/seed";
import type { Page } from "@playwright/test";

// Scan receipt (#66): the real on-device engine (PP-OCRv5 in onnxruntime-web, in a Web
// Worker) reading a synthetic receipt photo. The image is generated from invented text by
// scripts/generate-scan-fixture.mjs; no real receipt is involved.
//
// `test` comes from ./fixtures, which aborts and fails on any request outside the app's
// origin, so a green run also proves the scan sends nothing off the device: the worker's
// only fetches are the scanner's own files under /ocr/.

const PHOTO = "e2e/data/scan-receipt.png";
// Model download + wasm compile + single-threaded inference on a CI runner.
const SCAN_TIMEOUT = 90_000;

async function openReceipt(page: Page, items: { id: string; name: string; priceCents: number }[] = []) {
  const id = await seedBill(page, {
    title: "Scan bill",
    items: items.map((it) => ({ ...it, quantity: 1, claims: {} })),
  });
  await page.goto(`/bills/${id}/receipt`);
}

async function openScan(page: Page) {
  await page.getByRole("button", { name: "Scan receipt" }).click();
  const sheet = page.getByRole("dialog", { name: "Scan receipt" });
  await expect(sheet).toBeVisible();
  await expect(page).toHaveURL(/\?sheet=scan$/);
  await expect(sheet.getByText("Your photo stays on this phone.")).toBeVisible();
  return sheet;
}

test("scan a photo → review the drafts → nothing written until Add", async ({ page }) => {
  test.setTimeout(SCAN_TIMEOUT * 2);
  const ocrRequests: string[] = [];
  page.on("request", (r) => {
    if (new URL(r.url()).pathname.startsWith("/ocr/")) ocrRequests.push(new URL(r.url()).pathname);
  });

  await openReceipt(page);
  const sheet = await openScan(page);
  await sheet.getByLabel("Receipt photo").setInputFiles(PHOTO);

  const review = page.getByRole("dialog", { name: "Review items" });
  await expect(review).toBeVisible({ timeout: SCAN_TIMEOUT });

  // The four invented items, with the right prices, and the printed totals.
  await expect(review.getByRole("button", { name: "Add 4 items" })).toBeVisible();
  for (const [row, name, price] of [
    [1, "Margherita Pizza", "14.50"],
    [2, "Caesar Salad", "9.25"],
    [3, "Iced Tea", "6.00"],
    [4, "Garlic Knots", "5.75"],
  ] as const) {
    await expect(review.getByLabel(`Name, row ${row}`)).toHaveValue(name);
    await expect(review.getByLabel(`Price, row ${row}`)).toHaveValue(price);
  }
  await expect(review.getByLabel("Quantity, row 3")).toHaveValue("2");

  // The first scan fetched the scanner's files, all from this origin.
  expect(new Set(ocrRequests)).toEqual(
    new Set([
      "/ocr/ort-wasm-simd-threaded.wasm",
      "/ocr/models/ch_PP-OCRv5_det_mobile.onnx",
      "/ocr/models/ch_PP-OCRv5_rec_mobile.onnx",
      "/ocr/models/ppocrv5_dict.txt",
    ]),
  );

  // Nothing is written before Add.
  await expect(page.getByRole("list", { name: "Items", exact: true })).toHaveCount(0);
  await expect(page.getByLabel("Tax", { exact: true })).toHaveValue("");

  await review.getByRole("button", { name: "Add 4 items" }).click();
  await expect(review).toBeHidden();
  await expect(page).not.toHaveURL(/\?sheet=/);
  const items = page.getByRole("list", { name: "Items", exact: true }).getByRole("listitem");
  await expect(items).toHaveCount(4);
  await expect(items.first()).toContainText("Margherita Pizza");
  await expect(items.first()).toContainText("$14.50");
  await expect(page.getByLabel("Tax", { exact: true })).toHaveValue("3.11");
  await expect(page.getByText("Added 4 items")).toBeVisible();

  // A repeat scan reads the files from Cache Storage: no new requests under /ocr/.
  ocrRequests.length = 0;
  const again = await openScan(page);
  await again.getByLabel("Receipt photo").setInputFiles(PHOTO);
  await expect(page.getByRole("dialog", { name: "Review items" })).toBeVisible({ timeout: SCAN_TIMEOUT });
  await expect(page.getByText(/Downloading the scanner/)).toHaveCount(0);
  expect(ocrRequests).toEqual([]);
});

test("a file that isn't a photo offers Paste text instead", async ({ page }) => {
  await openReceipt(page);
  const sheet = await openScan(page);
  await sheet.getByLabel("Receipt photo").setInputFiles({
    name: "receipt.png",
    mimeType: "image/png",
    buffer: Buffer.from("not really a png"),
  });
  await expect(sheet.getByRole("alert")).toHaveText("That file couldn’t be opened as a photo.");

  await sheet.getByRole("button", { name: "Paste text instead" }).click();
  const paste = page.getByRole("dialog", { name: "Paste receipt" });
  await expect(paste).toBeVisible();
  await expect(page.getByRole("dialog", { name: "Scan receipt" })).toHaveCount(0);
  await expect(page).toHaveURL(/\?sheet=paste$/);

  // The scan entry was swapped, not stacked: closing the paste sheet leaves the step.
  await paste.getByRole("button", { name: "Close" }).click();
  await expect(paste).toBeHidden();
  await expect(page).not.toHaveURL(/\?sheet=/);
});

test("Paste text instead → close leaves one Back press to leave the step (#72)", async ({ page }) => {
  const id = await seedBill(page, { title: "Scan bill", items: [] });
  await page.goto(`/bills/${id}/people`);
  await page.goto(`/bills/${id}/receipt`);
  const sheet = await openScan(page);
  await sheet.getByLabel("Receipt photo").setInputFiles({
    name: "receipt.png",
    mimeType: "image/png",
    buffer: Buffer.from("not really a png"),
  });
  await expect(sheet.getByRole("alert")).toHaveText("That file couldn’t be opened as a photo.");
  await sheet.getByRole("button", { name: "Paste text instead" }).click();
  const paste = page.getByRole("dialog", { name: "Paste receipt" });
  await expect(paste).toBeVisible();

  await paste.getByRole("button", { name: "Close" }).click();
  await expect(paste).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`/bills/${id}/receipt$`));

  // The handed-off entry was consumed, not duplicated: one Back leaves the Receipt step.
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`/bills/${id}/people$`));
});

test("Cancel stops a scan in flight, and ✕ closes without writing", async ({ page }) => {
  await openReceipt(page, [{ id: "old", name: "Old item", priceCents: 500 }]);
  const sheet = await openScan(page);
  await sheet.getByLabel("Receipt photo").setInputFiles(PHOTO);
  await sheet.getByRole("button", { name: "Cancel" }).click();
  await expect(sheet.getByRole("button", { name: "Choose photo" })).toBeVisible();

  await sheet.getByRole("button", { name: "Close" }).click();
  await expect(sheet).toBeHidden();
  await expect(page).not.toHaveURL(/\?sheet=/);
  const items = page.getByRole("list", { name: "Items", exact: true }).getByRole("listitem");
  await expect(items).toHaveCount(1);
  await expect(items.first()).toContainText("Old item");
});
