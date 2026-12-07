import { describe, expect, it, vi } from "vitest";
import {
  MAX_VISION_PAGES,
  extractDocx,
  extractImagesSource,
  extractPdf,
  extractTextSource,
  hasDocxDocumentXml,
} from "./exam-import.extractor.js";
import type { OpenRouterClient } from "../ai-gateway/openrouter.client.js";
import { AiSettingsModel, buildDefaultAiSettings } from "../ai-gateway/ai-settings.model.js";
import { AiUsageLogModel } from "../ai-gateway/ai-usage-log.model.js";
import { env } from "../../config/env.js";

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      const mask = -(crc & 1);
      crc = (crc >>> 1) ^ (0xedb88320 & mask);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const crc = crc32(entry.data);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(0, 8); // stored (no compression)
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(entry.data.length, 18);
    localHeader.writeUInt32LE(entry.data.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, entry.data);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(entry.data.length, 20);
    centralHeader.writeUInt32LE(entry.data.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + entry.data.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function makeSampleDocxBuffer(documentXmlBody: string): Buffer {
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`;

  const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

  const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>${documentXmlBody}</w:body>
</w:document>`;

  return buildZip([
    { name: "[Content_Types].xml", data: Buffer.from(contentTypes, "utf8") },
    { name: "_rels/.rels", data: Buffer.from(rels, "utf8") },
    { name: "word/document.xml", data: Buffer.from(docXml, "utf8") },
  ]);
}

function escapePdfLiteral(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

function makePdfBuffer(pageTexts: string[]): Buffer {
  // Objects: 1=Catalog, 2=Pages, 3=Font, then pairs (Page, Content) per page
  const objects: string[] = [];
  const pageObjNums: number[] = [];

  for (let i = 0; i < pageTexts.length; i++) {
    pageObjNums.push(4 + i * 2);
  }

  objects.push("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
  objects.push(
    `2 0 obj\n<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(" ")}] /Count ${pageTexts.length} >>\nendobj\n`
  );
  objects.push(
    "3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n"
  );

  for (let i = 0; i < pageTexts.length; i++) {
    const pageObj = 4 + i * 2;
    const contentObj = pageObj + 1;
    const text = escapePdfLiteral(pageTexts[i]);
    const stream = `BT\n/F1 12 Tf\n72 720 Td\n(${text}) Tj\nET`;

    objects.push(
      `${pageObj} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObj} 0 R >>\nendobj\n`
    );
    objects.push(
      `${contentObj} 0 obj\n<< /Length ${Buffer.byteLength(stream, "utf8")} >>\nstream\n${stream}\nendstream\nendobj\n`
    );
  }

  const header = "%PDF-1.4\n";
  const parts: string[] = [header];
  const offsets: number[] = [0];
  let byteLen = Buffer.byteLength(header, "utf8");

  for (const obj of objects) {
    offsets.push(byteLen);
    parts.push(obj);
    byteLen += Buffer.byteLength(obj, "utf8");
  }

  const xrefOffset = byteLen;
  const xrefLines = [`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`];
  for (let i = 1; i <= objects.length; i++) {
    xrefLines.push(`${String(offsets[i]).padStart(10, "0")} 00000 n \n`);
  }
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  return Buffer.from([...parts, ...xrefLines, trailer].join(""), "utf8");
}

function makeMockVisionClient(responseText: string): OpenRouterClient {
  return {
    chatCompletion: vi.fn().mockResolvedValue({
      content: responseText,
      model: "google/gemini-3.5-flash",
      usage: { promptTokens: 100, completionTokens: 50, costUsd: 0.001 },
      latencyMs: 120,
    }),
  } as unknown as OpenRouterClient;
}

describe("exam-import.extractor", () => {
  describe("DOCX ZIP & word/document.xml guard + mammoth extraction", () => {
    it("detects word/document.xml in valid DOCX ZIP and rejects non-DOCX ZIPs", () => {
      const validDocx = makeSampleDocxBuffer("<w:p><w:r><w:t>Hello IELTS</w:t></w:r></w:p>");
      expect(hasDocxDocumentXml(validDocx)).toBe(true);

      const zipWithoutDocXml = buildZip([
        { name: "hello.txt", data: Buffer.from("not a docx", "utf8") },
      ]);
      expect(hasDocxDocumentXml(zipWithoutDocXml)).toBe(false);
      expect(hasDocxDocumentXml(Buffer.from("plain text"))).toBe(false);
    });

    it("throws IMPORT_PARSE_FAILED when DOCX lacks word/document.xml or has invalid header", async () => {
      const zipWithoutDocXml = buildZip([
        { name: "word/styles.xml", data: Buffer.from("<styles/>", "utf8") },
      ]);

      await expect(extractDocx(zipWithoutDocXml)).rejects.toMatchObject({
        errorCode: "IMPORT_PARSE_FAILED",
      });
      await expect(extractDocx(Buffer.from("not a zip"))).rejects.toMatchObject({
        errorCode: "IMPORT_PARSE_FAILED",
      });
    });

    it("extracts HTML with <table> and raw text from a valid DOCX", async () => {
      const docxBuf = makeSampleDocxBuffer(`
        <w:p><w:r><w:t>Reading Passage 1: Urban Cooling</w:t></w:r></w:p>
        <w:tbl>
          <w:tr>
            <w:tc><w:p><w:r><w:t>Method</w:t></w:r></w:p></w:tc>
            <w:tc><w:p><w:r><w:t>Effect</w:t></w:r></w:p></w:tc>
          </w:tr>
          <w:tr>
            <w:tc><w:p><w:r><w:t>Green roofs</w:t></w:r></w:p></w:tc>
            <w:tc><w:p><w:r><w:t>Lowers heat</w:t></w:r></w:p></w:tc>
          </w:tr>
        </w:tbl>
      `);

      const result = await extractDocx(docxBuf);
      expect(result.sourceType).toBe("docx");
      expect(result.html).toContain("<table>");
      expect(result.html).toContain("Green roofs");
      expect(result.rawText).toContain("Urban Cooling");
      expect(result.textChars).toBeGreaterThan(20);
      expect(result.pagesNeedingVision).toEqual([]);
    });

    it("rejects DOCX whose extracted text is empty", async () => {
      const emptyDocx = makeSampleDocxBuffer("<w:p></w:p>");
      await expect(extractDocx(emptyDocx)).rejects.toMatchObject({
        errorCode: "IMPORT_PARSE_FAILED",
      });
    });
  });

  describe("PDF unpdf extraction, needsVision (< 80 chars) & MAX_VISION_PAGES = 20", () => {
    it("extracts text per page, flags pages < 80 chars as needsVision, and merges Vision OCR output", async () => {
      vi.spyOn(AiSettingsModel, "findById").mockReturnValue({
        lean: vi.fn().mockResolvedValue(buildDefaultAiSettings()),
      } as never);
      vi.spyOn(AiUsageLogModel, "create").mockResolvedValue({} as never);
      const prevKey = env.OPENROUTER_API_KEY;
      const prevEnabled = env.AI_FEATURES_ENABLED;
      env.OPENROUTER_API_KEY = "test-key";
      env.AI_FEATURES_ENABLED = true;

      try {
        const longPage1 =
          "IELTS Reading Passage 1. Scientists studied urban microclimates across twelve coastal cities over five decades to measure cooling interventions.";
        const shortPage2 = "Page 2";
        const pdfBuf = makePdfBuffer([longPage1, shortPage2]);

        const visionClient = makeMockVisionClient(
          JSON.stringify({
            pages: [{ page: 2, markdown: "Questions 1-3: TRUE / FALSE / NOT GIVEN." }],
          })
        );

        const result = await extractPdf(pdfBuf, {
          originalName: "sample.pdf",
          visionClient,
        });

        expect(result.sourceType).toBe("pdf");
        expect(result.pageCount).toBe(2);
        expect(result.pagesNeedingVision).toEqual([2]);
        expect(result.visionPageCount).toBe(1);
        expect(result.rawText).toContain("urban microclimates");
        expect(result.rawText).toContain("Questions 1-3: TRUE / FALSE / NOT GIVEN.");
        expect(result.warnings).toEqual([]);
      } finally {
        env.OPENROUTER_API_KEY = prevKey;
        env.AI_FEATURES_ENABLED = prevEnabled;
        vi.restoreAllMocks();
      }
    });

    it("caps Vision OCR at MAX_VISION_PAGES = 20 and emits unsupported_block warning when > 20 scanned pages", async () => {
      vi.spyOn(AiSettingsModel, "findById").mockReturnValue({
        lean: vi.fn().mockResolvedValue(buildDefaultAiSettings()),
      } as never);
      vi.spyOn(AiUsageLogModel, "create").mockResolvedValue({} as never);
      const prevKey = env.OPENROUTER_API_KEY;
      const prevEnabled = env.AI_FEATURES_ENABLED;
      env.OPENROUTER_API_KEY = "test-key";
      env.AI_FEATURES_ENABLED = true;

      try {
        const pages = Array.from({ length: 24 }, (_, idx) => `P${idx + 1}`);
        const pdfBuf = makePdfBuffer(pages);

        const visionClient = makeMockVisionClient(
          JSON.stringify({
            pages: Array.from({ length: 20 }, (_, idx) => ({
              page: idx + 1,
              markdown: `OCR content page ${idx + 1}`,
            })),
          })
        );

        const result = await extractPdf(pdfBuf, {
          originalName: "scan-24.pdf",
          visionClient,
        });

        expect(MAX_VISION_PAGES).toBe(20);
        expect(result.pageCount).toBe(24);
        expect(result.pagesNeedingVision).toHaveLength(24);
        expect(result.visionPageCount).toBe(20);
        expect(result.warnings).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              code: "unsupported_block",
              message: "Tài liệu vượt quá 20 trang ảnh scan — chỉ trích xuất 20 trang đầu",
            }),
          ])
        );
      } finally {
        env.OPENROUTER_API_KEY = prevKey;
        env.AI_FEATURES_ENABLED = prevEnabled;
        vi.restoreAllMocks();
      }
    });

    it("rejects corrupt or password-protected PDF with clear Vietnamese IMPORT_PARSE_FAILED error", async () => {
      await expect(extractPdf(Buffer.from("not-a-pdf"))).rejects.toMatchObject({
        errorCode: "IMPORT_PARSE_FAILED",
        message: "Không đọc được file. Hãy bỏ mật khẩu hoặc xuất lại PDF.",
      });
    });
  });

  describe("Text and Images sources", () => {
    it("accepts trimmed rawText up to 30,000 chars and rejects empty or oversized text", () => {
      const ok = extractTextSource("  IELTS Passage text here  ");
      expect(ok.sourceType).toBe("text");
      expect(ok.rawText).toBe("IELTS Passage text here");
      expect(ok.textChars).toBe("IELTS Passage text here".length);

      expect(() => extractTextSource("   ")).toThrow();
      expect(() => extractTextSource("a".repeat(30_001))).toThrow();
    });

    it("rejects > 10 images and passes image buffers to Vision model", async () => {
      const tooMany = Array.from({ length: 11 }, (_, i) => ({
        buffer: Buffer.from(`img-${i}`),
        mimeType: "image/png",
      }));
      await expect(extractImagesSource(tooMany)).rejects.toMatchObject({
        errorCode: "IMPORT_PARSE_FAILED",
      });

      vi.spyOn(AiSettingsModel, "findById").mockReturnValue({
        lean: vi.fn().mockResolvedValue(buildDefaultAiSettings()),
      } as never);
      vi.spyOn(AiUsageLogModel, "create").mockResolvedValue({} as never);
      const prevKey = env.OPENROUTER_API_KEY;
      const prevEnabled = env.AI_FEATURES_ENABLED;
      env.OPENROUTER_API_KEY = "test-key";
      env.AI_FEATURES_ENABLED = true;

      try {
        const visionClient = makeMockVisionClient(
          JSON.stringify({
            pages: [{ page: 1, markdown: "Reading Passage from image 1" }],
          })
        );
        const res = await extractImagesSource(
          [{ buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47]), mimeType: "image/png", filename: "p1.png" }],
          { visionClient }
        );
        expect(res.sourceType).toBe("images");
        expect(res.rawText).toContain("Reading Passage from image 1");
        expect(res.visionPageCount).toBe(1);
      } finally {
        env.OPENROUTER_API_KEY = prevKey;
        env.AI_FEATURES_ENABLED = prevEnabled;
        vi.restoreAllMocks();
      }
    });
  });
});
