import { minorToDecimalString, MoneyParseError, parseAmountToMinor } from "./money.js";

export const SIGNED_AMOUNT_HEADER = "Signed amount";
const SIGNED_AMOUNT_PATTERN = new RegExp(`^${SIGNED_AMOUNT_HEADER}$`, "i");

export interface CsvParseOptions {
  /** Field separator outside quoted values. Defaults to a comma. */
  delimiter?: "," | ";";
}

/** CSV parser: quoted fields, escaped quotes, CRLF/LF. No formulas are evaluated. */
export function parseCsv(text: string, { delimiter = "," }: CsvParseOptions = {}): string[][] {
  if (delimiter !== "," && delimiter !== ";") throw new TypeError('CSV delimiter must be "," or ";".');
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let closedQuote = false;
  let recordNumber = 1;
  const src = text.replace(/^﻿/, "");
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quoted = false;
          closedQuote = true;
        }
      } else field += ch;
      continue;
    }
    if (closedQuote && ch !== delimiter && ch !== "\n" && ch !== "\r") {
      throw new SyntaxError(`Unexpected character after a quoted CSV field (record ${recordNumber})`);
    }
    if (ch === '"') {
      if (field !== "") throw new SyntaxError(`Unexpected quote in an unquoted CSV field (record ${recordNumber})`);
      quoted = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = "";
      closedQuote = false;
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      recordNumber++; // Blank records count even when omitted from rows.
      row.push(field);
      if (row.some((f) => f.trim() !== "")) rows.push(row);
      row = [];
      field = "";
      closedQuote = false;
    } else field += ch;
  }
  if (quoted) throw new SyntaxError(`CSV ends inside a quoted field (record ${recordNumber})`);
  row.push(field);
  if (row.some((f) => f.trim() !== "")) rows.push(row);
  return rows;
}

export const DATE_FORMATS = ["YYYY-MM-DD", "DD/MM/YYYY", "MM/DD/YYYY", "DD-MMM-YYYY"] as const;
export type DateFormat = (typeof DATE_FORMATS)[number];
export const INVALID_MAPPING_MESSAGE =
  "Provide a mapping with date, description, date format, and amount or debit/credit columns.";

export function isDateFormat(value: unknown): value is DateFormat {
  return typeof value === "string" && (DATE_FORMATS as readonly string[]).includes(value);
}

export type ColumnMapping = {
  date: number;
  description: number;
  /** Either a single signed amount column, or separate debit/credit columns. */
  amount?: number;
  debit?: number;
  credit?: number;
  reference?: number;
  balance?: number;
  dateFormat: DateFormat;
};

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** An optional time after the date ("27/10/2026 14:05", "27-Oct-2026 2:05 PM"). */
// Allow same-line whitespace before AM/PM, but not line breaks within the clock.
const TIME = String.raw`(?:(?: +|T)(\d{1,2}):(\d{2})(?::(\d{2}))?(?:[^\S\r\n\v\f\u2028\u2029]*([AaPp][Mm]))?)?`;
const ISO_DATE = new RegExp(String.raw`^(\d{4})-(\d{2})-(\d{2})${TIME}$`);
const SLASHED = new RegExp(String.raw`^(\d{1,2})([/.\-])(\d{1,2})\2(\d{4})${TIME}$`);
const NAMED_MONTH = new RegExp(String.raw`^(\d{1,2})[- ]([A-Za-z]{3,9})\.?(?: *[-,] *| +)(\d{4}|\d{2})${TIME}$`);
const fullYear = (y: string) => (y.length === 2 ? 2000 + Number(y) : Number(y));

function isValidClockTime(hour: string | undefined, minute: string | undefined, second: string | undefined, meridiem: string | undefined): boolean {
  if (hour === undefined) return true;
  const h = Number(hour);
  const m = Number(minute);
  const s = second === undefined ? 0 : Number(second);
  if (m > 59 || s > 59) return false;
  if (meridiem !== undefined) return h >= 1 && h <= 12;
  return h >= 0 && h <= 23;
}

/** Parse a statement date as a calendar date with a noon UTC compatibility timestamp. */
export function parseStatementDate(value: string, format: DateFormat): { localDate: string; at: Date } | null {
  const v = value.trim();
  let y: number, m: number, d: number;
  let match: RegExpMatchArray | null;
  let timeStart = 4;
  if (format === "YYYY-MM-DD" && (match = v.match(ISO_DATE))) [y, m, d] = [+match[1], +match[2], +match[3]];
  else if ((format === "DD/MM/YYYY" || format === "MM/DD/YYYY") && (match = v.match(SLASHED))) {
    if (format === "DD/MM/YYYY") [d, m, y] = [+match[1], +match[3], +match[4]];
    else [m, d, y] = [+match[1], +match[3], +match[4]];
    timeStart = 5; // The repeated date delimiter adds one capture.
  } else if (format === "DD-MMM-YYYY" && (match = v.match(NAMED_MONTH))) {
    // "Oct", "October" and "Sept" all name the month by their first three letters.
    const name = match[2].toLowerCase();
    const mi = MONTHS.indexOf(name.slice(0, 3));
    const full = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"][mi];
    if (mi < 0 || !(name.length === 3 || name === "sept" || name === full)) return null;
    [d, m, y] = [+match[1], mi + 1, fullYear(match[3])];
  } else return null;
  if (!isValidClockTime(match[timeStart], match[timeStart + 1], match[timeStart + 2], match[timeStart + 3])) return null;
  const probe = new Date(Date.UTC(y, m - 1, d));
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== m - 1 || probe.getUTCDate() !== d) return null;
  const localDate = `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  return { localDate, at: new Date(Date.UTC(y, m - 1, d, 12)) };
}

/** Drops the currency and a trailing DR/CR marker that some statements print beside amounts. */
function cleanAmount(value: string): { v: string; marker: "dr" | "cr" | null } {
  if (/[\r\n\v\f\u0085\u2028\u2029]/.test(value)) {
    throw new MoneyParseError("Amount must be on one line");
  }
  let v = value.trim().replace(/^(GH₵|GHS|GHC|¢)/i, "").trimStart().replace(/^\u2212/, "-");
  let marker: "dr" | "cr" | null = null;
  const m = /^(.*?)(DR|CR)\.?$/i.exec(v);
  if (m) {
    v = m[1].trimEnd();
    marker = m[2].toLowerCase() as "dr" | "cr";
  }
  if (/\s/.test(v)) {
    const inner = v.startsWith("(") && v.endsWith(")") ? v.slice(1, -1).trim() : v;
    const digits = inner.replace(/^[+-]\s*/, "").replace(/^(GH₵|GHS)\s*/i, "");
    if (/\s/.test(digits) && !/^\d{1,3}([ \u00a0\u202f])\d{3}(?:\1\d{3})*(?:\.\d{1,2})?$/.test(digits)) {
      throw new MoneyParseError("Use spaces only between groups of three digits");
    }
    v = v.replace(/\s/g, "");
  }
  return { v, marker };
}

function parseSigned(value: string): bigint {
  const { v: amount, marker } = cleanAmount(value);
  const parenthesized = /^\(.*\)$/.test(amount);
  let v = parenthesized ? amount.slice(1, -1) : amount;
  if (parenthesized && v.startsWith("+")) {
    throw new MoneyParseError("Amount has a plus sign inside parentheses; review the transaction direction");
  }
  const negative = parenthesized || v.startsWith("-");
  const conflict = negative ? marker === "cr" : v.startsWith("+") && marker === "dr";
  if (conflict) {
    throw new MoneyParseError("Amount sign conflicts with its CR/DR marker; review the transaction direction");
  }
  if (v.startsWith("-") || v.startsWith("+")) v = v.slice(1);
  const minor = parseAmountToMinor(v);
  return negative || marker === "dr" ? -minor : minor;
}

function parseSplit(value: string, expected: "dr" | "cr"): bigint {
  const { v, marker } = cleanAmount(value);
  if (!value.trim()) return 0n;
  if (marker && marker !== expected) {
    throw new MoneyParseError(expected === "dr"
      ? "Debit column has a CR marker; review the transaction direction"
      : "Credit column has a DR marker; review the transaction direction");
  }
  return parseAmountToMinor(v);
}

export type ParsedRow = {
  rowNumber: number;
  localDate: string;
  occurredAt: Date;
  description: string;
  /** Positive = money in, negative = money out. */
  signedAmountMinor: bigint;
  reference: string | null;
  /** Statement running balance after this row, when a balance column is mapped and parses. */
  balanceMinor: bigint | null;
  raw: string[];
};

export type RowError = { rowNumber: number; message: string; raw: string[] };

// Money owed falls when a payment is made, so a change in it has the wrong sign for the account.
const DEBT_BALANCE = /\b(?:outstanding|loans?|debts?|owed|owing|due|arrears|mortgage|credit\s*card)\b/i;

function balanceColumns(header: string[]) {
  const find = (role: RegExp) => header.findIndex((h) => role.test(h) && !DEBT_BALANCE.test(h.replace(/_/g, " ")));
  const before = find(/\bbal(ance)?\.?\s*before\b|\bopening\s*bal(ance)?\b/i);
  const after = find(/\bbal(ance)?\.?\s*after\b|\bclosing\s*bal(ance)?\b/i);
  return { before, after };
}

function money(v: string | undefined): bigint | null {
  try {
    return v && v.trim() ? parseSigned(v) : null;
  } catch {
    return null;
  }
}

export function mapRows(rows: string[][], mapping: ColumnMapping, { hasHeader = true, derivedAmounts = false } = {}): { parsed: ParsedRow[]; errors: RowError[] } {
  if (typeof hasHeader !== "boolean") throw new TypeError("hasHeader must be a boolean.");
  const parsed: ParsedRow[] = [];
  const errors: RowError[] = [];
  const balances = derivedAmounts ? balanceColumns(rows[0]) : undefined;
  const body = hasHeader ? rows.slice(1) : rows;
  body.forEach((raw, idx) => {
    const rowNumber = idx + 1;
    if (hasHeader && raw.length > rows[0].length) {
      return errors.push({ rowNumber, message: "Row has more fields than the header. Check CSV quoting.", raw });
    }
    const date = parseStatementDate(raw[mapping.date] ?? "", mapping.dateFormat);
    if (!date) return errors.push({ rowNumber, message: `Unrecognised date (expected ${mapping.dateFormat})`, raw });
    const description = (raw[mapping.description] ?? "").trim();
    // Invisible characters do not count as a description, but meaningful text stays as written.
    if (!description.replace(/[\0\u00ad\u200b\u200d\u2060]/g, "").trim()) return errors.push({ rowNumber, message: "Missing description", raw });
    let signed: bigint;
    try {
      if (mapping.amount !== undefined) {
        if (!(raw[mapping.amount] ?? "").trim()) {
          if (balances) {
            for (const position of ["before", "after"] as const) {
              if (money(raw[balances[position]]) === null) {
                return errors.push({ rowNumber, message: `Invalid balance ${position} transaction`, raw });
              }
            }
          }
          return errors.push({ rowNumber, message: balances ? "No amount: nothing changed hands, so there's nothing to import" : "Missing signed amount", raw });
        }
        signed = parseSigned(raw[mapping.amount] ?? "");
      } else {
        if (mapping.debit !== undefined && mapping.credit !== undefined) {
          if (raw[mapping.debit] === undefined) return errors.push({ rowNumber, message: "Missing mapped debit field", raw });
          if (raw[mapping.credit] === undefined) return errors.push({ rowNumber, message: "Missing mapped credit field", raw });
        }
        const debit = raw[mapping.debit ?? -1] ?? "";
        const credit = raw[mapping.credit ?? -1] ?? "";
        const debitMinor = parseSplit(debit, "dr");
        const creditMinor = parseSplit(credit, "cr");
        if (debitMinor && creditMinor) return errors.push({ rowNumber, message: "Row has both debit and credit values", raw });
        if (!debit.trim() && !credit.trim()) return errors.push({ rowNumber, message: "Row has no amount", raw });
        signed = creditMinor - debitMinor;
      }
    } catch (e) {
      return errors.push({ rowNumber, message: e instanceof MoneyParseError ? e.message : "Invalid amount", raw });
    }
    if (signed === 0n) return errors.push({ rowNumber, message: "Amount is zero", raw });
    const referenceCell = mapping.reference !== undefined ? (raw[mapping.reference] ?? "").trim() : "";
    // Only the visibility check decides whether the reference is missing; meaningful references stay as written.
    const reference = /[^\s\0\u00ad\u200b-\u200d\u2060\ufeff]/.test(referenceCell) ? referenceCell : null;
    // Check the original cell so trimming cannot hide line breaks.
    const balanceMinor = mapping.balance === undefined ? null : money(raw[mapping.balance]);
    parsed.push({ rowNumber, localDate: date.localDate, occurredAt: date.at, description, signedAmountMinor: signed, reference, balanceMinor, raw });
  });
  return { parsed, errors };
}

/** A cell that reads as money going out: a minus sign, brackets or a DR marker. */
export function looksLikeMoneyOut(cell: string): boolean {
  const v = cell.trim();
  return /\d/.test(v) && (/^-/.test(v) || /^\(.*\)$/.test(v) || /DR\.?$/i.test(v));
}

/** Per column: does any row show money going out? Used to warn about unsigned amount columns. */
export function moneyOutColumns(rows: string[][], columns: number): boolean[] {
  return Array.from({ length: columns }, (_, i) => rows.some((r) => looksLikeMoneyOut(r[i] ?? "")));
}

// Patterns are tried in order: an earlier pattern wins over a column further left.
function findIn(headers: string[], ...patterns: RegExp[]): number | undefined {
  for (const p of patterns) {
    const i = headers.findIndex((h) => p.test(h.trim()));
    if (i >= 0) return i;
  }
  return undefined;
}

function descriptionColumn(header: string[]): number | undefined {
  return findIn(header, /^description$/i, /descr|narrat|details|particular|(?<![a-z0-9])memo(?![a-z0-9])|remark/i, /^trans(action|\.)?\s*type$/i);
}

// The whole heading must name a fee, so "Tax ID", "Tax Rate" and "Amount before tax" don't count.
// A fee heading missed here only leaves the gap as a separate adjustment.
const FEE_HEADING = /^(?:(?:transaction|transfer|service|processing|withdrawal|bank|agent|network|momo|sms|e|electronic|withholding)[\s-]+)*(?:fees?|levy|levies|tax|taxes|charges?)(?:[\s-]+(?:amount|value))?$/i;

/** Does a column hold the money charged for a fee, levy or tax? */
function isFeeHeading(heading: string): boolean {
  const words = heading.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/_/g, " ").trim();
  return FEE_HEADING.test(words.replace(/\s*\((?:GHS|GHC|GH₵|₵)\)$/i, ""));
}

export const UNLISTED_CHANGE = "Balance change not listed on the statement";

/**
 * Wallet statements (MTN MoMo and others) print an unsigned amount plus the balance before and
 * after each transaction. The change in balance is the true signed amount, fees and levies
 * included, so it's added as its own column for the mapping step to pick.
 *
 * MoMo also prints some rows with both balances as 0 (loan repayments, payments from another
 * wallet) and leaves some deductions out entirely. Walking the balances in time order finds those
 * gaps: a gap's own row (the 0-balance row whose amount matches, else the one printed with a 0
 * amount) gets the gap as its amount, with its balances filled in; a gap with no such row becomes
 * one clearly labelled extra row. A 0-balance row that the balance didn't move for, or whose
 * amount conflicts with the gap, keeps no amount, so it's shown but not imported. The total then
 * matches the statement.
 */
export function withSignedAmount(rows: string[][], { inferBalanceGaps = false } = {}): string[][] {
  if (typeof inferBalanceGaps !== "boolean") throw new TypeError("inferBalanceGaps must be a boolean.");
  if (rows.length === 0) return rows;
  const [header, ...input] = rows;
  const { before, after } = balanceColumns(header);
  if (before < 0 || after < 0 || findIn(header, SIGNED_AMOUNT_PATTERN) !== undefined) return rows;
  const body = input.map((row) => [
    ...header.map((_, i) => row[i] ?? ""),
    "",
    ...row.slice(header.length),
  ]);
  const bal = body.map((r) => ({ b: money(r[before]), a: money(r[after]) }));
  const known = (i: number) => bal[i].b !== null && bal[i].a !== null && !(bal[i].b === 0n && bal[i].a === 0n);
  for (let i = 0; i < body.length; i++) if (known(i) && bal[i].a !== bal[i].b) body[i][header.length] = minorToDecimalString(bal[i].a! - bal[i].b!);

  if (!inferBalanceGaps) return [[...header, SIGNED_AMOUNT_HEADER], ...body];

  // Which way does the file run? Consecutive rows chain after → before when oldest first.
  const knownIdx = body.map((_, i) => i).filter(known);
  let forward = 0, backward = 0;
  for (let k = 1; k < knownIdx.length; k++) {
    const [p, q] = [bal[knownIdx[k - 1]], bal[knownIdx[k]]];
    if (p.a === q.b) forward++;
    if (q.a === p.b) backward++;
  }
  if (knownIdx.length < 2 || forward + backward < (knownIdx.length - 1) / 2) return [[...header, SIGNED_AMOUNT_HEADER], ...body];
  const order = body.map((_, i) => i);
  if (backward > forward) order.reverse();

  const dateCol = header.findIndex((h) => /date/i.test(h));
  const amountCol = header.findIndex((h) => /^amount$/i.test(h.trim()));
  const feeCols = header.flatMap((h, i) => (isFeeHeading(h) ? [i] : []));
  const descCol = descriptionColumn(header);
  const extra = new Map<number, string[][]>(); // rows to add just before (in time) body[i]
  const magnitude = (v: bigint) => (v < 0n ? -v : v);
  let prevAfter: bigint | null = null;
  let pending: number[] = [];
  for (const i of order) {
    if (!known(i)) {
      pending.push(i);
      continue;
    }
    const gap = prevAfter === null ? 0n : bal[i].b! - prevAfter;
    if (gap !== 0n) {
      // The gap's own row: the one whose amount matches it, else the only one printed with no amount.
      const zero = pending.filter((k) => bal[k].b === 0n && bal[k].a === 0n);
      const amountOf = (k: number) => (amountCol >= 0 ? money(body[k][amountCol]) : null);
      const size = magnitude(gap);
      const matching = zero.filter((k) => {
        const amount = amountOf(k);
        if (!amount || (amount < 0n && gap > 0n)) return false;
        const printed = magnitude(amount);
        // The balance also moves by the row's own fees: more goes out, or less comes in.
        const fees = feeCols.reduce((sum, c) => sum + magnitude(money(body[k][c]) ?? 0n), 0n);
        return size === printed || size === (gap < 0n ? printed + fees : printed - fees);
      });
      const blank = zero.filter((k) => !amountOf(k));
      const lone = matching.length === 1 ? matching[0] : blank.length === 1 ? blank[0] : -1;
      if (lone >= 0) {
        body[lone][before] = minorToDecimalString(prevAfter!);
        body[lone][after] = minorToDecimalString(bal[i].b!);
        body[lone][header.length] = minorToDecimalString(gap);
      } else {
        const row = header.map(() => "");
        if (dateCol >= 0) row[dateCol] = body[i][dateCol];
        if (descCol !== undefined) row[descCol] = UNLISTED_CHANGE;
        row[before] = minorToDecimalString(prevAfter!);
        row[after] = minorToDecimalString(bal[i].b!);
        extra.set(i, [[...row, minorToDecimalString(gap)]]);
      }
    }
    pending = [];
    prevAfter = bal[i].a;
  }
  // Extra rows go next to the row they precede in time, keeping the file's own order.
  const out: string[][] = [];
  body.forEach((r, i) => {
    const add = extra.get(i) ?? [];
    if (backward > forward) out.push(r, ...add);
    else out.push(...add, r);
  });
  return [[...header, SIGNED_AMOUNT_HEADER], ...out];
}

function normalizeAmountHeader(header: string): string {
  const name = header.trim().toLowerCase();
  if (/^dr\.?(?:\s+amount)?$/.test(name)) return "debit";
  if (/^cr\.?(?:\s+amount)?$/.test(name)) return "credit";
  return name;
}

export function hasDuplicateHeader(header: string[], name: "amount" | "balance" | "date" | "debit" | "credit" | "reference"): boolean {
  const normalized = header.map(normalizeAmountHeader);
  return normalized.filter((h) => h === name).length > 1
    || (name === "debit" && normalized.filter((h) => h === "money out").length > 1);
}

/** Guess a column mapping from header names and the first data rows. */
export function guessMapping(header: string[], sample: string[][]): Partial<ColumnMapping> {
  const find = (...patterns: RegExp[]) => findIn(header, ...patterns);
  const dateColumns = header.map((h) => {
    const name = h.trim().replace(/([a-z0-9])([A-Z])/g, "$1 $2");
    if (/^date[\s_-]+of[\s_-]+birth$/i.test(name)) return false;
    return /(^|[^a-z0-9])date(?:time)?($|[^a-z0-9])/i.test(name)
      || /^(transaction|txn|trans|value|posting|credit|debit|booking|book|effective|settlement|payment|due)date(?:time)?$/i.test(name);
  });
  const firstDate = dateColumns.indexOf(true);
  const namedDate = find(/^(transaction |txn |trans\.? |value |posting )?date$/i);
  const preferredDate = namedDate !== undefined && /^value date$/i.test(header[namedDate].trim())
    ? find(/^transaction date$/i) ?? namedDate
    : namedDate;
  const fallbackDate = firstDate !== -1 && /^due date$/i.test(header[firstDate].trim())
    ? find(/^date & time$/i) ?? firstDate
    : firstDate;
  const date = hasDuplicateHeader(header, "date") ? undefined
    : preferredDate ?? (fallbackDate === -1 ? undefined : fallbackDate);
  const description = descriptionColumn(header);
  // Exclude identifiers, fees and standalone adjustments when looking for the transaction amount.
  const headingWords = header.map((h) => h.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/_/g, " "));
  const amountHeaders = header.map((h, i) => {
    const words = headingWords[i];
    const label = words.trim().replace(/\s*\((?:[a-z]{3}|GH₵|[%$€£₵])\)$/i, "");
    const identifier = /\b(?:id|number|no|ref|reference)\b/i.test(words)
      || /^(?:credit|debit)\s+card$/i.test(words.trim())
      || /^transaction[\s-]+amount[\s-]+code$/i.test(label);
    const adjustment = /^(?:tax|discount)(?:[\s-]+(?:amount|value))?$/i.test(label)
      || /^withdrawal[\s-]+charges?(?:[\s-]+amount)?$/i.test(label)
      || /^(?:service[\s-]+charge|commission|withholding[\s-]+tax)[\s-]+amount$/i.test(label);
    const debtBalance = DEBT_BALANCE.test(words) && /\bbal(?:ance)?\b/i.test(words);
    return dateColumns[i] || identifier || adjustment || debtBalance || /\bfees?\b/i.test(words) ? "" : normalizeAmountHeader(h);
  });
  const signedAmount = findIn(amountHeaders, SIGNED_AMOUNT_PATTERN);
  const debit = signedAmount === undefined ? findIn(amountHeaders, /^debit|withdraw|money out|\bpaid out\b/i) : undefined;
  const credit = signedAmount === undefined ? findIn(amountHeaders, /^credit|\bdeposits?\b|lodg|money in|\bpaid in\b/i) : undefined;
  const amount = signedAmount ?? (debit === undefined && credit === undefined && !hasDuplicateHeader(header, "amount")
    ? findIn(amountHeaders, /^amount$/i, /amount/i, /^value$/i, /value/i)
    : undefined);
  const reference = hasDuplicateHeader(header, "reference")
    ? undefined
    : findIn(headingWords, /\b(?:ref|reference|(?:transaction|txn)\s+id|receipt)\b|^f\s*id$/i);
  const balanceHeaders = headingWords.map((words) => (/\bblocked\b/i.test(words) ? "" : words));
  const balance = hasDuplicateHeader(header, "balance")
    ? undefined
    : findIn(balanceHeaders, /^(running |closing |book )?balance$/i, /\bbal(ance)?\.?\s*after\b/i, /\bbalance\b/i);
  let dateFormat: DateFormat | undefined;
  if (date !== undefined) {
    const values = sample.map((r) => r[date] ?? "").filter(Boolean);
    const formats: DateFormat[] = ["YYYY-MM-DD", "DD/MM/YYYY", "DD-MMM-YYYY", "MM/DD/YYYY"];
    // Ghana statements use day-first; prefer it whenever both orders parse.
    let best = 0;
    for (const format of formats) {
      const matches = values.filter((value) => parseStatementDate(value, format)).length;
      if (matches > best) {
        dateFormat = format;
        best = matches;
      }
    }
  }
  // Leaving just one direction mapped could silently discard the other.
  if (signedAmount === undefined && (hasDuplicateHeader(header, "debit") || hasDuplicateHeader(header, "credit"))) {
    return { date, description, reference, balance, dateFormat };
  }
  return { date, description, amount, debit, credit, reference, balance, dateFormat };
}

/** Escape a cell for CSV export, neutralising spreadsheet formula injection. */
export function csvCell(value: string): string {
  let v = value;
  if (/^\s*[=+\-@]|^[\t\r\n]/.test(v)) v = `'${v}`;
  return /[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

/** Text cells are escaped; `{ number }` cells (validated decimals like "-12.00") are written as-is. */
export type CsvValue = string | { number: string };

export function toCsv(rows: CsvValue[][]): string {
  return rows
    .map((r) =>
      r
        .map((c) => {
          if (typeof c === "string") return csvCell(c);
          const number = c.number;
          if (typeof number !== "string" || !/^-?\d+(\.\d+)?$/.test(number)) throw new Error("Invalid numeric CSV cell");
          return number;
        })
        .join(","),
    )
    .join("\r\n");
}
