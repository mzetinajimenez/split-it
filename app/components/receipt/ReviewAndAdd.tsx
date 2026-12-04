"use client";

// ReviewAndAdd: the shared tail of the paste and scan sheets (#66). It shows DraftReview for
// a ParsedReceipt and, on Add, commits the user's choices to the bill: append or replace the
// existing items (with a ConfirmBox before a replace), then tax, tip, discounts and the
// printed subtotal/total. Nothing is written before Add. A failed write toasts and leaves
// the sheet open.

import { useState, type ReactNode } from "react";
import { ConfirmBox } from "@/app/components/ConfirmBox";
import { toast } from "@/app/components/Toast";
import DraftReview, { type DraftTotals } from "@/app/components/receipt/DraftReview";
import { addItems, removeItem, setTax, setTip, updateBill, upsertAdjustment } from "@/lib/repo";
import type { Bill, ItemInput, ParsedReceipt } from "@/lib/types";

export type CommitMode = "append" | "replace";

/**
 * Write reviewed drafts to a bill. One transaction for the items; in replace mode the old
 * rows go only after the new ones are safely in, so a failure can never leave the bill
 * emptier than it started.
 */
export async function commitDrafts(bill: Bill, items: ItemInput[], totals: DraftTotals, mode: CommitMode) {
  const billId = bill.id;
  await addItems(billId, items);
  if (mode === "replace") {
    for (const item of bill.items) await removeItem(billId, item.id);
  }
  if (totals.taxCents !== undefined) await setTax(billId, { type: "amount", cents: totals.taxCents });
  if (totals.tipCents !== undefined) {
    await setTip(billId, {
      value: { type: "amount", cents: totals.tipCents },
      basis: "pretax",
      split: "proportional",
    });
  }
  for (const d of totals.discounts) {
    await upsertAdjustment(billId, {
      kind: "discount",
      label: d.label,
      value: { type: "amount", cents: d.cents },
      split: "proportional",
    });
  }
  const { subtotalCents, totalCents } = totals.printed;
  if (subtotalCents !== undefined || totalCents !== undefined) {
    await updateBill(billId, {
      printed: {
        ...bill.printed,
        ...(subtotalCents !== undefined ? { subtotalCents } : {}),
        ...(totalCents !== undefined ? { totalCents } : {}),
      },
    });
  }
}

export default function ReviewAndAdd({
  bill,
  parsed,
  onAdded,
  children,
}: {
  bill: Bill;
  parsed: ParsedReceipt;
  /** Called after a successful commit (the host closes its sheet). */
  onAdded: () => void;
  /** Extra actions under the review (e.g. "Edit pasted text"). */
  children?: ReactNode;
}) {
  const existing = bill.items;
  const [mode, setMode] = useState<CommitMode>("append");
  const [pending, setPending] = useState<{ items: ItemInput[]; totals: DraftTotals } | null>(null);
  const [busy, setBusy] = useState(false);

  async function commit(items: ItemInput[], totals: DraftTotals) {
    setBusy(true);
    try {
      await commitDrafts(bill, items, totals, mode);
      onAdded();
      toast(`Added ${items.length} ${items.length === 1 ? "item" : "items"}`);
    } catch {
      setBusy(false);
      setPending(null);
      toast("Couldn’t add the items", true);
    }
  }

  function handleConfirm(items: ItemInput[], totals: DraftTotals) {
    if (mode === "replace" && existing.length > 0) setPending({ items, totals });
    else void commit(items, totals);
  }

  if (pending) {
    return (
      <ConfirmBox
        className="my-2"
        message={`Replace the ${existing.length} ${existing.length === 1 ? "item" : "items"} already on this bill? Their claims will be lost.`}
        confirmLabel="Replace"
        busy={busy}
        onCancel={() => setPending(null)}
        onConfirm={() => void commit(pending.items, pending.totals)}
      />
    );
  }

  return (
    <div className="flex flex-col gap-4 pb-2">
      {existing.length > 0 ? (
        <fieldset className="flex flex-col rounded-sm border border-rule p-3">
          <legend className="px-1 text-sm font-medium text-ink">
            This bill already has {existing.length} {existing.length === 1 ? "item" : "items"}
          </legend>
          {(["append", "replace"] as const).map((m) => (
            <label key={m} className="flex min-h-11 items-center gap-3 text-sm text-ink">
              <input
                type="radio"
                name="paste-mode"
                checked={mode === m}
                onChange={() => setMode(m)}
                className="size-5 accent-accent"
              />
              {m === "append" ? "Add to them" : "Replace them"}
            </label>
          ))}
        </fieldset>
      ) : null}
      <DraftReview parsed={parsed} currency={bill.currency} busy={busy} onConfirm={handleConfirm} />
      {children}
    </div>
  );
}
