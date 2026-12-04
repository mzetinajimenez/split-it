import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { seedBill } from "./helpers/seed";

// Paste-receipt import (#17), driven on the real Receipt step (#16) with a seeded bill.

const RESTAURANT = readFileSync("lib/receipt/fixtures/restaurant.txt", "utf8");

async function openReceipt(page: Page, withItem = false) {
  const id = await seedBill(page, {
    title: "Paste bill",
    items: withItem ? [{ id: "old", name: "Old item", quantity: 1, priceCents: 500, claims: {} }] : [],
  });
  await page.goto(`/bills/${id}/receipt`);
}

async function pasteAndParse(page: Page, text: string) {
  await page.getByRole("button", { name: "Paste receipt" }).click();
  const sheet = page.getByRole("dialog", { name: "Paste receipt" });
  await expect(sheet).toBeVisible();
  await sheet.getByPlaceholder("Paste your receipt here").fill(text);
  await sheet.getByRole("button", { name: "Parse" }).click();
  const review = page.getByRole("dialog", { name: "Review items" });
  await expect(review).toBeVisible();
  return review;
}

test("paste → review → uncheck one, edit one price → Add", async ({ page }) => {
  await openReceipt(page);
  const review = await pasteAndParse(page, RESTAURANT);

  await expect(review.getByRole("button", { name: "Add 8 items" })).toBeVisible();
  await review.getByRole("checkbox", { name: "Include Sparkling Water" }).uncheck();
  await review.getByLabel("Price, row 1").fill("15.00");
  await expect(review.getByText("16 lines ignored")).toBeVisible();

  // Nothing is written before Add.
  await expect(page.getByRole("list", { name: "Items", exact: true })).toHaveCount(0);

  await review.getByRole("button", { name: "Add 7 items" }).click();
  await expect(review).toBeHidden();
  await expect(page).not.toHaveURL(/\?sheet=/);

  const items = page.getByRole("list", { name: "Items", exact: true }).getByRole("listitem");
  await expect(items).toHaveCount(7);
  await expect(items.first()).toContainText("Burrata");
  await expect(items.first()).toContainText("$15.00");
  await expect(page.getByText("Sparkling Water")).toHaveCount(0);
  await expect(page.getByLabel("Tax", { exact: true })).toHaveValue("15.62");
  await expect(page.getByText("Added 7 items")).toBeVisible();
});

test("Back with the sheet open just closes it and writes nothing", async ({ page }) => {
  await openReceipt(page);
  const review = await pasteAndParse(page, RESTAURANT);
  await page.goBack();
  await expect(review).toBeHidden();
  await expect(page.getByRole("button", { name: "Paste receipt" })).toBeVisible();
  await expect(page.getByRole("list", { name: "Items", exact: true })).toHaveCount(0);
  await expect(page.getByLabel("Tax", { exact: true })).toHaveValue("");
});

test("an existing bill asks append or replace; replace confirms first", async ({ page }) => {
  await openReceipt(page, true);
  await expect(page.getByText("Old item")).toBeVisible();
  const review = await pasteAndParse(page, "Soup 4.00\nBread 2.00\nTotal 6.00");
  await review.getByLabel("Replace them").check();
  await review.getByRole("button", { name: "Add 2 items" }).click();
  const confirm = page.getByRole("alertdialog");
  await expect(confirm).toBeVisible();
  await expect(page.getByText("Soup")).toHaveCount(0);
  await confirm.getByRole("button", { name: "Replace" }).click();
  await expect(review).toBeHidden();
  const items = page.getByRole("list", { name: "Items", exact: true }).getByRole("listitem");
  await expect(items).toHaveCount(2);
  await expect(page.getByText("Old item")).toHaveCount(0);
});

test("a negative line becomes a discount, not an item", async ({ page }) => {
  await openReceipt(page);
  const review = await pasteAndParse(page, "Burger 12.00\nHappy hour -3.00");
  await expect(review.getByText("Discount", { exact: true })).toBeVisible();
  await review.getByRole("button", { name: "Add 1 item" }).click();
  await expect(review).toBeHidden();
  await expect(page.getByRole("list", { name: "Items", exact: true }).getByRole("listitem")).toHaveCount(1);
});

// #65: the parser's reconciliation check surfaces in review as one `attention` line.
const MISMATCH = /These items add up to .* but the receipt’s (sub)?total is/;

test("items that don't add up to the printed subtotal show the mismatch line", async ({ page }) => {
  await openReceipt(page);
  // OCR-style text: a wrapped price, an S-for-$ confusable and a mangled subtotal label.
  const review = await pasteAndParse(page, "Oyster Plate\n   S18.00\nClam Chowder 1O.50\nSubtota] 31.00\nTota1 33.48");
  await expect(review.getByLabel("Price, row 1")).toHaveValue("18.00");
  await expect(review.getByLabel("Price, row 2")).toHaveValue("10.50");
  await expect(review.getByText(MISMATCH)).toHaveText(
    "These items add up to $28.50 but the receipt’s subtotal is $31.00. Check the prices before adding.",
  );
});

test("items that add up to the printed subtotal show no mismatch line", async ({ page }) => {
  await openReceipt(page);
  const review = await pasteAndParse(page, "Oyster Plate\n   S18.00\nClam Chowder 1O.50\nSubtota] 28.50\nTota1 30.80");
  await expect(review.getByRole("button", { name: "Add 2 items" })).toBeVisible();
  await expect(review.getByText(MISMATCH)).toHaveCount(0);
});

test("a grocery receipt with no subtotal is checked against its total", async ({ page }) => {
  await openReceipt(page);
  // Tax-flag letters after the price, and a Z read for a 2.
  const review = await pasteAndParse(page, "Oat Milk 4.29N\nRye Crackers 3.99 T\nGinger Chews 9.Z9N\nBALANCE DUE 19.57");
  await expect(review.getByRole("button", { name: "Add 3 items" })).toBeVisible();
  await expect(review.getByLabel("Price, row 3")).toHaveValue("9.29");
  await expect(review.getByText(MISMATCH)).toHaveText(
    "These items add up to $17.57 but the receipt’s total is $19.57. Check the prices before adding.",
  );
});

test("the paste sheet suggests Live Text and Google Lens", async ({ page }) => {
  await openReceipt(page);
  await page.getByRole("button", { name: "Paste receipt" }).click();
  const box = page.getByRole("dialog", { name: "Paste receipt" }).getByPlaceholder("Paste your receipt here");
  await expect(box).toHaveAccessibleDescription(/Scan Text.*Google Lens/);
});
