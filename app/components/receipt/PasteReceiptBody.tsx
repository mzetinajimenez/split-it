"use client";

// The sheet body, split out of PasteReceiptSheet so the Receipt page only pays for the
// button up front; the parser, repo (zod) and DraftReview load when the sheet first opens.
// Review and commit are shared with the scan sheet (ReviewAndAdd).

import { useState } from "react";
import Sheet from "@/app/components/Sheet";
import { toast } from "@/app/components/Toast";
import { Button } from "@/app/components/ui";
import ReviewAndAdd from "@/app/components/receipt/ReviewAndAdd";
import { useBill } from "@/lib/hooks";
import { minorDigits } from "@/lib/money";
import { parseReceipt } from "@/lib/receipt/parse";
import type { ParsedReceipt } from "@/lib/types";

export default function PasteReceiptBody({ billId, onClose }: { billId: string; onClose: () => void }) {
  const bill = useBill(billId);
  const currency = bill?.currency ?? "USD";

  const [text, setText] = useState("");
  const [parsed, setParsed] = useState<ParsedReceipt | null>(null);
  const canPaste = typeof navigator !== "undefined" && typeof navigator.clipboard?.readText === "function";

  async function pasteFromClipboard() {
    try {
      const clip = await navigator.clipboard.readText();
      if (clip) setText(clip);
    } catch {
      toast("Couldn’t read the clipboard. Paste into the box instead.", true);
    }
  }

  return (
    <Sheet title={parsed ? "Review items" : "Paste receipt"} onClose={onClose}>
      {parsed === null ? (
        <div className="flex flex-col gap-3 pb-2">
          <label htmlFor="paste-receipt-text" className="sr-only">
            Receipt text
          </label>
          <textarea
            id="paste-receipt-text"
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="Paste your receipt here"
            aria-describedby="paste-receipt-tip"
            rows={9}
            className="w-full rounded-sm border border-rule-strong bg-raised p-3 font-mono text-base text-ink placeholder:text-ink-muted focus-visible:border-ink"
          />
          <p id="paste-receipt-tip" className="text-sm text-ink-muted">
            Tip: on iPhone, tap the box and choose Scan Text. On Android, copy the text with Google Lens.
          </p>
          <div className="flex flex-wrap gap-2">
            {canPaste ? (
              <Button variant="secondary" onClick={pasteFromClipboard}>
                Paste from clipboard
              </Button>
            ) : null}
            <Button
              variant="primary"
              className="flex-1"
              disabled={text.trim() === ""}
              onClick={() => setParsed(parseReceipt(text, { minorDigits: minorDigits(currency) }))}
            >
              Parse
            </Button>
          </div>
        </div>
      ) : bill ? (
        <ReviewAndAdd bill={bill} parsed={parsed} onAdded={onClose}>
          <Button variant="ghost" onClick={() => setParsed(null)}>
            Edit pasted text
          </Button>
        </ReviewAndAdd>
      ) : null}
    </Sheet>
  );
}
