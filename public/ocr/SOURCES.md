# Scanner files: sources, versions, licenses

The **Scan receipt** sheet (#66, spec §9.3) runs PaddleOCR on the phone. Everything it
downloads is served from this folder, same origin, and kept in Cache Storage (`ocr-v1`)
after the first scan. Nothing is fetched from a third party at runtime.

Every file is pinned by sha256. `lib/ocr/manifest.ts` carries the same sizes and hashes,
the worker checks each download against them, and `lib/ocr/manifest.test.ts` fails if a
file here drifts from this table.

| File | What | Upstream | Version | License | Bytes | sha256 |
|---|---|---|---|---|---|---|
| `models/ch_PP-OCRv5_det_mobile.onnx` | Text detection (DB) | [PaddleOCR](https://github.com/PaddlePaddle/PaddleOCR) PP-OCRv5_mobile_det, ONNX export by [RapidAI/RapidOCR](https://github.com/RapidAI/RapidOCR) | PP-OCRv5 mobile | Apache-2.0 | 4819576 | `4d97c44a20d30a81aad087d6a396b08f786c4635742afc391f6621f5c6ae78ae` |
| `models/ch_PP-OCRv5_rec_mobile.onnx` | Text recognition (multilingual: Chinese, English, Japanese, …) | PaddleOCR PP-OCRv5_mobile_rec, ONNX export by RapidAI/RapidOCR | PP-OCRv5 mobile | Apache-2.0 | 16631306 | `5825fc7ebf84ae7a412be049820b4d86d77620f204a041697b0494669b1742c5` |
| `models/ppocrv5_dict.txt` | Recognition dictionary (18,383 characters, CRLF) | PaddleOCR `ppocrv5_dict.txt` | PP-OCRv5 | Apache-2.0 | 92395 | `1ea29636956177e400af712d9782e7693f3fb25f98617bed10479d2965a836fd` |
| `ort-wasm-simd-threaded.wasm` | ONNX Runtime Web, plain wasm build (no WebGPU/JSEP/asyncify) | [onnxruntime-web](https://www.npmjs.com/package/onnxruntime-web) `dist/` | 1.31.1 (same as `package.json`) | MIT | 14848852 | `4b884c203b0fa48d057be3332c65513ff85aa3c5bddd6946acc0fab7ecda001d` |

## How the model files were obtained

Hugging Face and ModelScope aren't reachable from the build environment, so the three
model files were taken from a package-registry tarball and checked against the upstream
hashes:

1. Downloaded the PyPI wheel `onnxocr-4.0.0-py3-none-any.whl` (Apache-2.0,
   [jingsongliujing/OnnxOCR](https://github.com/jingsongliujing/OnnxOCR)), which bundles
   the RapidOCR PP-OCRv5 ONNX exports under `onnxocr/models/ppocrv5/` (`det/det.onnx`,
   `rec/rec.onnx`, `ppocrv5_dict.txt`). It was not added as a dependency.
2. Checked the two models against the sha256 values RapidAI publishes for
   `ch_PP-OCRv5_det_mobile` and `ch_PP-OCRv5_rec_mobile` in `rapidocr/default_models.yaml`
   of the PyPI wheel `rapidocr-3.10.0`: both match byte for byte.
3. Renamed them to RapidOCR's model keys. The files themselves are unmodified.

The wasm file is copied unmodified from the `onnxruntime-web@1.31.1` npm package, which is
a dependency; `lib/ocr/manifest.test.ts` checks that it matches the installed package, so a
version bump can't leave a stale copy here.

## Licenses

- PP-OCRv5 models and dictionary: Apache License 2.0, © PaddlePaddle Authors; ONNX
  conversion © RapidAI. Full text: [`LICENSE-Apache-2.0.txt`](LICENSE-Apache-2.0.txt).
- ONNX Runtime Web: MIT, © Microsoft Corporation. Full text:
  [`LICENSE-onnxruntime-MIT.txt`](LICENSE-onnxruntime-MIT.txt).

## Updating

Replace the file, update this table and `lib/ocr/manifest.ts` together, and bump
`OCR_CACHE` (`ocr-v1` → `ocr-v2`) so phones fetch the new file instead of reusing the
cached one.
