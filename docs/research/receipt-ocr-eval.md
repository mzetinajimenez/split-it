# Receipt OCR evaluation (#29 Phase A)

Numbers only. The photos and their text stay private in the owner's Drive: this repo is
public, so no receipt text, photo or crop is reproduced here. Source:
[#29 results](https://github.com/mzetinajimenez/split-it/issues/29#issuecomment-7401248687).

## Corpus

7 phone photos of 6 receipts, 45 line items in all. Ground truth was read by hand, and every
receipt's items add up exactly to its printed subtotal.

| Kind | Photos |
|---|---|
| Crisp thermal check, good light | 2 |
| Dim-light check (one a curled card slip) | 2 |
| Tilted receipt, prices about half a line below their names | 1 |
| Dim bar check in a presenter folder | 1 |
| Crumpled Japanese receipt (JPY) | 1 |

Each engine's text went through `parseReceipt` from `main`.

- **Right:** correct name and line price.
- **Wrong:** a recognisable item with the wrong price or a garbled name.
- **Invented:** a draft that isn't on the receipt.

## Results

| Pipeline | Items right | Wrong | Invented | Subtotal/tax/total right | Download (gzip, once) |
|---|---|---|---|---|---|
| Tesseract.js 7, `eng` best_int, raw photo | 6–7/45 (≤ 16%) | 0–3 | 1–4 | ≤ 5/20 | ≈ 4.5 MB |
| Tesseract.js 7, grayscale + autocontrast, 3000 px, PSM 3 (best) | 20/45 (44%) | 2 | 2 | 6/20 | ≈ 4.5 MB |
| PaddleOCR mobile (PP-OCRv3 det + rec, ONNX) + box→row rebuild | 32/45 (71%) | 1 | 1 | 12/20 | ≈ 12 MB models + ≈ 3.8 MB ort wasm |
| …same + 2 parser fixes (wrapped price; `S`→`$` in prices) | 36/45 (80%) | 1 | 1 | 13/20 | same |

- **Tesseract:** 20/20 on the two crisp checks, 0 on everything dim, curled or tilted.
- **PaddleOCR + parser fixes:** 5–6 of 7 on the dim checks; 2/4 on the dim bar check and on
  the tilted receipt.
- **Japanese:** 0/3 for both engines (PP-OCRv3 recognition has no kana). Without that
  receipt, PaddleOCR + fixes scores 36/42 (86%).
- **Preprocessing:** ≤ 2000 px, grayscale and autocontrast give the same accuracy as the
  full-resolution photo, 2–10× faster.
- **Timing:** 1–3 s per receipt on a server CPU with native onnxruntime.

## What the remaining misses show

- **Tilted, offset prices:** one item took its neighbour's price at full confidence, and
  tax and total swapped. A reconciliation check (Σ items vs printed subtotal, #65) catches
  this in review.
- **OCR-mangled totals keyword** (a tip line misread): it became an invented item. Fuzzy
  totals keywords (#65) fix it.
- **Missing decimal point:** the item is dropped, not invented: the safe failure.

## Decision and what shipped

Owner decision: on-device **PaddleOCR through onnxruntime-web**; the paid vision fallback is
parked (spec §9.3).

Phase B (#66) ships **PP-OCRv5 mobile** detection + multilingual recognition (which covers
Japanese) rather than the evaluated PP-OCRv3 set. Its first-use download is larger:

| File | Bytes | gzip |
|---|---:|---:|
| PP-OCRv5 mobile detection | 4,819,576 | ≈ 4.5 MB |
| PP-OCRv5 mobile recognition (multilingual) | 16,631,306 | ≈ 14.1 MB |
| Dictionary | 92,395 | ≈ 0.05 MB |
| onnxruntime-web wasm (1.31.1) | 14,848,852 | ≈ 3.8 MB |
| **Total** | **36,392,129** | **≈ 22.4 MB** |

The corpus score for PP-OCRv5 is the coordinator's check on the #66 PR (private corpus,
production build, after #65's parser fixes are merged in): it must reach at least 36/45
items right with at most 1 invented item. Phone timings (first and repeat scan) are an
owner device check after merge, noted on #29.
