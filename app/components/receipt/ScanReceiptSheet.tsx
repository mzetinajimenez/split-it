"use client";

// "Scan receipt": a button plus the `?sheet=scan` sheet it opens (#66). It sits beside
// "Paste receipt" on the Receipt step, inside the page's <Suspense> (useSheetParam needs it).
//
// The body is a lazy chunk, and the OCR engine is a Web Worker the body starts, so the
// Receipt page pays only for this button up front.

import dynamic from "next/dynamic";
import { Button } from "@/app/components/ui";
import { useSheetParam } from "@/lib/useSheetParam";

const ScanReceiptBody = dynamic(() => import("@/app/components/receipt/ScanReceiptBody"));

/** A camera body with a lens. Same stroke style as the ui.tsx glyphs. */
function CameraGlyph() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="square"
      strokeLinejoin="miter"
      aria-hidden
      focusable="false"
      className="size-5 shrink-0"
    >
      <path d="M3 7.5h4l1.5-2.5h7L17 7.5h4V19H3z" />
      <circle cx="12" cy="13" r="3.5" />
    </svg>
  );
}

export default function ScanReceiptSheet({ billId }: { billId: string }) {
  const { open, openSheet, closeSheet, handOff } = useSheetParam("scan");
  return (
    <>
      <Button variant="secondary" icon={<CameraGlyph />} onClick={openSheet}>
        Scan receipt
      </Button>
      {open ? <ScanReceiptBody billId={billId} onClose={closeSheet} onPasteInstead={() => handOff("paste")} /> : null}
    </>
  );
}
