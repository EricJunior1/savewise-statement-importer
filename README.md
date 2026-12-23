# SaveWise Statement Importer

A TypeScript library and CLI that normalize bank and mobile-money statements from CSV or text PDFs. Parsing runs locally on Node.js 22 or later. The importer does not need a database, API key, or connection to SaveWise.

## Run from source

```sh
npm ci
npm test
node dist/cli.js examples/mobile-money.csv
node dist/cli.js examples/mobile-money.csv --format csv
```

To install a local build, run `npm pack`, then `npm install -g ./ericjunior1-statement-importer-0.1.0.tgz`. The installed command is `statement-importer`.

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
- `readPdfStatement` returns the extracted header and cells. `parseCsv`, `guessMapping`, and `mapRows` can also be used separately.

## Column mapping

The importer recognizes common date, description, amount, debit, credit, reference, and running-balance headers. It prefers day-first dates when the data fits both slash-date orders. For a different layout or ambiguous date order, use an explicit zero-based mapping.

```sh
statement-importer statement.csv --mapping examples/mapping.json
statement-importer headerless.csv --no-header --mapping examples/mapping.json
```

The included mapping is for date, description, signed amount, and reference in the first four columns with day-first slash dates. You can map a signed amount column or separate debit and credit columns. Optional balance and reference fields may be omitted. The TypeScript API also accepts a `dateFormat` override when guessing columns.

When inferring mappings for wallet statements, the importer uses the difference between before and after balances as the signed amount. This includes fees already reflected in the balances. Rows with no stated balance movement are sent to the rejected-row list. Existing SaveWise gap inference is available explicitly via `withSignedAmount(rows, { inferBalanceGaps: true })`. Its synthetic adjustment rows need review before posting to a ledger.

## CLI output and limits

- `--format json` writes transactions and row errors. `--format csv` writes only accepted transactions. Rejection counts and the first rejected row numbers go to stderr.
- Exit status **0** means every mapped row passed, **1** means the input or configuration failed, and **2** means the output is partial. Check the exit status before consuming the output.
- Files are limited to 20 MiB and PDFs to 60 pages. For an encrypted PDF, supply the password using `STATEMENT_PDF_PASSWORD`. The library accepts a `password` option.
- CSV input uses UTF-8, commas, and up to two decimal places. Negative signs, parentheses, debit markers, and common Ghana cedi prefixes are supported. Review the mapping and totals before using an unfamiliar format.
- PDF extraction is heuristic and works on embedded text tables. For scans or unsupported layouts, use the provider's CSV export. The importer does not perform OCR.

See [CONTRIBUTING.md](CONTRIBUTING.md) for fixture and test guidance. Licensed under the [MIT License](LICENSE).
