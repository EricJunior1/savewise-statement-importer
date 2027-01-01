import {
  guessMapping, hasDuplicateHeader, mapRows, parseCsv, withSignedAmount,
  type ColumnMapping, type DateFormat, type ParsedRow, type RowError,
} from "./csv.js";
import { walletCsv } from "./wallet-csv.js";
import { MAX_STATEMENT_BYTES } from "./limits.js";

export {
  guessMapping, mapRows, parseCsv, parseStatementDate, SIGNED_AMOUNT_HEADER,
  toCsv, withSignedAmount,
} from "./csv.js";
export type { ColumnMapping, DateFormat, ParsedRow, RowError } from "./csv.js";
export { toActualCsv } from "./actual-csv.js";
export { auditRunningBalances } from "./balance-audit.js";
export type { BalanceAudit, BalanceMismatch, BalanceOrder } from "./balance-audit.js";

export interface ImportOptions {
  /** Explicit zero-based mapping of the original columns. Used as supplied. */
  mapping?: ColumnMapping;
  /** Override the date format when inferring a mapping from a header. */
  dateFormat?: DateFormat;
  /** Headerless CSV requires an explicit mapping. */
  hasHeader?: boolean;
}

export interface ImportResult {
  mapping: ColumnMapping;
  parsed: ParsedRow[];
  errors: RowError[];
  /** Set when the mapped signed amount comes from a change in row balances. */
  derivedAmounts: boolean;
}

const dateFormats = ["YYYY-MM-DD", "DD/MM/YYYY", "MM/DD/YYYY", "DD-MMM-YYYY"];

export function normalize(rows: string[][], options: ImportOptions): ImportResult {
  const hasHeader = options.hasHeader ?? true;
  if (rows.length <= Number(hasHeader)) throw new Error("The statement has no transaction rows.");
  if (!hasHeader && !options.mapping) throw new Error("Headerless CSV requires an explicit mapping.");
  if (options.mapping && options.dateFormat) throw new Error("Set dateFormat in the explicit mapping.");
  const sourceRows = options.mapping ? rows : withSignedAmount(rows);
  const derivedAmounts = sourceRows !== rows;
  const [header, ...body] = sourceRows;
  const width = hasHeader ? header.length : sourceRows.reduce((max, row) => Math.max(max, row.length), 0);
  const inferred = options.mapping ? {} : guessMapping(header, body.slice(0, 30));
  const mapping = options.mapping ?? { ...inferred, dateFormat: options.dateFormat ?? inferred.dateFormat };
  const { date, description, dateFormat, amount, debit, credit, reference, balance } = mapping;
  const validColumn = (index: unknown): index is number =>
    typeof index === "number" && Number.isInteger(index) && index >= 0 && index < width;

  if (!options.mapping && amount === undefined && debit === undefined && credit === undefined) {
    for (const name of ["debit", "credit", "amount"] as const) {
      if (hasDuplicateHeader(header, name)) {
        const label = name[0].toUpperCase() + name.slice(1);
        throw new Error(`Multiple ${label} columns. Choose one in the mapping or use --mapping with a zero-based ${name} index.`);
      }
    }
  }
  if (!options.mapping && balance === undefined && hasDuplicateHeader(header, "balance")) {
    throw new Error("Multiple Balance columns. Choose one in the mapping or use --mapping with a zero-based balance index.");
  }
  if (!validColumn(date) || !validColumn(description) ||
      !dateFormat || !dateFormats.includes(dateFormat) ||
      (amount === undefined && debit === undefined && credit === undefined)) {
    throw new Error("Provide a mapping with date, description, date format, and amount or debit/credit columns.");
  }
  const indices = [date, description, amount, debit, credit, reference, balance].filter((index) => index !== undefined);
  if (!indices.every(validColumn) || new Set(indices).size !== indices.length) {
    throw new Error("Mapping columns must be distinct, in-range, zero-based integers.");
  }
  if (amount !== undefined && (debit !== undefined || credit !== undefined)) {
    throw new Error("Map either a signed amount or debit/credit columns.");
  }

  const resolved: ColumnMapping = { date, description, dateFormat, amount, debit, credit, reference, balance };
  return { mapping: resolved, ...mapRows(sourceRows, resolved, { hasHeader, derivedAmounts }), derivedAmounts };
}

export function importCsv(text: string, options: ImportOptions = {}): ImportResult {
  if (new TextEncoder().encode(text).length > MAX_STATEMENT_BYTES) throw new Error("CSV exceeds 20 MiB");
  const rows = parseCsv(text);
  if (!options.mapping && options.hasHeader !== false) {
    const wallet = walletCsv(rows, options.dateFormat);
    if (wallet) return wallet;
  }
  return normalize(rows, options);
}
