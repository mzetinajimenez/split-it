"use client";

// The Scan sheet's body (#66, spec §9.3): photo → on-device OCR → DraftReview → Add.
//
//   pick → (first use only) download → reading → review
//                     ↘ error: a plain message + "Paste text instead"
//
// The engine runs in a Web Worker (ocr.worker.ts) created per scan; Cancel, ✕, Escape and
// Back all terminate it. Nothing is written to the bill until Add (ReviewAndAdd, shared with
// the paste sheet). The photo never leaves the phone: the worker only fetches the scanner's
// own files from this origin.

import { useEffect, useRef, useState } from "react";
import Sheet from "@/app/components/Sheet";
import { Button } from "@/app/components/ui";
import ReviewAndAdd from "@/app/components/receipt/ReviewAndAdd";
import { useBill } from "@/lib/hooks";
import { minorDigits } from "@/lib/money";
import { downloadSizeLabel } from "@/lib/ocr/manifest";
import type { ScanErrorCode, ScanMessage, ScanRequest } from "@/lib/ocr/protocol";
import { parseScannedBoxes } from "@/lib/ocr/rows";
import { withSheet } from "@/lib/sheetParam";
import type { ParsedReceipt } from "@/lib/types";

type Phase =
  | { name: "pick" }
  | { name: "download"; loaded: number; total: number }
  | { name: "reading"; done: number; total: number }
  | { name: "review"; parsed: ParsedReceipt }
  | { name: "error"; message: string };

const ERRORS: Record<ScanErrorCode | "empty", string> = {
  decode: "That file couldn’t be opened as a photo.",
  download: "The scanner couldn’t be downloaded. Check your connection and try again.",
  engine: "The scanner stopped before it finished reading the photo.",
  empty: "No receipt lines were found in that photo.",
};

const PRIVACY = "Your photo stays on this phone.";

function Progress({ label, value }: { label: string; value: number | null }) {
  return (
    <div className="flex flex-col gap-2">
      <p className="text-sm text-ink" aria-live="polite">
        {label}
      </p>
      <div
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={value === null ? undefined : Math.round(value * 100)}
        className="h-2 overflow-hidden rounded-full bg-ground-deep"
      >
        <div
          className={value === null ? "h-full w-1/3 animate-pulse bg-accent" : "h-full bg-accent transition-[width]"}
          style={value === null ? undefined : { width: `${Math.round(value * 100)}%` }}
        />
      </div>
    </div>
  );
}

export default function ScanReceiptBody({ billId, onClose }: { billId: string; onClose: () => void }) {
  const bill = useBill(billId);
  const currency = bill?.currency ?? "USD";
  const [phase, setPhase] = useState<Phase>({ name: "pick" });
  const inputRef = useRef<HTMLInputElement>(null);
  const workerRef = useRef<Worker | null>(null);

  function stopWorker() {
    workerRef.current?.terminate();
    workerRef.current = null;
  }

  // ✕, Escape and Back unmount the body: stop any scan in flight with it.
  useEffect(() => stopWorker, []);

  function scan(file: File) {
    stopWorker();
    setPhase({ name: "reading", done: 0, total: 0 });
    const worker = new Worker(new URL("./ocr.worker.ts", import.meta.url), { type: "module" });
    workerRef.current = worker;
    worker.onmessage = (e: MessageEvent<ScanMessage>) => {
      if (workerRef.current !== worker) return;
      const m = e.data;
      if (m.type === "download") setPhase({ name: "download", loaded: m.loaded, total: m.total });
      else if (m.type === "reading") setPhase({ name: "reading", done: m.done, total: m.total });
      else if (m.type === "error") {
        console.error(`Scan failed (${m.code}):`, m.detail);
        stopWorker();
        setPhase({ name: "error", message: ERRORS[m.code] });
      } else {
        stopWorker();
        const parsed = parseScannedBoxes(m.boxes, { minorDigits: minorDigits(currency) });
        const found =
          parsed.items.length > 0 || Object.values(parsed.totals).some((v) => v !== undefined);
        setPhase(found ? { name: "review", parsed } : { name: "error", message: ERRORS.empty });
      }
    };
    worker.onerror = () => {
      if (workerRef.current !== worker) return;
      stopWorker();
      setPhase({ name: "error", message: ERRORS.engine });
    };
    worker.postMessage({ type: "scan", file } satisfies ScanRequest);
  }

  function cancel() {
    stopWorker();
    setPhase({ name: "pick" });
  }

  function choosePhoto() {
    inputRef.current?.click();
  }

  function pasteInstead() {
    // Swap this sheet's history entry for the paste sheet's, in place (the patched global,
    // read at call time): the scan entry is reused rather than a second one pushed.
    window.history.replaceState(null, "", withSheet(window.location.search, "paste"));
  }

  const title = phase.name === "review" ? "Review items" : "Scan receipt";

  return (
    <Sheet title={title} onClose={onClose}>
      {/* No `capture`: iOS then offers both the camera and the photo library. */}
      <input
        ref={inputRef}
        type="file"
        accept="image/*"
        aria-label="Receipt photo"
        className="sr-only"
        tabIndex={-1}
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) scan(file);
        }}
      />

      {phase.name === "pick" ? (
        <div className="flex flex-col gap-4 pb-2">
          <p className="text-sm text-ink">
            Take a photo of the receipt, or pick one from your library. You’ll check every item before
            it’s added.
          </p>
          <Button variant="primary" size="lg" onClick={choosePhoto}>
            Choose photo
          </Button>
          <p className="text-sm text-ink-muted">{PRIVACY}</p>
        </div>
      ) : phase.name === "download" ? (
        <div className="flex flex-col gap-4 pb-2">
          <Progress
            label={`Downloading the scanner (${downloadSizeLabel()}, once)…`}
            value={phase.total > 0 ? phase.loaded / phase.total : null}
          />
          <p className="text-sm text-ink-muted">{PRIVACY}</p>
          <Button variant="ghost" onClick={cancel}>
            Cancel
          </Button>
        </div>
      ) : phase.name === "reading" ? (
        <div className="flex flex-col gap-4 pb-2">
          <Progress label="Reading the receipt…" value={phase.total > 0 ? phase.done / phase.total : null} />
          <p className="text-sm text-ink-muted">{PRIVACY}</p>
          <Button variant="ghost" onClick={cancel}>
            Cancel
          </Button>
        </div>
      ) : phase.name === "error" ? (
        <div className="flex flex-col gap-4 pb-2">
          <p role="alert" className="text-sm text-ink">
            {phase.message}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button variant="primary" className="flex-1" onClick={pasteInstead}>
              Paste text instead
            </Button>
            <Button variant="secondary" className="flex-1" onClick={choosePhoto}>
              Try another photo
            </Button>
          </div>
        </div>
      ) : bill ? (
        <ReviewAndAdd bill={bill} parsed={phase.parsed} onAdded={onClose}>
          <Button variant="ghost" onClick={choosePhoto}>
            Scan another photo
          </Button>
        </ReviewAndAdd>
      ) : null}
    </Sheet>
  );
}
