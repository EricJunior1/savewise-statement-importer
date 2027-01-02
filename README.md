# SaveWise Statement Importer

A TypeScript library and CLI that normalize bank and mobile-money statements from CSV or text PDFs. Parsing runs locally on Node.js 22 or later. The importer does not need a database, API key, or connection to SaveWise.

[Open the free statement converter](https://savewise-statement-converter.vercel.app/). Try a synthetic file first. CSV and text PDF parsing take place in the browser. No statement uploads, accounts, analytics or remote dependencies are needed. The browser supports CSV, Actual Budget CSV, JSON, Excel and a Firefly III column layout. If a description or reference contains a character that Excel cannot store, the converter shows the worksheet row and field and keeps the preview available. Choose JSON to preserve the original text. Check mappings and signed amounts before importing into a ledger. Firefly III end-to-end imports remain unverified.

## Install and try it

SaveWise 0.3.15 ignores Withdrawal Charge when selecting payment amounts, prefers Date & Time over a fallback Due Date and rejects line breaks between a time and AM or PM. Valid multiline descriptions remain intact.


JavaScript callers should pass booleans for `hasHeader` and `inferBalanceGaps`, a supported date format for wallet imports and decimal strings for numeric `toCsv` cells. Invalid values now raise errors. Valid TypeScript calls keep their existing signatures.

See the [accounting examples](examples/accounting/README.md) for GnuCash, hledger and Money Manager EX.

```sh
npm install @ericjunior1/statement-importer
npx statement-importer --version
```

Save these two fictional transactions as `wallet.csv`.

```csv
Transaction Date,Trans. Type,Amount,Bal Before,Bal After,F_ID
23-Dec-2026,CASH_IN,100.00,25.00,125.00,example-01
24-Dec-2026,TRANSFER,10.00,125.00,114.50,example-02
```

```sh
npx statement-importer wallet.csv --verify-balances --format actual-csv
```

The two signed amounts are `100.00` and `-10.50`. The second row shows a transfer of 10.00, but the wallet balance fell by 10.50. SaveWise includes the extra 0.50 in the movement. Check the opening amount separately.

**Check the mapping before importing.** In this release, headings such as [Credit Score or Debit Limit](https://github.com/EricJunior1/savewise-statement-importer/issues/30) can override Amount. [Repeated before or after balances](https://github.com/EricJunior1/savewise-statement-importer/issues/31) can also change the sign of a transaction. Use an [explicit mapping](#column-mapping) for a trusted signed amount or clean up ambiguous headings first.

## Ghana wallet CSV examples

[Compare Ghana wallet imports across Actual Budget, Aurum, MoneyMatter and Beancount](https://github.com/EricJunior1/savewise-statement-importer/blob/main/examples/ghana-wallets.md).

[Verify the samples in GnuCash, hledger and Money Manager Ex](https://github.com/EricJunior1/savewise-statement-importer/blob/main/examples/accounting/README.md).


[Try two synthetic imports in Actual Budget and Actual Bench](examples/momo-lens/README.md). Version 0.3.0 recognizes the complete example headers, optionally after one matching wallet title. MTN-style Amount is signed and excludes separate Fees and Tax. Telecel-style Withdrawn is a debit of either sign and only completed transactions are accepted. Inspect the source before relying on these assumptions. An explicit mapping bypasses these presets. Other layouts still use the generic importer.

Browser bundlers can import `importCsv`, `auditRunningBalances` and `toActualCsv` from `@ericjunior1/statement-importer/csv` without loading the PDF reader. The CLI and PDF instructions below use Node.js.

Try the [Beancount example](examples/beancount/) to turn synthetic MTN and Telecel wallet statements into reviewable double-entry journals with closing balance assertions.

[Preview wallet credits for ReceiptOps](examples/receiptops/) and check how unmatched payments appear in its reconciliation view using fictional records.

## Compatibility checks

The following checks used 34 fictional GHS transactions across three statements. The CSVs were mapped to each reader's columns. These results describe local tests only.

| Reader | What was checked |
| --- | --- |
| [Ekwo OS](https://github.com/Ekwo-ai/ekwo-os/discussions/387) | All three statements balanced in the CSV reader from `@ekwo-ai/bank-statement-formats` 0.38.0, with zero violations. |
| [PennyWise](https://github.com/sarim2000/pennywiseai-tracker) | The Kotlin importer parsed 34 rows with positive magnitudes and Income or Expense types. A local data class stood in for Android storage. |
| [Sure](https://github.com/we-promise/sure) | The CSV and row methods parsed 34 dates and amounts using signed amounts with **inflows positive**. Sure records inflows internally as negative. |

These checks do not cover account creation, saving to a ledger or duplicate detection in the apps. Preview the results in a test account before importing real data.

## Run from source

```sh
npm ci
npm test
node dist/cli.js examples/mobile-money.csv
node dist/cli.js examples/mobile-money.csv --format csv
```

To test a local package, run `npm pack` and pass the generated archive path to `npm install`. The installed command is `statement-importer`.

Rebuild the converter with `npm run build:web` and serve it with `python3 -m http.server 8000 --bind 127.0.0.1 --directory docs`. The source is in `web/app.js`, `docs/index.html` and `docs/style.css`.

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
- Amounts and balances use exact `bigint` minor units. For GHS, `-1050n` means an outflow of GH₵10.50. CLI JSON serializes minor units as decimal strings. Debit and credit amounts, MTN fees and tax, and Telecel withdrawals must be on one line, even in quoted CSV cells; ordinary surrounding spaces and multiline descriptions remain supported. Signed amounts and balances accept a leading ASCII hyphen-minus (`-`) or Unicode minus (`−`, U+2212), but not repeated signs or conflicting direction markers.
- Use `localDate` for the statement's calendar date. The library also returns `occurredAt` at noon UTC for date-only compatibility.
- Row numbers start at 1 after the header and refer to parsed, nonempty data rows. They can differ from physical file line numbers.
- CSV imports use commas by default. For semicolon-separated files, use `importCsv(text, { delimiter: ";" })` or `parseCsv(text, { delimiter: ";" })` from either library entry point. Only `","` and `";"` are supported. Quoted fields can contain either character and span multiple lines. In the CLI, run `statement-importer statement.csv --delimiter ';'`. Quote the semicolon so the shell passes it as an argument. This option applies only to CSV input. CSV exports still use commas.
- For malformed quotes, `parseCsv` throws a `SyntaxError` with the one-based input record number, including the header and blank records. CRLF, LF and CR each end one record outside quotes. Newlines inside quoted fields stay in the same record. The message omits field contents.
- `readPdfStatement` returns the extracted header and cells. `parseCsv`, `guessMapping`, and `mapRows` can also be used separately.

## Column mapping

The importer recognizes common date, description, amount, debit, credit, reference, and running-balance headers. It prefers day-first dates when the data fits both slash-date orders. For a different layout or ambiguous date order, use an explicit zero-based mapping.

```sh
statement-importer statement.csv --mapping examples/mapping.json
statement-importer headerless.csv --no-header --mapping examples/mapping.json
```

CLI mapping files accept only `date`, `description`, `amount`, `debit`, `credit`, `reference`, `balance`, and `dateFormat` keys. Misspelled or unknown keys are configuration errors, not ignored columns.

If two columns are named `Amount` (ignoring case and surrounding spaces), the importer won't guess between them. For `Date,Description,Amount,Amount`, use `--mapping` with `{"date":0,"description":1,"amount":3,"dateFormat":"YYYY-MM-DD"}` to take the second amount. Automatic mapping excludes standalone `Service Charge Amount`, `Transaction Amount Code`, `Commission Amount` and `Withholding Tax Amount` headings. If those are the only apparent amount columns, supply an explicit mapping.

For two columns named `Date` (ignoring case and surrounding spaces), use an explicit mapping. For `Date,Date,Description,Amount`, use `--mapping` with `{"date":1,"description":2,"amount":3,"dateFormat":"YYYY-MM-DD"}` to take the second date. Set `date` to `0` for the first. Distinct headers such as `Date` and `Value Date` are unchanged. When automatic mapping would select `Value Date`, an explicit `Transaction Date` heading takes priority regardless of their column order. Use an explicit mapping to select `Value Date` instead. When the fallback date would otherwise be `Due Date`, automatic mapping prefers `Date & Time` if present, regardless of the order of those two headings. Use an explicit mapping to select `Due Date` instead. Automatic mapping ignores `Date of Birth` headings. If no transaction date is present, provide an explicit mapping.

For split amounts, duplicate `Debit`, `Credit` or `Money Out` headers also require a choice (map a repeated `Money Out` by its zero-based `debit` index). For `Date,Description,Debit,Credit,Credit`, use `--mapping` with `{"date":0,"description":1,"debit":2,"credit":4,"dateFormat":"YYYY-MM-DD"}` to select the second credit. A signed amount derived from before and after balances still takes priority during automatic detection.

The same rule applies to duplicate `Balance` headers. For `Date,Description,Amount,Balance,Balance`, use `--mapping` with `{"date":0,"description":1,"amount":2,"balance":4,"dateFormat":"YYYY-MM-DD"}` to verify the second balance with `--verify-balances`. Set `balance` to `3` for the first. `Balance Before` and `Balance After` are distinct headers.

The included mapping is for date, description, signed amount, and reference in the first four columns with day-first slash dates. You can map a signed amount column or separate debit and credit columns. Optional balance and reference fields may be omitted. To override the date format without supplying a full mapping, use `--date-format MM/DD/YYYY` or pass `dateFormat` to the TypeScript API. Repeating the same valid CLI date format is allowed, but conflicting `--date-format` options exit with 1 before reading the statement and write no transactions. The same applies to `--format` and `--mapping`.

When inferring mappings for wallet statements, the importer uses the difference between before and after balances as the signed amount. This includes fees already reflected in the balances. Balances that describe money owed, such as `Outstanding Balance Before` or `Loan Opening Balance`, are not used for this. Rows with no stated balance movement are sent to the rejected-row list. If a column is already named `Signed amount` (ignoring case and surrounding spaces), its supplied amounts are used and `derivedAmounts` is false. Existing SaveWise gap inference is available explicitly via `withSignedAmount(rows, { inferBalanceGaps: true })`. A row printed without balances receives a gap only when its amount matches, with or without the row's own fees, or when it has no amount. Otherwise it stays without a signed amount and the gap becomes a separate adjustment. Its synthetic adjustment rows need review before posting to a ledger.

### Compare reported amounts with balance movements

Save this fictional statement as `demo.csv`:

```csv
Date,Description,Amount,Balance Before,Balance After
2026-04-01,Demo,35,20,21
```

The automatic mapping (`statement-importer demo.csv`) derives a signed
amount of **1.00** (100 minor units) from 21.00 − 20.00, rather than using
the reported 35.00. In JSON, `derivedAmounts` is true.

If you have reconciled the statement and know that the reported Amount
column is the intended signed transaction amount, save this explicit
mapping as `map.json` (the balance column is optional):

```json
{"date":0,"description":1,"amount":2,"balance":4,"dateFormat":"YYYY-MM-DD"}
```

Run `statement-importer demo.csv --mapping map.json`. This uses 35.00
(3500 minor units), retains the closing balance of 21.00 and reports
`derivedAmounts: false` in JSON.

Fees or taxes reflected in a wallet's balances may explain a difference,
but do not assume every difference is a fee. If the reported amount,
charges and actual balance movement cannot be reconciled, pause and check
the source before importing. A single row cannot pass the consecutive
running-balance verification described below.

## Export to Actual Budget or Actual Bench

```sh
statement-importer wallet.pdf --format actual-csv --verify-balances > actual-import.csv
```

The export writes `Date`, `Description`, `Amount`, and `Reference`. Amounts are signed decimals in major units. In the receiving import screen, map Description to Payee and use the Amount column as-is. In Actual Bench, map Reference if you want to retain the transaction reference.

The library equivalent is `toActualCsv(result)`. Both entry points refuse to create an Actual CSV if any rows were rejected. If a Description or Reference contains a NUL character, export stops and identifies the field and data row so you can correct the source.

### Check running balances

Use `--verify-balances` to require that each consecutive transaction reconciles with the previous reported balance. Any rejected row or failed or inconclusive balance check leaves stdout empty. Dates determine the direction when they are in chronological order. If the direction is unclear, supply `--balance-order oldest-first` or `--balance-order newest-first` with the verification flag. The library exposes `auditRunningBalances(result.parsed, { order })` for callers that want the checked transition count, unmatched balances and row numbers. Review `result.errors` alongside that report.

In JavaScript, omit `order` to infer the direction or pass `null` for an inconclusive audit. Explicit orders must be `"oldest-first"` or `"newest-first"`. Other values such as `"oldest"` throw a `TypeError`.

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

CSV row errors use one-based **nonempty data rows** (the header is excluded; rejected nonempty rows still count). A blank record such as `,,` is skipped, and a quoted multiline description is one record, not multiple data rows. For example, `node dist/cli.js test/fixtures/record-numbering.csv` exits with 2 and reports the bad amount at data row 2: it is the third data record in the source (fourth CSV record including the header), on physical line 5. In contrast, a malformed-quote `SyntaxError` from `parseCsv` uses the one-based input CSV record number including the header and blank records. Inspect the source record rather than treating the reported number as a physical line.

To see how a strict export handles the same rejected row, run `node dist/cli.js test/fixtures/partial.csv --format actual-csv`. It exits with 2 and writes nothing to stdout. The failed balance check above also leaves stdout empty.

## Contribute

[Run a two-row example and find a first issue](CONTRIBUTING.md). Please use fictional financial records in all reports and tests.

Browse [unassigned starter issues](https://github.com/EricJunior1/savewise-statement-importer/issues?q=is%3Aissue+is%3Aopen+no%3Aassignee+label%3A%22good+first+issue%22). Check for an existing claim or pull request and leave a short comment with your approach. Include a regression test with your fix.

## Contributors

Thank you to the 23 community contributors whose 69 merged pull requests helped shape this release. The links below credit each author and show their changes.

| Contributor | Merged work |
| --- | --- |
| [@0xDemigod](https://github.com/0xDemigod) | [#15](https://github.com/EricJunior1/savewise-statement-importer/pull/15), [#19](https://github.com/EricJunior1/savewise-statement-importer/pull/19), [#26](https://github.com/EricJunior1/savewise-statement-importer/pull/26), [#29](https://github.com/EricJunior1/savewise-statement-importer/pull/29), [#53](https://github.com/EricJunior1/savewise-statement-importer/pull/53), [#72](https://github.com/EricJunior1/savewise-statement-importer/pull/72), [#78](https://github.com/EricJunior1/savewise-statement-importer/pull/78), [#113](https://github.com/EricJunior1/savewise-statement-importer/pull/113), [#153](https://github.com/EricJunior1/savewise-statement-importer/pull/153) |
| [@4onv](https://github.com/4onv) | [#4](https://github.com/EricJunior1/savewise-statement-importer/pull/4), [#16](https://github.com/EricJunior1/savewise-statement-importer/pull/16) |
| [@adamarfaoui](https://github.com/adamarfaoui) | [#56](https://github.com/EricJunior1/savewise-statement-importer/pull/56), [#70](https://github.com/EricJunior1/savewise-statement-importer/pull/70), [#74](https://github.com/EricJunior1/savewise-statement-importer/pull/74), [#80](https://github.com/EricJunior1/savewise-statement-importer/pull/80), [#92](https://github.com/EricJunior1/savewise-statement-importer/pull/92), [#179](https://github.com/EricJunior1/savewise-statement-importer/pull/179) |
| [@Aditya27-02](https://github.com/Aditya27-02) | [#68](https://github.com/EricJunior1/savewise-statement-importer/pull/68) |
| [@alessiocapelli9-max](https://github.com/alessiocapelli9-max) | [#17](https://github.com/EricJunior1/savewise-statement-importer/pull/17) |
| [@amshivang](https://github.com/amshivang) | [#79](https://github.com/EricJunior1/savewise-statement-importer/pull/79) |
| [@arry043](https://github.com/arry043) | [#18](https://github.com/EricJunior1/savewise-statement-importer/pull/18) |
| [@Blessing-co](https://github.com/Blessing-co) | [#170](https://github.com/EricJunior1/savewise-statement-importer/pull/170) |
| [@Dileepreddy93](https://github.com/Dileepreddy93) | [#178](https://github.com/EricJunior1/savewise-statement-importer/pull/178), [#182](https://github.com/EricJunior1/savewise-statement-importer/pull/182), [#191](https://github.com/EricJunior1/savewise-statement-importer/pull/191) |
| [@ds0008](https://github.com/ds0008) | [#51](https://github.com/EricJunior1/savewise-statement-importer/pull/51), [#67](https://github.com/EricJunior1/savewise-statement-importer/pull/67), [#110](https://github.com/EricJunior1/savewise-statement-importer/pull/110), [#149](https://github.com/EricJunior1/savewise-statement-importer/pull/149), [#169](https://github.com/EricJunior1/savewise-statement-importer/pull/169), [#172](https://github.com/EricJunior1/savewise-statement-importer/pull/172), [#174](https://github.com/EricJunior1/savewise-statement-importer/pull/174) |
| [@Ermegi](https://github.com/Ermegi) | [#6](https://github.com/EricJunior1/savewise-statement-importer/pull/6) |
| [@Green-Skeleton](https://github.com/Green-Skeleton) | [#177](https://github.com/EricJunior1/savewise-statement-importer/pull/177) |
| [@guantalin50-svg](https://github.com/guantalin50-svg) | [#5](https://github.com/EricJunior1/savewise-statement-importer/pull/5) |
| [@haseemajaz](https://github.com/haseemajaz) | [#99](https://github.com/EricJunior1/savewise-statement-importer/pull/99) |
| [@Imraanabdalla](https://github.com/Imraanabdalla) | [#25](https://github.com/EricJunior1/savewise-statement-importer/pull/25), [#28](https://github.com/EricJunior1/savewise-statement-importer/pull/28), [#55](https://github.com/EricJunior1/savewise-statement-importer/pull/55), [#125](https://github.com/EricJunior1/savewise-statement-importer/pull/125), [#127](https://github.com/EricJunior1/savewise-statement-importer/pull/127), [#129](https://github.com/EricJunior1/savewise-statement-importer/pull/129), [#139](https://github.com/EricJunior1/savewise-statement-importer/pull/139), [#152](https://github.com/EricJunior1/savewise-statement-importer/pull/152), [#171](https://github.com/EricJunior1/savewise-statement-importer/pull/171), [#175](https://github.com/EricJunior1/savewise-statement-importer/pull/175), [#176](https://github.com/EricJunior1/savewise-statement-importer/pull/176) |
| [@joshuajireh135](https://github.com/joshuajireh135) | [#71](https://github.com/EricJunior1/savewise-statement-importer/pull/71) |
| [@mingqian-lab](https://github.com/mingqian-lab) | [#27](https://github.com/EricJunior1/savewise-statement-importer/pull/27) |
| [@Murtuza-Chawala](https://github.com/Murtuza-Chawala) | [#39](https://github.com/EricJunior1/savewise-statement-importer/pull/39), [#40](https://github.com/EricJunior1/savewise-statement-importer/pull/40), [#54](https://github.com/EricJunior1/savewise-statement-importer/pull/54), [#69](https://github.com/EricJunior1/savewise-statement-importer/pull/69), [#73](https://github.com/EricJunior1/savewise-statement-importer/pull/73), [#81](https://github.com/EricJunior1/savewise-statement-importer/pull/81), [#91](https://github.com/EricJunior1/savewise-statement-importer/pull/91), [#93](https://github.com/EricJunior1/savewise-statement-importer/pull/93), [#100](https://github.com/EricJunior1/savewise-statement-importer/pull/100), [#111](https://github.com/EricJunior1/savewise-statement-importer/pull/111), [#114](https://github.com/EricJunior1/savewise-statement-importer/pull/114), [#124](https://github.com/EricJunior1/savewise-statement-importer/pull/124), [#173](https://github.com/EricJunior1/savewise-statement-importer/pull/173), [#181](https://github.com/EricJunior1/savewise-statement-importer/pull/181) |
| [@rajatkolhapure](https://github.com/rajatkolhapure) | [#112](https://github.com/EricJunior1/savewise-statement-importer/pull/112) |
| [@rajumuke-dev](https://github.com/rajumuke-dev) | [#52](https://github.com/EricJunior1/savewise-statement-importer/pull/52) |
| [@sar-kaar](https://github.com/sar-kaar) | [#123](https://github.com/EricJunior1/savewise-statement-importer/pull/123), [#130](https://github.com/EricJunior1/savewise-statement-importer/pull/130) |
| [@shubham17290](https://github.com/shubham17290) | [#90](https://github.com/EricJunior1/savewise-statement-importer/pull/90) |
| [@yusufdhansay](https://github.com/yusufdhansay) | [#151](https://github.com/EricJunior1/savewise-statement-importer/pull/151) |

### Release acknowledgements

Thanks to @Murtuza-Chawala for timestamp selection (#181) and @Dileepreddy93 for checking AM and PM separators (#182) and invisible descriptions (#191).

Thanks to @Blessing-co, @Green-Skeleton and @Dileepreddy93 for their first merged contributions, and to @Imraanabdalla, @ds0008, @Murtuza-Chawala and @adamarfaoui for their continued work on 0.3.14.

Thanks to @Imraanabdalla for PDF merchant handling, @yusufdhansay for deposit detection, @0xDemigod for truncated row validation and @ds0008 for Telecel withdrawal support in v0.3.13.

Thanks to [@Imraanabdalla](https://github.com/Imraanabdalla) for CSV delimiters, soft hyphen handling and header validation, and [@sar-kaar](https://github.com/sar-kaar) for checking repeated CLI options.

Thanks to [@sar-kaar](https://github.com/sar-kaar) for BOM support in mapping files and [@Murtuza-Chawala](https://github.com/Murtuza-Chawala) for validating single-line debit, credit and wallet amounts in v0.3.11. Thanks to [@Imraanabdalla](https://github.com/Imraanabdalla) for balance order validation.

Thanks to [@ds0008](https://github.com/ds0008) and [@Murtuza-Chawala](https://github.com/Murtuza-Chawala) for improving automatic mapping in v0.3.10. Thanks to [@rajatkolhapure](https://github.com/rajatkolhapure) for safer CLI errors and [@0xDemigod](https://github.com/0xDemigod) for the date correction.

Thanks to [@adamarfaoui](https://github.com/adamarfaoui), [@Murtuza-Chawala](https://github.com/Murtuza-Chawala) and [@haseemajaz](https://github.com/haseemajaz) for their contributions to v0.3.9.

Thanks to [@0xDemigod](https://github.com/0xDemigod), [@amshivang](https://github.com/amshivang), [@adamarfaoui](https://github.com/adamarfaoui), [@Murtuza-Chawala](https://github.com/Murtuza-Chawala), [@shubham17290](https://github.com/shubham17290) for the six pull requests in v0.3.8.

Thanks to [@0xDemigod](https://github.com/0xDemigod), [@adamarfaoui](https://github.com/adamarfaoui), [@Aditya27-02](https://github.com/Aditya27-02), [@ds0008](https://github.com/ds0008), [@joshuajireh135](https://github.com/joshuajireh135), [@Murtuza-Chawala](https://github.com/Murtuza-Chawala) for the 8 pull requests in v0.3.7.

Thanks to [@ds0008](https://github.com/ds0008), [@rajumuke-dev](https://github.com/rajumuke-dev), [@0xDemigod](https://github.com/0xDemigod), [@Murtuza-Chawala](https://github.com/Murtuza-Chawala), [@Imraanabdalla](https://github.com/Imraanabdalla) and [@adamarfaoui](https://github.com/adamarfaoui) for the six CSV fixes in v0.3.6.

Thanks to [@0xDemigod](https://github.com/0xDemigod), [@4onv](https://github.com/4onv), [@Ermegi](https://github.com/Ermegi), [@Imraanabdalla](https://github.com/Imraanabdalla), [@alessiocapelli9-max](https://github.com/alessiocapelli9-max), [@arry043](https://github.com/arry043), [@guantalin50-svg](https://github.com/guantalin50-svg), [@mingqian-lab](https://github.com/mingqian-lab) and [@Murtuza-Chawala](https://github.com/Murtuza-Chawala) for the 15 pull requests merged through v0.3.5. Thanks also to [@cschanhniem](https://github.com/cschanhniem) for reviewing [how balance cells are handled](https://github.com/EricJunior1/savewise-statement-importer/pull/29).
