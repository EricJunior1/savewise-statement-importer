import { extractTextItems, getDocumentProxy } from "unpdf";
import { tableFromPdfWords, type PdfTable } from "./pdf-table.js";

export const MAX_STATEMENT_BYTES = 20 * 1024 * 1024;
export const MAX_PDF_PAGES = 60;

export async function readPdfStatement(bytes: Uint8Array, password?: string): Promise<PdfTable> {
  if (bytes.byteLength > MAX_STATEMENT_BYTES) throw new Error("PDF exceeds 20 MiB");
  let document;
  try {
    // PDF.js can transfer the input buffer. Uint8Array.from also copies Node Buffers.
    document = await getDocumentProxy(Uint8Array.from(bytes), {
      password,
      disableFontFace: true,
      useSystemFonts: false,
      enableXfa: false,
      verbosity: 0,
    });
  } catch (error) {
    if (error instanceof Error && error.name === "PasswordException") {
      throw new Error("The PDF requires a valid password.", { cause: error });
    }
    throw new Error("The PDF could not be opened.", { cause: error });
  }

  try {
    if (document.numPages > MAX_PDF_PAGES) throw new Error("PDF exceeds 60 pages");
    const { items } = await extractTextItems(document);
    if (items.every((page) => page.every((word) => !word.str.trim()))) {
      throw new Error("The PDF has no extractable text. Try a text PDF or CSV.");
    }
    const table = tableFromPdfWords(items);
    if (!table?.rows.length) throw new Error("No transaction table found. Try the CSV export.");
    return table;
  } finally {
    await document.loadingTask.destroy();
  }
}
