// lib/ocr/protocol.ts: messages between the Scan sheet and the OCR Web Worker (#66).

import type { TextBox } from "@/lib/ocr/types";

/** Main thread → worker: read this photo. */
export interface ScanRequest {
  type: "scan";
  file: Blob;
}

/** Why a scan failed, in words the sheet can show. */
export type ScanErrorCode =
  /** The file isn't an image the browser can decode. */
  | "decode"
  /** A scanner file couldn't be downloaded (offline on first use, server error). */
  | "download"
  /** The engine failed to load or run (wasm, model, or memory). */
  | "engine";

export type ScanMessage =
  /** First use only: bytes fetched so far of `total` still to fetch. */
  | { type: "download"; loaded: number; total: number }
  /** Reading boxes: `done` of `total` text boxes recognised (total 0 = still detecting). */
  | { type: "reading"; done: number; total: number }
  /**
   * The recognised boxes, not yet grouped into rows: the sheet groups them, so it can try
   * the column-aware fallback when the default grouping doesn't reconcile (#71).
   */
  | { type: "done"; boxes: TextBox[] }
  | { type: "error"; code: ScanErrorCode; detail?: string };
