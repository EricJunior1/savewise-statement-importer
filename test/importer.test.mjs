import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { guessMapping, importCsv, importPdf, parseCsv, parseStatementDate, toActualCsv, toCsv, withSignedAmount } from "../dist/index.js";

const fixture = (name) => new URL(`./fixtures/${name}`, import.meta.url);
const example = new URL("../examples/mobile-money.csv", import.meta.url);
const cli = (input, ...args) => spawnSync(process.execPath, [
  fileURLToPath(new URL("../dist/cli.js", import.meta.url)),
  fileURLToPath(input),
  ...args,
], { encoding: "utf8" });

test("CSV handles BOM, escaped quotes, CRLF and quoted newlines", () => {
  assert.deepEqual(parseCsv('\uFEFFA,B\r\n"a""b","c\nd"\r\n'), [["A", "B"], ['a"b', "c\nd"]]);
});

test("CSV reports a stray quote in the first record without echoing the field", () => {
  assert.throws(() => parseCsv('sample,un"expected'),
    new SyntaxError("Unexpected quote in an unquoted CSV field (record 1)"));
});

test("CSV counts a blank record and each CRLF once after a quoted field", () => {
  assert.throws(() => parseCsv('A,B\r\n\r\nsample,"label"x'),
    new SyntaxError("Unexpected character after a quoted CSV field (record 3)"));
});

test("CSV ignores quoted newlines when locating an unfinished final field", () => {
  assert.throws(() => parseCsv('A,B\nfirst,"two\r\nlines"\rsecond,"still\nopen'),
    new SyntaxError("CSV ends inside a quoted field (record 3)"));
});

test("signed Ghanaian money, exact minor units and bad dates", () => {
  const result = importCsv('Date,Description,Amount,Balance\n2026-01-02,Deposit,"GHS 1,234.56",1500\n2026-01-03,Purchase,10.01DR,1489.99\n2026-02-30,Invalid,50,1');
  assert.deepEqual(result.parsed.map((row) => row.signedAmountMinor), [123456n, -1001n]);
  assert.equal(result.parsed[1].balanceMinor, 148999n);
  assert.equal(result.errors[0].rowNumber, 3);
  assert.equal(result.parsed[0].occurredAt.toISOString(), "2026-01-02T12:00:00.000Z");
  const unsafeDate = importCsv('Date,Description,Amount\n2026-01-02garbage,Deposit,20', { dateFormat: "YYYY-MM-DD" });
  assert.equal(unsafeDate.errors.length, 1);
});

test("invalid date diagnostics retain the expected format without exposing the raw value", async () => {
  const raw = await readFile(fixture("invalid-date.csv"), "utf8");
  const result = importCsv(raw);
  assert.deepEqual(result.parsed.map(row => [row.localDate, row.signedAmountMinor]), [["2026-04-02", 2000n]]);
  assert.deepEqual(result.errors, [{
    rowNumber: 2,
    message: "Unrecognised date (expected YYYY-MM-DD)",
    raw: ["PRIVATE-DEMO", "Example", "15"],
  }]);
  assert.ok(!result.errors[0].message.includes("PRIVATE-DEMO"));
});

test("CLI JSON date errors omit raw date values and preserve valid transactions", () => {
  const result = cli(fixture("invalid-date.csv"));
  assert.equal(result.status, 2, result.stderr);
  const { transactions, errors } = JSON.parse(result.stdout);
  assert.deepEqual(transactions.map(row => [row.localDate, row.signedAmountMinor]), [["2026-04-02", "2000"]]);
  assert.deepEqual(errors, [{ rowNumber: 2, message: "Unrecognised date (expected YYYY-MM-DD)" }]);
  assert.ok(!result.stdout.includes("PRIVATE-DEMO"));
  assert.ok(!result.stderr.includes("PRIVATE-DEMO"));
  const strict = cli(fixture("invalid-date.csv"), "--format", "actual-csv");
  assert.equal(strict.status, 2, strict.stderr);
  assert.equal(strict.stdout, "");
  assert.ok(!strict.stderr.includes("PRIVATE-DEMO"));
});

test("missing signed amounts are distinct from explicit zero in an ordinary statement", async () => {
  const result = importCsv(await readFile(fixture("missing-signed-amount.csv"), "utf8"));
  assert.equal(result.derivedAmounts, false);
  assert.deepEqual(result.errors.map(({ rowNumber, message }) => [rowNumber, message]), [
    [1, "Missing signed amount"], [2, "Missing signed amount"], [3, "Missing signed amount"],
    [4, "Amount is zero"],
  ]);
  assert.deepEqual(result.parsed.map(row => [row.rowNumber, row.localDate, row.signedAmountMinor]), [
    [5, "2026-04-06", 1234n], [6, "2026-04-07", -567n],
  ]);
});

test("CLI diagnoses missing signed amounts and refuses strict partial exports", () => {
  const result = cli(fixture("missing-signed-amount.csv"));
  assert.equal(result.status, 2, result.stderr);
  const { transactions, errors } = JSON.parse(result.stdout);
  assert.deepEqual(errors, [
    { rowNumber: 1, message: "Missing signed amount" },
    { rowNumber: 2, message: "Missing signed amount" },
    { rowNumber: 3, message: "Missing signed amount" },
    { rowNumber: 4, message: "Amount is zero" },
  ]);
  assert.deepEqual(transactions.map(row => row.signedAmountMinor), ["1234", "-567"]);
  const strict = cli(fixture("missing-signed-amount.csv"), "--format", "actual-csv");
  assert.equal(strict.status, 2, strict.stderr);
  assert.equal(strict.stdout, "");
});

test("signed amounts allow grouped thousands but not split digits or lines", () => {
  const valid = ["  GHS 1 234.56  ", "GH₵ 1 234.56 DR", "(1 234.56)", "1 234 567.89"];
  const invalid = ["1 2.50", "1\n2.50", "1\r2.50", "1 234.5 6", "12 34 567.89", "1 234,567.89"];
  const rows = [...valid, ...invalid].map(amount => `2026-04-02,Demo,"${amount}"`);
  const result = importCsv(["Date,Description,Amount", ...rows].join("\n"));
  assert.deepEqual(result.parsed.map(row => row.signedAmountMinor), [123456n, -123456n, -123456n, 123456789n]);
  assert.deepEqual(result.errors.map(row => row.rowNumber), [5, 6, 7, 8, 9, 10]);
  for (const [i, error] of result.errors.entries()) {
    assert.ok(!error.message.includes(invalid[i]));
  }
});

test("split amounts validate groups on both debit and credit", () => {
  const result = importCsv('Date,Description,Debit,Credit\n2026-04-02,Demo," GHS 1 234.56 ",\n2026-04-03,Demo,,"2 345.67"\n2026-04-04,Demo,"1 2.50",\n2026-04-05,Demo,,"1\n2.50"');
  assert.deepEqual(result.parsed.map(row => row.signedAmountMinor), [-123456n, 234567n]);
  assert.deepEqual(result.errors.map(row => row.rowNumber), [3, 4]);
});

test("Value Date does not displace Amount or a standalone Value column", () => {
  for (const header of ["Value Date,Description,Amount", "Value Date,Description,Value"]) {
    const result = importCsv(header + "\n2026-04-02,Demo,88");
    assert.equal(result.mapping.amount, 2);
    assert.deepEqual(result.errors, []);
    assert.equal(result.parsed[0].localDate, "2026-04-02");
    assert.equal(result.parsed[0].signedAmountMinor, 8800n);
  }
  const both = "Value Date,Description,Value,Amount\n2026-04-02,Demo,90,88";
  assert.equal(importCsv(both).parsed[0].signedAmountMinor, 8800n);
  const mapped = importCsv(both, { mapping: { date: 0, description: 1, amount: 2, dateFormat: "YYYY-MM-DD" } });
  assert.equal(mapped.parsed[0].signedAmountMinor, 9000n);
});

test("exact Amount takes priority over a Fee Amount column", () => {
  const csv = "Value Date,Description,Fee Amount,Amount\n2026-04-02,Demo,2,88";
  const result = importCsv(csv);
  assert.equal(result.mapping.amount, 3);
  assert.equal(result.parsed[0].signedAmountMinor, 8800n);
});

test("Amount Paid wins over Fee Amount in either column order", () => {
  for (const [columns, values, amount] of [
    ["Fee Amount,Amount Paid", "1,36", 3],
    ["Amount Paid,Fee Amount", "36,1", 2],
  ]) {
    const result = importCsv(`Date,Description,${columns}\n2026-04-02,Demo,${values}`);
    assert.deepEqual(result.errors, []);
    assert.equal(result.mapping.amount, amount);
    assert.equal(result.parsed[0].localDate, "2026-04-02");
    assert.equal(result.parsed[0].signedAmountMinor, 3600n);
  }
});

test("fee columns require an explicit mapping when no transaction amount is present", () => {
  for (const header of ["Fee Amount", "FEES_VALUE", "DebitFee"]) {
    const csv = `Date,Description,${header}\n2026-04-02,Demo,1`;
    assert.throws(() => importCsv(csv), /Provide a mapping/);
    const mapping = { date: 0, description: 1, amount: 2, dateFormat: "YYYY-MM-DD" };
    assert.equal(importCsv(csv, { mapping }).parsed[0].signedAmountMinor, 100n);
  }
});

test("duplicate Date headers require an explicit column", () => {
  for (const columns of ["Date,Date", " date ,DATE"]) {
    const csv = `${columns},Description,Amount\n2026-04-01,2026-04-02,Demo,12`;
    const [header, ...rows] = parseCsv(csv);
    const guessed = guessMapping(header, rows);
    assert.equal(guessed.date, undefined);
    assert.equal(guessed.dateFormat, undefined);
    for (const options of [{}, { dateFormat: "YYYY-MM-DD" }]) {
      assert.throws(() => importCsv(csv, options), (error) => {
        assert.match(error.message, /multiple Date columns.*--mapping/i);
        assert.doesNotMatch(error.message, /Demo|2026|12/);
        return true;
      });
    }
    for (const date of [0, 1]) {
      const result = importCsv(csv, { mapping: { date, description: 2, amount: 3, dateFormat: "YYYY-MM-DD" } });
      assert.equal(result.mapping.date, date);
      assert.deepEqual(result.errors, []);
      assert.equal(result.parsed[0].localDate, date === 0 ? "2026-04-01" : "2026-04-02");
      assert.equal(result.parsed[0].signedAmountMinor, 1200n);
    }
    const invalid = importCsv(csv.replace("2026-04-02", "not a date"), {
      mapping: { date: 1, description: 2, amount: 3, dateFormat: "YYYY-MM-DD" },
    });
    assert.equal(invalid.parsed.length, 0);
    assert.match(invalid.errors[0].message, /Unrecognised date/);
  }
});

test("distinct Date and Value Date headers keep their existing automatic mapping", () => {
  for (const columns of ["Date,Value Date", "Transaction Date,Value Date", "Value Date,Transaction Date"]) {
    const csv = `${columns},Description,Amount\n2026-04-01,2026-04-02,Demo,12`;
    const result = importCsv(csv);
    assert.equal(result.mapping.date, 0);
    assert.deepEqual(result.errors, []);
    assert.equal(result.parsed[0].localDate, "2026-04-01");
    assert.equal(result.parsed[0].signedAmountMinor, 1200n);
  }
});

test("duplicate Amount headers require an explicit column", () => {
  for (const columns of ["Amount,Amount", " amount ,AMOUNT"]) {
    const csv = `Date,Description,${columns}\n2026-04-02,Demo,10,90`;
    const [header, ...rows] = parseCsv(csv);
    assert.equal(guessMapping(header, rows).amount, undefined);
    assert.throws(() => importCsv(csv), (error) => {
      assert.match(error.message, /multiple Amount columns.*--mapping/i);
      assert.doesNotMatch(error.message, /Demo|2026|10|90/);
      return true;
    });
    const mapping = { date: 0, description: 1, amount: 3, dateFormat: "YYYY-MM-DD" };
    const result = importCsv(csv, { mapping });
    assert.equal(result.parsed[0].signedAmountMinor, 9000n);
  }
});

test("balance changes still supply the signed amount with duplicate Amount headers", () => {
  const csv = "Date,Description,Amount,Amount,Balance Before,Balance After\n2026-04-02,Demo,10,90,120,105";
  const result = importCsv(csv);
  assert.equal(result.derivedAmounts, true);
  assert.equal(result.parsed[0].signedAmountMinor, -1500n);
});

test("Value Date alone does not count as an amount", () => {
  assert.throws(() => importCsv("Value Date,Description\n2026-04-02,Demo"), /amount or debit\/credit columns/);
  assert.throws(() => importCsv("Date,Value Date,Description\n2026-04-02,2026-04-03,Demo"), /amount or debit\/credit columns/);
});

test("secondary date headers are never inferred as money columns", () => {
  for (const header of ["ValueDate", "Value_Date", "valuedate", "Credit Date", "Debit Date", "CreditDate", "Debit_Date"]) {
    assert.throws(() => importCsv(`Date,${header},Description\n2026-04-02,20260403,Demo`), /amount or debit\/credit columns/);
  }
  const both = "Date,Credit Date,Debit Date,Description,Amount\n2026-04-02,20260403,20260403,Demo,88";
  assert.equal(importCsv(both).parsed[0].signedAmountMinor, 8800n);
  const split = "Date,Credit Date,Debit Date,Description,Credit,Debit\n2026-04-02,20260403,20260403,Demo,88,";
  assert.equal(importCsv(split).parsed[0].signedAmountMinor, 8800n);
});

test("date-like headers are recognized without mistaking other words for dates", () => {
  for (const header of ["ValueDate", "Value_Date", "valuedate"]) {
    assert.equal(importCsv(`${header},Description,Value\n2026-04-02,Demo,88`).parsed[0].signedAmountMinor, 8800n);
  }
  for (const header of ["Updated Amount", "Candidate Value"]) {
    assert.throws(() => importCsv(`${header},Description,Amount\n2026-04-02,Demo,88`), /amount or debit\/credit columns/);
    const result = importCsv(`Date,Description,${header}\n2026-04-02,Demo,88`);
    assert.equal(result.parsed[0].signedAmountMinor, 8800n);
  }
  const explicit = importCsv("Date,ValueDate,Description\n2026-04-02,88,Demo", {
    mapping: { date: 0, description: 2, amount: 1, dateFormat: "YYYY-MM-DD" },
  });
  assert.equal(explicit.parsed[0].signedAmountMinor, 8800n);
});

test("maps separate debit and credit and reports invalid amounts", () => {
  const result = importCsv('Date,Narration,Debit,Credit\n01/02/2026,In,,10\n02/02/2026,Out,2,\n03/02/2026,Both,2,1\n04/02/2026,Zero,,0');
  assert.deepEqual(result.parsed.map((row) => row.signedAmountMinor), [1000n, -200n]);
  assert.deepEqual(result.errors.map((row) => row.rowNumber), [3, 4]);
});

test("explicit mapping handles headerless CSV and rejects invalid columns", () => {
  const mapping = { date: 0, description: 1, amount: 2, dateFormat: "MM/DD/YYYY" };
  const result = importCsv('02/01/2026,Purchase,(9.20)', { hasHeader: false, mapping });
  assert.equal(result.parsed[0].localDate, "2026-02-01");
  assert.equal(result.parsed[0].signedAmountMinor, -920n);
  assert.throws(() => importCsv("2026-12-23,In,1", { hasHeader: false }), /explicit mapping/);
  assert.throws(() => importCsv("2026-12-23,In,1", { hasHeader: false, mapping: { ...mapping, amount: -1 } }), /in-range/);
  assert.throws(() => importCsv("2026-12-23,In,1", { hasHeader: false, mapping: { ...mapping, amount: 1 } }), /distinct/);
});

test("mobile money derives signed amounts including fees from before and after balances", async () => {
  const result = importCsv(await readFile(example, "utf8"));
  assert.equal(result.derivedAmounts, true);
  assert.deepEqual(result.parsed.map((row) => row.signedAmountMinor), [10000n, -1050n]);
  assert.equal(result.errors.length, 0);
});

test("wallet gap inference is off unless requested, and derived cells preserve the header index", () => {
  const rows = [
    ["Date", "Description", "Amount", "Bal Before", "Bal After", "Reference"],
    ["2026-01-01", "Cash in", "10", "10", "20"],
    ["2026-01-02", "Cash out", "5", "20", "15"],
    ["2026-01-03", "Cash in", "1", "14", "15"],
  ];
  const derived = withSignedAmount(rows);
  assert.equal(derived.length, rows.length);
  assert.equal(derived[1][6], "10.00");
  const withGaps = withSignedAmount(rows, { inferBalanceGaps: true });
  assert.equal(withGaps.length, rows.length + 1);
  assert.equal(withGaps[3][1], "Balance change not listed on the statement");
  assert.equal(withGaps[3][6], "-1.00");

  const details = rows.map(([date, ...rest], i) => [date, i === 0 ? "Payment Details" : "META", ...rest]);
  const gap = withSignedAmount(details, { inferBalanceGaps: true })[3];
  assert.equal(gap[1], "");
  assert.equal(gap[2], "Balance change not listed on the statement");
});

test("CSV output preserves numeric negatives and neutralizes formula-like text", () => {
  assert.equal(toCsv([["  =SAMPLE()", { number: "-100" }, 'a,"b"']]), '\'  =SAMPLE(),-100,"a,""b"""');
  assert.throws(() => toCsv([[{ number: "=1+2" }]]), /Invalid numeric/);
});

test("extracts a synthetic multipage bank PDF with signed rows and leaves input bytes intact", async () => {
  const bytes = await readFile(fixture("bank-statement.pdf"));
  const original = Buffer.from(bytes);
  const result = await importPdf(bytes);
  assert.equal(result.parsed.length, 70);
  assert.equal(result.errors.length, 0);
  assert.equal(result.parsed[0].signedAmountMinor, 450000n);
  assert.ok(result.parsed.some((row) => row.signedAmountMinor < 0n));
  assert.deepEqual(bytes, original);
});

test("extracts standard and newest-first wallet PDF layouts", async () => {
  const wallet = await importPdf(await readFile(fixture("wallet-statement.pdf")));
  assert.equal(wallet.parsed.length, 25);
  assert.equal(wallet.derivedAmounts, true);
  assert.equal(wallet.parsed[1].signedAmountMinor, -587n);
  const momo = await importPdf(await readFile(fixture("momo-statement.pdf")));
  assert.ok(momo.parsed.length >= 5);
  assert.ok(momo.parsed.some((row) => row.signedAmountMinor === -10100n));
  assert.ok(momo.parsed.every((row) => !row.description.includes("Balance change not listed")));
});

test("scanned and invalid PDFs fail with actionable errors", async () => {
  await assert.rejects(importPdf(await readFile(fixture("scanned.pdf"))), /no extractable text/);
  await assert.rejects(importPdf(new Uint8Array([0, 1, 2])), /could not be opened/);
});

test("CLI produces JSON and CSV, with numeric amounts encoded losslessly", () => {
  const json = cli(example);
  assert.equal(json.status, 0, json.stderr);
  assert.equal(JSON.parse(json.stdout).transactions[1].signedAmountMinor, "-1050");
  const csv = cli(example, "--format", "csv");
  assert.equal(csv.status, 0, csv.stderr);
  assert.match(csv.stdout, /TRANSFER,-1050,example-02/);
});

test("CLI reports partial rows and refuses invalid formats", () => {
  const partial = cli(fixture("partial.csv"));
  assert.equal(partial.status, 2, partial.stderr);
  assert.equal(JSON.parse(partial.stdout).transactions.length, 1);
  assert.equal(JSON.parse(partial.stdout).errors[0].rowNumber, 2);
  assert.match(partial.stderr, /Rejected 1/);
  const bad = cli(example, "--format", "other");
  assert.equal(bad.status, 1);
  assert.equal(bad.stdout, "");
});

test("password-protected PDFs require the correct password", async () => {
  const encrypted = await readFile(fixture("password-wallet.pdf"));
  await assert.rejects(importPdf(encrypted), /valid password/);
  await assert.rejects(importPdf(encrypted, { password: "wrong" }), /valid password/);
  const result = await importPdf(encrypted, { password: "fixture-password" });
  assert.equal(result.parsed.length, 25);
});

test("parseStatementDate validates optional 24-hour and AM/PM clock times", () => {
  // Valid times keep the date-only noon UTC compatibility output contract.
  for (const raw of [
    "2026-04-02",
    "2026-04-02 00:00",
    "2026-04-02 12:00",
    "2026-04-02 23:59:59",
    "2026-04-02 12:00 AM",
    "2026-04-02 12:00 PM",
    "2026-04-02 11:59:59 pm",
  ]) {
    const parsed = parseStatementDate(raw, "YYYY-MM-DD");
    assert.deepEqual(parsed, { localDate: "2026-04-02", at: new Date("2026-04-02T12:00:00.000Z") }, raw);
  }
  // Impossible times are rejected across all formats.
  for (const raw of [
    "2026-04-02 28:79",
    "2026-04-02 24:00",
    "2026-04-02 12:60",
    "2026-04-02 12:00:60",
    "2026-04-02 13:00 PM",
    "2026-04-02 00:00 AM",
  ]) {
    assert.equal(parseStatementDate(raw, "YYYY-MM-DD"), null, raw);
  }
  assert.equal(parseStatementDate("02/04/2026 24:00", "DD/MM/YYYY"), null);
  assert.equal(parseStatementDate("02-Apr-2026 13:00 PM", "DD-MMM-YYYY"), null);
  assert.deepEqual(
    parseStatementDate("02-Apr-2026 12:00 PM", "DD-MMM-YYYY"),
    { localDate: "2026-04-02", at: new Date("2026-04-02T12:00:00.000Z") },
  );
});

test("parseStatementDate rejects mixed date delimiters and repeated time separators", () => {
  for (const format of ["DD/MM/YYYY", "MM/DD/YYYY"]) {
    const date = format === "DD/MM/YYYY" ? "2026-03-02" : "2026-02-03";
    const expected = { localDate: date, at: new Date(`${date}T12:00:00.000Z`) };
    for (const delimiter of ["/", ".", "-"]) {
      for (const suffix of ["", " 12:13", "  12:13:14", "T12:13", " 2:13 PM"]) {
        assert.deepEqual(parseStatementDate(`02${delimiter}03${delimiter}2026${suffix}`, format), expected);
      }
      for (const suffix of [" 24:00", "T12:60", " 12:13:60", " 13:00 AM"]) {
        assert.equal(parseStatementDate(`02${delimiter}03${delimiter}2026${suffix}`, format), null);
      }
      for (const other of ["/", ".", "-"].filter(value => value !== delimiter)) {
        assert.equal(parseStatementDate(`02${delimiter}03${other}2026`, format), null);
      }
    }
  }
  for (const [date, format] of [
    ["2026-01-01", "YYYY-MM-DD"], ["02/03/2026", "DD/MM/YYYY"],
    ["02.03.2026", "MM/DD/YYYY"], ["02-Mar-2026", "DD-MMM-YYYY"],
  ]) {
    assert.ok(parseStatementDate(`${date} 12:13`, format));
    assert.ok(parseStatementDate(`${date}T12:13`, format));
    for (const separator of ["TT", " T", "T ", "T T"]) {
      assert.equal(parseStatementDate(`${date}${separator}12:13`, format), null);
    }
  }
});

test("default CSV mapping rejects malformed dates without changing day-first inference or amounts", () => {
  const result = importCsv([
    "Date,Description,Amount",
    "02/03/2026,Valid slash,15",
    "02/03-2026,Invalid mixed,20",
    "03.04.2026 12:13,Valid dot,-5",
    "03-04-2026TT12:13,Invalid time,25",
    "05-06-2026,Valid hyphen,7",
  ].join("\n"));
  assert.equal(result.mapping.dateFormat, "DD/MM/YYYY");
  assert.deepEqual(result.parsed.map(row => [row.localDate, row.signedAmountMinor]), [
    ["2026-03-02", 1500n], ["2026-04-03", -500n], ["2026-06-05", 700n],
  ]);
  assert.deepEqual(result.errors.map(row => row.rowNumber), [2, 4]);
});

test("card numbers and deposit identifiers never replace the transaction amount", () => {
  for (const header of ["Credit Card Number", "Debit Card No.", "Deposit ID", "Withdrawal Reference", "CreditCardNumber", "Deposit_ID"]) {
    const csv = `Date,Description,${header},Amount\n2026-04-02,Demo,1234,-25`;
    assert.equal(importCsv(csv).parsed[0].signedAmountMinor, -2500n);
    assert.throws(() => importCsv(`Date,Description,${header}\n2026-04-02,Demo,1234`), /mapping/i);
  }
  assert.equal(importCsv("Date,Description,Debit Card Amount\n2026-04-02,Demo,25").parsed[0].signedAmountMinor, -2500n);
  const csv = "Date,Description,Debit Card Number,Debit Amount,Credit Amount\n2026-04-02,Demo,1234,25,";
  assert.equal(importCsv(csv).parsed[0].signedAmountMinor, -2500n);
});

test("derived amounts distinguish malformed balances from unchanged balances", () => {
  const csv = [
    "Date,Description,Amount,Balance Before,Balance After",
    "2026-04-02,Demo,50,broken,75",
    "2026-04-03,Demo,25,75,invalid",
    "2026-04-04,Demo,0,75,75",
    "2026-04-05,Demo,25,75,50",
  ].join("\n");
  const { parsed, errors } = importCsv(csv);
  assert.deepEqual(errors.map((e) => e.rowNumber), [1, 2, 3]);
  assert.equal(errors[0].message, "Invalid balance before transaction");
  assert.equal(errors[1].message, "Invalid balance after transaction");
  assert.match(errors[2].message, /nothing changed hands/);
  assert.deepEqual(parsed.map((r) => r.signedAmountMinor), [-2500n]);

  const mapping = { date: 0, description: 1, amount: 2, dateFormat: "YYYY-MM-DD" };
  const explicit = importCsv(csv.split("\n").slice(0, 3).join("\n"), { mapping });
  assert.deepEqual(explicit.errors, []);
  assert.deepEqual(explicit.parsed.map((r) => r.signedAmountMinor), [5000n, 2500n]);
});

test("signed amounts reject conflicting credit and debit markers", () => {
  const amounts = ["-12 CR", "-12", "(12) CR", "12 DR", "+12 DR", "12 cR.", "(12) DR", "+12 CR"];
  const rows = amounts.map(amount => `2026-04-02,Demo,${amount}`);
  const result = importCsv(["Date,Description,Amount", ...rows].join("\n"));
  assert.deepEqual(result.parsed.map(row => [row.rowNumber, row.signedAmountMinor]), [
    [2, -1200n], [4, -1200n], [6, 1200n], [7, -1200n], [8, 1200n],
  ]);
  assert.deepEqual(result.errors.map(row => row.rowNumber), [1, 3, 5]);
  for (const error of result.errors) {
    assert.match(error.message, /sign conflicts.*marker/i);
    assert.ok(!error.message.includes(amounts[error.rowNumber - 1]));
  }
  assert.throws(() => toActualCsv(result), /requires every source row/);
});

test("split amounts reject markers for the opposite column", () => {
  const result = importCsv([
    "Date,Description,Debit,Credit",
    "2026-04-02,Demo,9,",
    "2026-04-02,Demo,9 CR,",
    "2026-04-02,Demo,GHS 1 234.56 DR,",
    "2026-04-02,Demo,,9 DR",
    "2026-04-02,Demo,,9",
    "2026-04-02,Demo,,2 345.67 cR.",
  ].join("\n"));
  assert.deepEqual(result.parsed.map(row => [row.rowNumber, row.signedAmountMinor]), [
    [1, -900n], [3, -123456n], [5, 900n], [6, 234567n],
  ]);
  assert.deepEqual(result.errors.map(row => row.rowNumber), [2, 4]);
  assert.match(result.errors[0].message, /Debit column.*CR/);
  assert.match(result.errors[1].message, /Credit column.*DR/);
  assert.throws(() => toActualCsv(result), /requires every source row/);
});

test("transaction direction checks leave balance columns alone", () => {
  const stated = importCsv("Date,Description,Amount,Balance\n2026-04-02,Demo,-50,-100.00 CR");
  assert.deepEqual(stated.errors, []);
  assert.equal(stated.parsed[0].balanceMinor, -10000n);

  const derived = importCsv("Date,Description,Balance Before,Balance After\n2026-04-02,Demo,-100.00 CR,-150.00");
  assert.deepEqual(derived.errors, []);
  assert.equal(derived.parsed[0].signedAmountMinor, -5000n);
});

test("duplicate split headings require an explicit choice without exposing row data", () => {
  for (const [columns, direction, expected] of [
    ["Debit,Credit, cReDiT ", "credit", 9000n],
    ["Credit,Debit, dEbIt ", "debit", -9000n],
  ]) {
    const header = "Date,Description," + columns;
    const row = "2026-04-02,Demo,0,20,90";
    const csv = header + "\n" + row;
    const guess = guessMapping(header.split(","), [row.split(",")]);
    assert.equal(guess.debit, undefined);
    assert.equal(guess.credit, undefined);
    assert.throws(() => importCsv(csv), (error) => {
      assert.match(error.message, new RegExp("multiple " + direction + " columns.*--mapping", "i"));
      assert.doesNotMatch(error.message, /Demo|20|90/);
      return true;
    });
    const mapping = { date: 0, description: 1, dateFormat: "YYYY-MM-DD", [direction]: 4 };
    assert.equal(importCsv(csv, { mapping }).parsed[0].signedAmountMinor, expected);

    const balances = header + ",Balance Before,Balance After\n" + row + ",100,75";
    assert.equal(importCsv(balances).parsed[0].signedAmountMinor, -2500n);
  }
  const split = "Date,Description,Debit,Credit\n2026-04-02,Demo,0,20";
  assert.equal(importCsv(split).parsed[0].signedAmountMinor, 2000n);
});

test("rejects NUL-only descriptions while preserving Unicode and multiline text", () => {
  for (const desc of [String.fromCharCode(0), "\0\0", " \0 "]) {
    for (const csv of [
      `Date,Description,Amount\n2026-04-02,${desc},12`,
      `Date,Description,Amount\n2026-04-02,"${desc}",12`,
    ]) {
      const res = importCsv(csv);
      assert.equal(res.parsed.length, 0);
      assert.equal(res.errors.length, 1);
      assert.equal(res.errors[0].rowNumber, 1);
      assert.equal(res.errors[0].message, "Missing description");
      assert.ok(!res.errors[0].message.includes("\0"));
      assert.throws(() => toActualCsv(res), /every source row to pass/);
    }
  }
  const ok = importCsv('Date,Description,Amount\n2026-04-02,"Café 東京",12\n2026-04-03,"Line 1\nLine 2",15');
  assert.equal(ok.errors.length, 0);
  assert.deepEqual(ok.parsed.map((r) => r.description), ["Café 東京", "Line 1\nLine 2"]);
  const exported = toActualCsv(ok);
  assert.ok(exported.includes("Café 東京"));
  assert.ok(exported.includes('"Line 1\nLine 2"'));
});

test("parseStatementDate rejects repeated punctuation in named dates", () => {
  for (const raw of ["01-Jan,,,2026", "01-Jan--2026", "01 Jan,, 2026", "01-Jan2026"]) {
    assert.equal(parseStatementDate(raw, "DD-MMM-YYYY"), null, raw);
  }
  for (const raw of ["01-Jan-2026", "01 Jan 2026", "1 Sept, 2026", "01-Jan.-26", "01 Jan , 2026"]) {
    assert.ok(parseStatementDate(raw, "DD-MMM-YYYY"), raw);
  }
  const result = importCsv('Date,Description,Amount\n"01-Jan,,,2026",Demo,5', { dateFormat: "DD-MMM-YYYY" });
  assert.equal(result.parsed.length, 0);
});
test("an exact Description wins over Payment Details in either order", () => {
  for (const [columns, values, index] of [
    ["Payment Details,Description", "META,Actual", 2],
    ["Description,Payment Details", "Actual,META", 1],
    ["Payment Details, DESCRIPTION ", "META,Actual", 2],
    ["Payment Details", "Actual", 1],
  ]) {
    const result = importCsv(`Date,${columns},Amount\n2026-04-02,${values},12`);
    assert.equal(result.mapping.description, index);
    assert.equal(result.parsed[0].description, "Actual");
  }
});

test("rejects zero-width-space-only descriptions while preserving emoji joiners and Unicode", () => {
  const cases = [
    "Date,Description,Amount\n2026-04-01,\u200b,10",
    'Date,Description,Amount\n2026-04-01,"\u200b",10',
    "Date,Description,Amount\n2026-04-01,\u200b\u200b,10",
    'Date,Description,Amount\n2026-04-01,"\u200b\u200b",10',
    "Date,Description,Amount\n2026-04-01, \u200b\t ,10",
    'Date,Description,Amount\n2026-04-01," \u200b\t\n ",10',
    "Date,Description,Amount\n2026-04-01,\0\u200b ,10",
    'Date,Description,Amount\n2026-04-01,"\0\u200b ",10',
  ];
  for (const csv of cases) {
    const res = importCsv(csv);
    assert.equal(res.parsed.length, 0);
    assert.equal(res.errors.length, 1);
    assert.equal(res.errors[0].rowNumber, 1);
    assert.equal(res.errors[0].message, "Missing description");
    assert.ok(!res.errors[0].message.includes("\u200b"));
    assert.ok(!res.errors[0].message.includes("\0"));
    assert.throws(() => toActualCsv(res), /every source row to pass/);
  }
  const family = "👩\u200d👩\u200d👧";
  const ok = importCsv(`Date,Description,Amount\n2026-04-01,"${family} Gift",10\n2026-04-02,"Café\u200bNotes",15`);
  assert.equal(ok.errors.length, 0);
  assert.deepEqual(ok.parsed.map((r) => r.description), [`${family} Gift`, "Café\u200bNotes"]);
  const exported = toActualCsv(ok);
  assert.ok(exported.includes(`${family} Gift`));
  assert.ok(exported.includes("Café\u200bNotes"));
});
