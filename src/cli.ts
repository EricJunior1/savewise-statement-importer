#!/usr/bin/env node
import { open, readFile } from "node:fs/promises";
import { extname } from "node:path";
import { parseArgs } from "node:util";
import { importCsv, importPdf, MAX_STATEMENT_BYTES, toCsv, type ColumnMapping } from "./index.js";

const usage = `Usage: statement-importer <file.csv|file.pdf> [options]

  --format json|csv   Output format (default: json)
  --mapping PATH      JSON file with an explicit zero-based column mapping
  --no-header         CSV input has no header (requires --mapping)
  --help              Show this help

For password-protected PDFs, set STATEMENT_PDF_PASSWORD.
Exit codes: 0 all rows valid, 1 input or configuration error, 2 rejected rows.
`;

async function readStatement(path: string): Promise<Uint8Array> {
  const file = await open(path, "r");
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error("Provide a regular statement file.");
    if (stat.size > MAX_STATEMENT_BYTES) throw new Error("Statement exceeds 20 MiB.");
    // Bound the read even if the file grows after stat.
    const buffer = Buffer.allocUnsafe(MAX_STATEMENT_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > MAX_STATEMENT_BYTES) throw new Error("Statement exceeds 20 MiB.");
    return buffer.subarray(0, length);
  } finally {
    await file.close();
  }
}

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      format: { type: "string", default: "json" },
      mapping: { type: "string" },
      "no-header": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    process.stdout.write(usage);
    return;
  }
  if (positionals.length !== 1) throw new Error("Provide one statement file. Use --help for options.");
  if (values.format !== "json" && values.format !== "csv") throw new Error("--format must be json or csv.");

  const [path] = positionals;
  const extension = extname(path).toLowerCase();
  if (extension !== ".csv" && extension !== ".pdf") throw new Error("Use a .csv or .pdf input file.");
  if (values["no-header"] && extension === ".pdf") throw new Error("--no-header is for CSV only.");
  let mapping: ColumnMapping | undefined;
  if (values.mapping) {
    const configuration: unknown = JSON.parse(await readFile(values.mapping, "utf8"));
    if (!configuration || typeof configuration !== "object" || Array.isArray(configuration)) {
      throw new Error("--mapping must contain a JSON object.");
    }
    mapping = configuration as ColumnMapping;
  }

  const bytes = await readStatement(path);
  const result = extension === ".pdf"
    ? await importPdf(bytes, { mapping, password: process.env.STATEMENT_PDF_PASSWORD })
    : importCsv(new TextDecoder("utf-8", { fatal: true }).decode(bytes), { mapping, hasHeader: !values["no-header"] });
  const transactions = result.parsed.map(({ raw: _raw, occurredAt: _at, ...row }) => ({
    ...row,
    signedAmountMinor: row.signedAmountMinor.toString(),
    balanceMinor: row.balanceMinor?.toString() ?? null,
  }));
  const errors = result.errors.map(({ raw: _raw, ...error }) => error);
  if (values.format === "json") {
    process.stdout.write(JSON.stringify({ derivedAmounts: result.derivedAmounts, transactions, errors }, null, 2) + "\n");
  } else {
    const header = ["rowNumber", "localDate", "description", "signedAmountMinor", "reference", "balanceMinor"];
    const body = transactions.map((row) => [
      { number: String(row.rowNumber) }, row.localDate, row.description, { number: row.signedAmountMinor },
      row.reference ?? "", row.balanceMinor === null ? "" : { number: row.balanceMinor },
    ]);
    process.stdout.write(toCsv([header, ...body]) + "\r\n");
  }
  if (errors.length) {
    const rowNumbers = errors.slice(0, 10).map(({ rowNumber }) => rowNumber).join(", ");
    process.stderr.write(`Rejected ${errors.length} data row(s). First rejected row numbers: ${rowNumbers}.\n`);
    process.exitCode = 2;
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`statement-importer: ${error instanceof Error ? error.message : "Unexpected error"}\n`);
  process.exitCode = 1;
});
