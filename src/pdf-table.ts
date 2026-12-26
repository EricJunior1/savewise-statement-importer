/**
 * Rebuilds a statement's transaction table from the positioned words of a text PDF. Pure and
 * deterministic so it can be tested without PDFs: the PDF reader supplies
 * the words, this finds the header (a date column plus money columns), places every word under
 * the nearest header column, starts a row at each line that begins with a date and joins wrapped
 * description lines to the row above. The result goes through the same mapping and review steps
 * as a CSV.
 */

export type PdfWord = { str: string; x: number; y: number; width: number; height: number };

type Line = { y: number; words: PdfWord[]; size: number };
type Column = { name: string; x0: number; x1: number };

const DATE_HEADER = /date/i;
const MONEY_HEADER = /debit|credit|amount|withdraw|deposit|money\s*(in|out)|paid\s*(in|out)|^dr\.?$|^cr\.?$/i;
const NUMBER_HEADER = /debit|credit|amount|withdraw|deposit|money\s*(in|out)|paid\s*(in|out)|^dr\.?$|^cr\.?$|bal(ance)?|fee|levy|charge/i;
const DATE_VALUE = /^(\d{1,2}[/.\- ](\d{1,2}|[A-Za-z]{3,9}\.?)[/.\- ,]+\d{2,4}|\d{4}-\d{2}-\d{2})/;
/** Summary lines that sit inside the table but aren't transactions. */
const NOT_A_TRANSACTION = /^(opening|closing|available|ledger)\s+bal|^bal(ance)?\s+(b\/?f|c\/?f|brought|carried)|^(brought|carried)\s+forward|^(sub-?)?totals?\b/i;
/** Lines that mean the table has ended on this page. */
const TABLE_END = /^(page\s+\d+(\s+of\s+\d+)?|end of statement|important|disclaimer)/i;

const sizeOf = (w: PdfWord) => (w.height > 0 ? w.height : 8);

function toLines(words: PdfWord[]): Line[] {
  const sorted = words.filter((w) => w.str.trim() !== "").sort((a, b) => b.y - a.y || a.x - b.x);
  const lines: Line[] = [];
  for (const w of sorted) {
    const last = lines.at(-1);
    if (last && Math.abs(last.y - w.y) <= Math.max(1.5, Math.min(last.size, sizeOf(w)) * 0.45)) last.words.push(w);
    else lines.push({ y: w.y, words: [w], size: sizeOf(w) });
  }
  for (const l of lines) l.words.sort((a, b) => a.x - b.x);
  return lines;
}

/** Words close enough together to be one cell ("Value Date", "Transaction Details"). */
function cellsOf(line: Line): Column[] {
  const cells: Column[] = [];
  for (const w of line.words) {
    const last = cells.at(-1);
    if (last && w.x - last.x1 <= sizeOf(w) * 0.45) {
      last.name = `${last.name} ${w.str.trim()}`;
      last.x1 = Math.max(last.x1, w.x + w.width);
    } else cells.push({ name: w.str.trim(), x0: w.x, x1: w.x + w.width });
  }
  return cells;
}

/**
 * The header row, and how many lines it takes: headers often wrap ("Transaction" above "Date"), so
 * a close line below that isn't a transaction adds its words to the cells above them.
 */
function headerAt(lines: Line[], i: number): { cols: Column[]; height: number } | null {
  const cells = cellsOf(lines[i]);
  if (cells.length < 3) return null;
  let height = 1;
  const next = lines[i + 1];
  if (next && lines[i].y - next.y <= lines[i].size * 1.6 && !DATE_VALUE.test(next.words[0]?.str.trim() ?? "")) {
    const extra = cellsOf(next);
    const fits = extra.every((e) => cells.some((c) => e.x0 < c.x1 + 2 && e.x1 > c.x0 - 2));
    if (fits) {
      for (const e of extra) {
        const c = cells.find((c) => e.x0 < c.x1 + 2 && e.x1 > c.x0 - 2)!;
        c.name = `${c.name} ${e.name}`;
        c.x0 = Math.min(c.x0, e.x0);
        c.x1 = Math.max(c.x1, e.x1);
      }
      height = 2;
    }
  }
  if (!cells.some((c) => DATE_HEADER.test(c.name)) || !cells.some((c) => MONEY_HEADER.test(c.name))) return null;
  return { cols: cells, height };
}

/** Column index for each word: by its centre, with boundaries halfway between header cells. */
function place(line: Line, cols: Column[]): string[] {
  const out = cols.map(() => "");
  for (const w of line.words) {
    const centre = w.x + w.width / 2;
    let i = cols.length - 1;
    for (let c = 1; c < cols.length; c++) {
      if (centre < (cols[c - 1].x1 + cols[c].x0) / 2) {
        i = c - 1;
        break;
      }
    }
    out[i] = out[i] ? `${out[i]} ${w.str.trim()}` : w.str.trim();
  }
  return out;
}

/** Joins a cell's wrapped lines. Codes like CUSTOM_LOAN_PAYOUT wrap mid-word, so they rejoin without a space. */
function joinWrapped(acc: string, next: string): string {
  if (!acc) return next;
  return /[A-Z0-9]*_[A-Z0-9_]*[A-Z]$/.test(acc) && /^[A-Z][A-Z0-9_]*\b/.test(next) ? acc + next : `${acc} ${next}`;
}

export type PdfTable = { header: string[]; rows: string[][] };

/** `pages` holds each page's words, first page first. Null when no transaction table is found. */
export function tableFromPdfWords(pages: PdfWord[][]): PdfTable | null {
  let cols: Column[] | null = null;
  let header: string[] | null = null;
  // First pass: each page's table lines, cut where the table ends, with the dated (row) lines marked.
  type Body = { line: Line; cells: string[]; dated: boolean }[];
  const bodies: { body: Body; numeric: boolean[] }[] = [];
  for (const words of pages) {
    const lines = toLines(words);
    let start = 0;
    for (let i = 0; i < lines.length; i++) {
      const found = headerAt(lines, i);
      if (!found) continue;
      const names = found.cols.map(({ name }) => name);
      const canonical = (name: string) => name.trim().toLowerCase().replace(/\s+/g, " ");
      if (header && (names.length !== header.length ||
          header.some((name, i) => canonical(name) !== canonical(names[i])))) {
        throw new Error("PDF transaction columns change between pages. Import each layout separately or use CSV.");
      }
      cols = found.cols;
      header ??= names;
      start = i + found.height;
      break;
    }
    if (!cols) continue;
    const dateCol = cols.findIndex((c) => DATE_HEADER.test(c.name));
    const body: Body = [];
    for (const line of lines.slice(start)) {
      const text = line.words.map((w) => w.str).join(" ").trim();
      // "Page 2 of 3" above the table is a page heading; below the rows it ends the page.
      if (body.some((b) => b.dated) && TABLE_END.test(text)) break;
      const cells = place(line, cols);
      body.push({ line, cells, dated: DATE_VALUE.test(cells[dateCol]) });
    }
    bodies.push({ body, numeric: cols.map((c) => NUMBER_HEADER.test(c.name)) });
  }

  // Wrapped cells are either top-aligned (extra lines below the row) or vertically centred (lines
  // above and below it, half a line away). Centred tables, like MTN MoMo's, show a text line
  // within a fraction of a line of a dated line; top-aligned ones never do.
  const centred = bodies.some(({ body }) =>
    body.some((b) => !b.dated && body.some((r) => r.dated && Math.abs(r.line.y - b.line.y) < Math.min(r.line.size, b.line.size) * 0.8)),
  );

  const rows: string[][] = [];
  for (const { body, numeric } of bodies) {
    const parts = new Map<number, { y: number; cells: string[] }[]>();
    body.forEach((b, i) => b.dated && parts.set(i, [{ y: b.line.y, cells: b.cells }]));
    let current = -1;
    body.forEach((b, i) => {
      if (b.dated) {
        current = i;
        return;
      }
      const textOnly = b.cells.every((c, k) => !c || !numeric[k]);
      if (!textOnly) {
        current = -1; // a totals line or similar ends the run of wrapped lines
        return;
      }
      let owner = -1;
      if (centred) {
        // The nearest row line, above or below.
        let best = Infinity;
        body.forEach((r, k) => {
          const d = Math.abs(r.line.y - b.line.y);
          if (r.dated && d < best && d <= r.line.size * 2.6) [best, owner] = [d, k];
        });
      } else if (current >= 0) {
        const last = parts.get(current)!.at(-1)!;
        if (last.y - b.line.y <= body[current].line.size * 2.6) owner = current;
        else current = -1;
      }
      if (owner >= 0) parts.get(owner)!.push({ y: b.line.y, cells: b.cells });
    });
    for (const [, lines] of [...parts].sort((a, b) => a[0] - b[0])) {
      lines.sort((a, b) => b.y - a.y);
      rows.push(lines[0].cells.map((_, k) => lines.map((l) => l.cells[k]).filter(Boolean).reduce(joinWrapped, "")));
    }
  }
  if (!header) return null;
  const descCol = header.findIndex((h) => /descr|narrat|details|particular|remark|memo/i.test(h));
  const kept = rows.filter((r) => !NOT_A_TRANSACTION.test((descCol >= 0 ? r[descCol] : r.join(" ")).trim()));
  return { header, rows: kept };
}
