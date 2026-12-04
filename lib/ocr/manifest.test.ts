import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { downloadSizeLabel, OCR_DOWNLOAD_BYTES, OCR_FILES } from "@/lib/ocr/manifest";

const root = join(__dirname, "..", "..");
const sha256 = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");
const sources = readFileSync(join(root, "public", "ocr", "SOURCES.md"), "utf8");

describe("scanner file manifest", () => {
  for (const [key, file] of Object.entries(OCR_FILES)) {
    it(`${key}: the file in public/ matches its pinned size and sha256`, () => {
      const buf = readFileSync(join(root, "public", file.url));
      expect(buf.length).toBe(file.bytes);
      expect(sha256(buf)).toBe(file.sha256);
    });

    it(`${key}: SOURCES.md lists the same size and sha256`, () => {
      const path = file.url.replace(/^\/ocr\//, "");
      const row = sources.split("\n").find((l) => l.startsWith(`| \`${path}\``));
      expect(row, `a SOURCES.md row for ${path}`).toBeDefined();
      expect(row).toContain(`| ${file.bytes} |`);
      expect(row).toContain(`\`${file.sha256}\``);
    });
  }

  it("the self-hosted wasm is the installed onnxruntime-web's own build", () => {
    // Its `exports` map hides package.json from require.resolve: read node_modules directly.
    const pkgDir = join(root, "node_modules", "onnxruntime-web");
    const pinned = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { dependencies: Record<string, string> })
      .dependencies["onnxruntime-web"];
    const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as { version: string };
    const installed = readFileSync(join(pkgDir, "dist", "ort-wasm-simd-threaded.wasm"));
    expect(sha256(installed), `public/ocr wasm vs onnxruntime-web@${pkg.version}`).toBe(OCR_FILES.wasm.sha256);
    expect(pkg.version).toBe(pinned);
    expect(sources).toContain(`${pkg.version} (same as \`package.json\`)`);
  });

  it("labels the first download in whole megabytes", () => {
    expect(downloadSizeLabel(36_392_129)).toBe("about 36 MB");
    expect(downloadSizeLabel(100)).toBe("about 1 MB");
    expect(OCR_DOWNLOAD_BYTES).toBe(Object.values(OCR_FILES).reduce((s, f) => s + f.bytes, 0));
  });
});
