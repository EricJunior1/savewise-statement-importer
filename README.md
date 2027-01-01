# SaveWise Statement Importer

A TypeScript library and CLI that normalize bank and mobile-money statements from CSV or text PDFs. Parsing runs locally on Node.js 22 or later. The importer does not need a database, API key, or connection to SaveWise.

[Open the free statement converter](https://savewise-statement-converter.vercel.app/). Try a synthetic file first. CSV and text PDF parsing take place in the browser. No statement uploads, accounts, analytics or remote dependencies are needed. The browser supports CSV, Actual Budget CSV, JSON, Excel and a Firefly III column layout. Check mappings and signed amounts before importing into a ledger. Firefly III end-to-end imports remain unverified.

Rebuild the static site with `npm ci` and `npm run build:web`. Serve `docs/` locally with `python3 -m http.server 8000 --bind 127.0.0.1 --directory docs`. The source is in `web/app.js`, `docs/index.html` and `docs/style.css`.

## Ghana wallet CSV examples

[Compare Ghana wallet imports across Actual Budget, Aurum, MoneyMatter and Beancount](https://github.com/EricJunior1/savewise-statement-importer/blob/main/examples/ghana-wallets.md).


[Try two synthetic imports in Actual Budget and Actual Bench](examples/momo-lens/README.md). Version 0.3.0 recognizes the complete example headers, optionally after one matching wallet title. MTN-style Amount is signed and excludes separate Fees and Tax. Telecel-style Withdrawn is a debit of either sign and only completed transactions are accepted. Inspect the source before relying on these assumptions. An explicit mapping bypasses these presets. Other layouts still use the generic importer.

Browser bundlers can import `importCsv`, `auditRunningBalances` and `toActualCsv` from `@ericjunior1/statement-importer/csv` without loading the PDF reader. The CLI and PDF instructions below use Node.js.

Try the [Beancount example](examples/beancount/) to turn synthetic MTN and Telecel wallet statements into reviewable double-entry journals with closing balance assertions.

[Preview wallet credits for ReceiptOps](examples/receiptops/) and check how unmatched payments appear in its reconciliation view using fictional records.

## Run from source

```sh
npm ci
npm test
node dist/cli.js examples/mobile-money.csv
node dist/cli.js examples/mobile-money.csv --format csv
```

To install a local build, run `npm pack`, then `npm install -g ./ericjunior1-statement-importer-0.3.0.tgz`. The installed command is `statement-importer`.

## Use from TypeScript

```ts
import { readFile } from "node:fs/promises";
import { importCsv, importPdf } from "@ericjunior1/statement-importer";

const result = importCsv(await readFile("statement.csv", "utf8"));
const pdf = await importPdf(await readFile("statement.pdf"));

for (const row of result.parsed) {
  console.log(row.localDate, row.signedAmountMinor.toString());
}
console.log(result.errors.length, pdf.errors.length);
```

- `importCsv(text, options?)` and `importPdf(bytes, options?)` return valid rows, rejected rows, the selected mapping, and whether amounts were derived from balances.
- Amounts and balances use exact `bigint` minor units. For GHS, `-1050n` means an outflow of GH₵10.50. CLI JSON serializes minor units as decimal strings.
- Use `localDate` for the statement's calendar date. The library also returns `occurredAt` at noon UTC for date-only compatibility.
- Row numbers start at 1 after the header and refer to parsed, nonempty data rows. They can differ from physical file line numbers.
- For malformed quotes, `parseCsv` throws a `SyntaxError` with the one-based input record number, including the header and blank records. CRLF, LF and CR each end one record outside quotes. Newlines inside quoted fields stay in the same record. The message omits field contents.
- `readPdfStatement` returns the extracted header and cells. `parseCsv`, `guessMapping`, and `mapRows` can also be used separately.

## Column mapping

The importer recognizes common date, description, amount, debit, credit, reference, and running-balance headers. It prefers day-first dates when the data fits both slash-date orders. For a different layout or ambiguous date order, use an explicit zero-based mapping.

```sh
statement-importer statement.csv --mapping examples/mapping.json
statement-importer headerless.csv --no-header --mapping examples/mapping.json
```

If two columns are named `Amount` (ignoring case and surrounding spaces), the importer won't guess between them. For `Date,Description,Amount,Amount`, use `--mapping` with `{"date":0,"description":1,"amount":3,"dateFormat":"YYYY-MM-DD"}` to take the second amount.

For split amounts, duplicate `Debit` or `Credit` headers also require a choice. For `Date,Description,Debit,Credit,Credit`, use `--mapping` with `{"date":0,"description":1,"debit":2,"credit":4,"dateFormat":"YYYY-MM-DD"}` to select the second credit. A signed amount derived from before and after balances still takes priority during automatic detection.

The same rule applies to duplicate `Balance` headers. For `Date,Description,Amount,Balance,Balance`, use `--mapping` with `{"date":0,"description":1,"amount":2,"balance":4,"dateFormat":"YYYY-MM-DD"}` to verify the second balance with `--verify-balances`. Set `balance` to `3` for the first. `Balance Before` and `Balance After` are distinct headers.

The included mapping is for date, description, signed amount, and reference in the first four columns with day-first slash dates. You can map a signed amount column or separate debit and credit columns. Optional balance and reference fields may be omitted. To override the date format without supplying a full mapping, use `--date-format MM/DD/YYYY` or pass `dateFormat` to the TypeScript API.

When inferring mappings for wallet statements, the importer uses the difference between before and after balances as the signed amount. This includes fees already reflected in the balances. Rows with no stated balance movement are sent to the rejected-row list. Existing SaveWise gap inference is available explicitly via `withSignedAmount(rows, { inferBalanceGaps: true })`. Its synthetic adjustment rows need review before posting to a ledger.

## Export to Actual Budget or Actual Bench

```sh
statement-importer wallet.pdf --format actual-csv --verify-balances > actual-import.csv
```

The export writes `Date`, `Description`, `Amount`, and `Reference`. Amounts are signed decimals in major units. In the receiving import screen, map Description to Payee and use the Amount column as-is. In Actual Bench, map Reference if you want to retain the transaction reference.

The library equivalent is `toActualCsv(result)`. Both entry points refuse to create an Actual CSV if any rows were rejected.

### Check running balances

Use `--verify-balances` to require that each consecutive transaction reconciles with the previous reported balance. Any rejected row or failed or inconclusive balance check leaves stdout empty. Dates determine the direction when they are in chronological order. If the direction is unclear, supply `--balance-order oldest-first` or `--balance-order newest-first` with the verification flag. The library exposes `auditRunningBalances(result.parsed, { order })` for callers that want the checked transition count, unmatched balances and row numbers. Review `result.errors` alongside that report.

This check needs at least two transactions and a running balance for each. It checks transitions between reported balances without verifying the balance before the first row or proving the source statement is complete.

## CLI output and limits

- `--format json` writes transactions and row errors. `--format csv` writes only accepted transactions. Rejection counts and the first rejected row numbers go to stderr.
- Exit status **0** means success, **1** means an input or configuration error, **2** means one or more rows were rejected, and **3** means balance verification was requested and could not pass. JSON and standard CSV can include valid rows on exit **2**. Actual CSV and verified exports require a clean result and write zero bytes to stdout on exit **2** or **3**.
- Files are limited to 20 MiB and PDFs to 60 pages. For an encrypted PDF, supply the password using `STATEMENT_PDF_PASSWORD`. The library accepts a `password` option.
- CSV input uses UTF-8, commas, and up to two decimal places. Negative signs, parentheses, debit markers, and common Ghana cedi prefixes are supported. Review the mapping and totals before using an unfamiliar format.
- PDF extraction is heuristic and works on embedded text tables. If a detected transaction header changes across pages, the import stops so amounts stay mapped to the correct columns. For scans or unsupported layouts, use the provider's CSV export. The importer does not perform OCR.

See [CONTRIBUTING.md](CONTRIBUTING.md) for fixture and test guidance. Licensed under the [MIT License](LICENSE).

### Troubleshoot a failed import

Run these examples from the repository root after `npm run build`. They use fictional records and intentionally exit with a nonzero status. Check stderr for the diagnosis before importing any output.

| Exit | Command | What happened and what to do |
| --- | --- | --- |
| 1 | `node dist/cli.js test/fixtures/partial.csv --unknown` | The CLI rejected the option before reading the file. Remove `--unknown` and rerun to check the rows. |
| 2 | `node dist/cli.js test/fixtures/partial.csv` | The JSON contains one valid transaction and an error for data row 2. Check the original amount, replace `n/a` in a working copy with the verified value and rerun. |
| 3 | `node dist/cli.js test/fixtures/balance-mismatch.csv --verify-balances` | Data row 2 reports 102, but 110 minus 7 gives 103. Check the transaction order, amount and balance against the source before retrying. |

To see how a strict export handles the same rejected row, run `node dist/cli.js test/fixtures/partial.csv --format actual-csv`. It exits with 2 and writes nothing to stdout. The failed balance check above also leaves stdout empty.

## Contribute

[Run a two-row example and find a first issue](CONTRIBUTING.md). Please use fictional financial records in all reports and tests.
