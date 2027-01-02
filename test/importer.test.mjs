import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { guessMapping, importCsv, importPdf, mapRows, normalize, parseCsv, parseStatementDate, toActualCsv, toCsv, withSignedAmount } from "../dist/index.js";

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

test("semicolon imports keep quoted delimiters, commas and multiline descriptions", () => {
  const text = '\uFEFFDate;Description;Amount\r\n2026-01-01;"Demo; ""A"",\r\nline two";-12.50\r\n2026-01-02;Demo, B;1,250.00';
  const result = importCsv(text, { delimiter: ";" });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.parsed.map(row => [row.localDate, row.description, row.signedAmountMinor]), [
    ["2026-01-01", 'Demo; "A",\r\nline two', -1250n],
    ["2026-01-02", "Demo, B", 125000n],
  ]);
});

test("semicolon imports work with headerless mappings and preserve rejected row numbers", () => {
  const result = importCsv("Demo;2026-01-01;25\nOther;2026-01-02;bad", {
    delimiter: ";", hasHeader: false, mapping: { description: 0, date: 1, amount: 2, dateFormat: "YYYY-MM-DD" },
  });
  assert.deepEqual(result.parsed.map(row => [row.rowNumber, row.signedAmountMinor]), [[1, 2500n]]);
  assert.deepEqual(result.errors.map(row => row.rowNumber), [2]);
});

test("CSV defaults to comma and only the selected delimiter can follow a closing quote", () => {
  assert.deepEqual(parseCsv("a;b,c"), [["a;b", "c"]]);
  assert.deepEqual(parseCsv("a;b,c", { delimiter: "," }), [["a;b", "c"]]);
  assert.deepEqual(parseCsv('"a;b";c,', { delimiter: ";" }), [["a;b", "c,"]]);
  assert.throws(() => parseCsv('"a",b', { delimiter: ";" }), /Unexpected character after a quoted CSV field/);
});

test("CSV rejects unsupported delimiters before parsing", () => {
  for (const delimiter of ["", ";;", "\t", "|", null, 1]) {
    for (const read of [parseCsv, importCsv]) {
      assert.throws(() => read('"unfinished', { delimiter }), /CSV delimiter/);
    }
  }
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

test("data row numbers skip blank records and count multiline fields once", async () => {
  const raw = await readFile(fixture("record-numbering.csv"), "utf8");
  const result = importCsv(raw);
  assert.deepEqual(result.parsed.map(row => [row.rowNumber, row.localDate, row.description, row.signedAmountMinor]), [
    [1, "2026-04-01", "Demo line one\nDemo line two", 1000n],
    [3, "2026-04-03", "Payment", -567n],
  ]);
  assert.deepEqual(result.errors.map(row => row.rowNumber), [2]);
  assert.throws(() => parseCsv(raw.replace("Demo,bad", 'Demo,"bad"x')),
    new SyntaxError("Unexpected character after a quoted CSV field (record 4)"));
  const json = cli(fixture("record-numbering.csv"));
  assert.equal(json.status, 2, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout).errors.map(row => row.rowNumber), [2]);
  const strict = cli(fixture("record-numbering.csv"), "--format", "actual-csv");
  assert.equal(strict.status, 2, strict.stderr);
  assert.equal(strict.stdout, "");
});

test("unrelated balance substrings cannot become automatic balance columns", async () => {
  const text = await readFile(fixture("unbalanced-flag.csv"), "utf8");
  const result = importCsv(text);
  assert.equal(result.mapping.balance, undefined);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.parsed.map(row => [row.localDate, row.signedAmountMinor, row.balanceMinor]), [
    ["2026-04-02", 1000n, null], ["2026-04-03", -500n, null],
  ]);
  for (const heading of ["Unbalance After", "UnbalanceBefore", "Rebalanced", "Unbalanced"]) {
    assert.equal(importCsv(`Date,Description,Amount,${heading}\n2026-04-02,Demo,10,9`).mapping.balance, undefined);
  }
  const falsePair = importCsv("Date,Description,Amount,Unbalance Before,Unbalance After\n2026-04-02,Demo,10,100,20");
  assert.equal(falsePair.derivedAmounts, false);
  assert.equal(falsePair.mapping.balance, undefined);
  assert.equal(falsePair.parsed[0].signedAmountMinor, 1000n);
});

test("whole balance labels and explicit mappings still work", async () => {
  for (const heading of ["Balance", "Running Balance", "RunningBalance", "Book_Balance", "Balance After", "Bal. After"]) {
    const result = importCsv(`Date,Description,Amount,Unbalanced,${heading}\n2026-04-02,Demo,10,9,42`);
    assert.equal(result.mapping.balance, 4);
    assert.equal(result.parsed[0].balanceMinor, 4200n);
    assert.deepEqual(result.errors, []);
  }
  const derived = importCsv("Date,Description,Amount,Balance Before,Balance After\n2026-04-02,Demo,10,100,75");
  assert.equal(derived.derivedAmounts, true);
  assert.equal(derived.parsed[0].signedAmountMinor, -2500n);
  assert.equal(derived.parsed[0].balanceMinor, 7500n);
  const explicit = importCsv(await readFile(fixture("unbalanced-flag.csv"), "utf8"), {
    mapping: { date: 0, description: 1, amount: 2, balance: 3, dateFormat: "YYYY-MM-DD" },
  });
  assert.deepEqual(explicit.parsed.map(row => row.balanceMinor), [900n, 400n]);
});

test("CLI cannot verify a numeric flag as a running balance", () => {
  const json = cli(fixture("unbalanced-flag.csv"));
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout).transactions.map(row => row.balanceMinor), [null, null]);
  const strict = cli(fixture("unbalanced-flag.csv"), "--format", "actual-csv", "--verify-balances");
  assert.equal(strict.status, 3, strict.stderr);
  assert.equal(strict.stdout, "");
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

test("split amount cells reject raw CR and LF before trimming", () => {
  for (const invalid of ["10\n", "10\r", "\n10", "\r10", "10\r\n", "\n", " \r\n "]) {
    for (const [debit, credit] of [[invalid, "10"], ["10", invalid], [invalid, "0"], ["0", invalid]]) {
      const csv = `Date,Description,Debit,Credit\n2027-01-01,Demo,"${debit}","${credit}"`;
      const result = importCsv(csv);
      assert.deepEqual(result.parsed, []);
      assert.deepEqual(result.errors.map(row => row.message), ["Amount must be on one line"]);
      assert.deepEqual(result.errors[0].raw, ["2027-01-01", "Demo", debit, credit]);
    }
  }
  const signed = importCsv('Date,Description,Amount\n2027-01-01,Demo,"10\n"');
  assert.deepEqual(signed.errors.map(row => row.message), ["Amount must be on one line"]);
});

test("split amounts retain ordinary spaces, empty opposite fields and multiline descriptions", () => {
  const csv = 'Date,Description,Debit,Credit\n2027-01-01,"Demo\nline"," 10 ",\n2027-01-02,Demo,"  "," 12 "';
  const result = importCsv(csv);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.parsed.map(row => [row.localDate, row.description, row.signedAmountMinor]), [
    ["2027-01-01", "Demo\nline", -1000n],
    ["2027-01-02", "Demo", 1200n],
  ]);
  assert.equal(importCsv("Date,Description,Debit,Credit\n2027-01-01,Demo, , ").errors[0].message, "Row has no amount");
});

for (const [first, second, firstMinor, secondMinor] of [
  ["Debit", "Credit", -1200n, 725n],
  ["Credit", "Debit", 1200n, -725n],
]) {
  test(`split amounts distinguish a missing ${second.toLowerCase()} field from an empty field`, () => {
    const result = importCsv([
      `Date,Description,${first} Amount,${second} Amount,Reference,Balance`,
      "2027-01-01,Demo truncated,12",
      "2027-01-02,Demo empty,12,",
      "2027-01-03,Demo opposite,,7.25",
      '2027-01-04,Demo quoted,12,""',
      "2027-01-05,Demo blank,,",
      "2027-01-06,Demo absent",
    ].join("\n"));
    assert.deepEqual(result.errors.map(({ rowNumber, message }) => [rowNumber, message]), [
      [1, `Missing mapped ${second.toLowerCase()} field`],
      [5, "Row has no amount"],
      [6, "Missing mapped debit field"],
    ]);
    assert.deepEqual(result.parsed.map(row => [row.rowNumber, row.localDate, row.signedAmountMinor, row.reference, row.balanceMinor]), [
      [2, "2027-01-02", firstMinor, null, null],
      [3, "2027-01-03", secondMinor, null, null],
      [4, "2027-01-04", firstMinor, null, null],
    ]);
    assert.throws(() => toActualCsv(result), /every source row/);
  });
}

test("explicit split mappings distinguish missing fields in headerless CSV", () => {
  const result = importCsv("2027-01-01;Demo truncated;12\n2027-01-02;Demo complete;12;", {
    delimiter: ";", hasHeader: false,
    mapping: { date: 0, description: 1, debit: 2, credit: 3, dateFormat: "YYYY-MM-DD" },
  });
  assert.deepEqual(result.errors.map(({ rowNumber, message }) => [rowNumber, message]), [[1, "Missing mapped credit field"]]);
  assert.deepEqual(result.parsed.map(row => [row.rowNumber, row.signedAmountMinor]), [[2, -1200n]]);
});

test("single-sided split mappings do not require an unmapped opposite field", () => {
  for (const [heading, expected] of [["Debit", -1200n], ["Credit", 1200n]]) {
    const result = importCsv(`Date,Description,${heading},Reference\n2027-01-01,Demo,12`);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.parsed.map(row => [row.localDate, row.signedAmountMinor, row.reference]), [["2027-01-01", expected, null]]);
  }
});

test("CLI rejects multiline split amount fields and refuses strict partial export", () => {
  const input = fixture("split-linebreak.csv");
  const result = cli(input);
  assert.equal(result.status, 2, result.stderr);
  const { transactions, errors } = JSON.parse(result.stdout);
  assert.deepEqual(transactions.map(row => [row.rowNumber, row.localDate, row.description, row.signedAmountMinor]), [
    [1, "2027-01-01", "Demo\nline", "-1200"],
  ]);
  assert.deepEqual(errors, [
    { rowNumber: 2, message: "Amount must be on one line" },
    { rowNumber: 3, message: "Amount must be on one line" },
  ]);
  const strict = cli(input, "--format", "actual-csv");
  assert.equal(strict.status, 2, strict.stderr);
  assert.equal(strict.stdout, "");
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

test("Amount Paid wins over tax and discount amounts in either column order", () => {
  for (const [heading, adjustment, paid] of [
    ["Tax Amount", 1, 35],
    ["Discount Amount", 4, 70],
    ["TaxAmount", 1, 35],
    ["DISCOUNT_AMOUNT", 4, 70],
    ["Tax-Amount", 1, 35],
    ["Tax Amount (GHS)", 1, 35],
    ["Discount (%)", 4, 70],
    ["Discount Amount (%)", 4, 70],
  ]) {
    for (const [columns, values, amount] of [
      [`${heading},Amount Paid`, `${adjustment},${paid}`, 3],
      [`Amount Paid,${heading}`, `${paid},${adjustment}`, 2],
    ]) {
      const csv = `Date,Description,${columns}\n2026-04-02,Demo,${values}`;
      const result = importCsv(csv);
      assert.deepEqual(result.errors, []);
      assert.equal(result.mapping.amount, amount);
      assert.equal(result.parsed[0].localDate, "2026-04-02");
      assert.equal(result.parsed[0].signedAmountMinor, BigInt(paid) * 100n);
      const mapping = { date: 0, description: 1, amount: amount === 3 ? 2 : 3, dateFormat: "YYYY-MM-DD" };
      assert.equal(importCsv(csv, { mapping }).parsed[0].signedAmountMinor, BigInt(adjustment) * 100n);
    }
  }
});

test("tax and discount columns alone require an explicit mapping", () => {
  for (const header of ["Tax Amount", "Discount Amount", "Tax", "Discount", "Tax Value", "Discount Value",
      "Tax Amount (GHS)", "Discount (%)", "Discount Amount (%)"]) {
    const csv = `Date,Description,${header}\n2026-04-02,Demo,4`;
    assert.throws(() => importCsv(csv), /Provide a mapping/);
    const mapping = { date: 0, description: 1, amount: 2, dateFormat: "YYYY-MM-DD" };
    assert.equal(importCsv(csv, { mapping }).parsed[0].signedAmountMinor, 400n);
  }
  assert.throws(() => importCsv("Date,Description,Tax Amount,Discount Amount\n2026-04-02,Demo,1,4"), /Provide a mapping/);
});

test("transaction amount labels mentioning tax refunds or discounts are not excluded", () => {
  for (const header of ["Tax Refund Amount", "Tax Refund Amount (GHS)", "Discounted Amount", "Amount Paid After Discount",
      "Amount Paid Including Tax", "Taxonomy Amount"]) {
    const result = importCsv(`Date,Description,${header}\n2026-04-02,Demo,35`);
    assert.equal(result.parsed[0].signedAmountMinor, 3500n);
    assert.deepEqual(result.errors, []);
  }
});

test("Amount Paid wins over charge, commission, withholding tax and amount-code headings", () => {
  for (const [heading, other, paid] of [
    ["Service Charge Amount", 2, 70],
    ["Transaction Amount Code", 123, 70],
    ["Commission Amount", 1, 35],
    ["Withholding Tax Amount", 1, 35],
    ["ServiceChargeAmount", 2, 70],
    ["TRANSACTION_AMOUNT_CODE", 123, 70],
    ["Commission-Amount", 1, 35],
    ["Withholding Tax Amount (GHS)", 1, 35],
  ]) {
    for (const [columns, values, amount] of [
      [`${heading},Amount Paid`, `${other},${paid}`, 3],
      [`Amount Paid,${heading}`, `${paid},${other}`, 2],
    ]) {
      const csv = `Date,Description,${columns}\n2026-01-01,Demo,${values}`;
      const result = importCsv(csv);
      assert.deepEqual(result.errors, [], columns);
      assert.equal(result.mapping.amount, amount, columns);
      assert.equal(result.parsed[0].localDate, "2026-01-01");
      assert.equal(result.parsed[0].signedAmountMinor, BigInt(paid) * 100n);
      const mapping = { date: 0, description: 1, amount: amount === 3 ? 2 : 3, dateFormat: "YYYY-MM-DD" };
      assert.equal(importCsv(csv, { mapping }).parsed[0].signedAmountMinor, BigInt(other) * 100n);
    }
  }
});

test("charge, commission, withholding tax and amount-code headings alone require a mapping", () => {
  for (const heading of ["Service Charge Amount", "Transaction Amount Code", "Commission Amount", "Withholding Tax Amount"]) {
    const csv = `Date,Description,${heading}\n2026-01-01,Demo,12`;
    const [header, ...rows] = parseCsv(csv);
    assert.equal(guessMapping(header, rows).amount, undefined, heading);
    assert.throws(() => importCsv(csv), /Provide a mapping/);
    const mapping = { date: 0, description: 1, amount: 2, dateFormat: "YYYY-MM-DD" };
    const explicit = importCsv(csv, { mapping });
    assert.deepEqual(explicit.errors, []);
    assert.equal(explicit.parsed[0].signedAmountMinor, 1200n);
  }
});

test("charge and commission exclusions do not hide distinct transaction amount labels", () => {
  for (const heading of ["Service Charge Refund Amount", "Commission Paid Amount", "Withholding Tax Refund Amount", "Transaction Amount"]) {
    const result = importCsv(`Date,Description,${heading}\n2026-01-01,Demo,35`);
    assert.deepEqual(result.errors, []);
    assert.equal(result.parsed[0].signedAmountMinor, 3500n);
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
  for (const columns of ["Date,Value Date", "Value Date,Date"]) {
    const csv = `${columns},Description,Amount\n2026-04-01,2026-04-02,Demo,12`;
    const result = importCsv(csv);
    assert.equal(result.mapping.date, 0);
    assert.deepEqual(result.errors, []);
    assert.equal(result.parsed[0].localDate, "2026-04-01");
    assert.equal(result.parsed[0].signedAmountMinor, 1200n);
  }
});

test("Transaction Date takes priority over Value Date in either column order", () => {
  for (const [columns, values, transactionIndex, valueIndex] of [
    ["Value Date,Transaction Date", "2027-01-02,2027-01-01", 1, 0],
    ["Transaction Date,Value Date", "2027-01-01,2027-01-02", 0, 1],
    [" value DATE ,TRANSACTION DATE", "2027-01-02,2027-01-01", 1, 0],
  ]) {
    const csv = `${columns},Description,Amount\n${values},Demo,10`;
    const result = importCsv(csv);
    assert.equal(result.mapping.date, transactionIndex, columns);
    assert.deepEqual(result.errors, []);
    assert.equal(result.parsed[0].localDate, "2027-01-01");
    assert.equal(result.parsed[0].signedAmountMinor, 1000n);
    const explicit = importCsv(csv, {
      mapping: { date: valueIndex, description: 2, amount: 3, dateFormat: "YYYY-MM-DD" },
    });
    assert.deepEqual(explicit.errors, []);
    assert.equal(explicit.mapping.date, valueIndex);
    assert.equal(explicit.parsed[0].localDate, "2027-01-02");
    assert.equal(explicit.parsed[0].signedAmountMinor, 1000n);
  }
});

test("Date & Time takes priority over Due Date in either column order", () => {
  for (const [columns, values, timestampIndex, dueIndex] of [
    ["Due Date,Date & Time", "2026-01-01,2026-02-02", 1, 0],
    ["Date & Time,Due Date", "2026-02-02,2026-01-01", 0, 1],
    [" due DATE ,DATE & TIME", "2026-01-01,2026-02-02", 1, 0],
  ]) {
    const csv = `${columns},Description,Amount\n${values},Shop,-10`;
    const result = importCsv(csv);
    assert.equal(result.mapping.date, timestampIndex, columns);
    assert.deepEqual(result.errors, []);
    assert.equal(result.parsed[0].localDate, "2026-02-02");
    assert.equal(result.parsed[0].signedAmountMinor, -1000n);
    const explicit = importCsv(csv, {
      mapping: { date: dueIndex, description: 2, amount: 3, dateFormat: "YYYY-MM-DD" },
    });
    assert.deepEqual(explicit.errors, []);
    assert.equal(explicit.mapping.date, dueIndex);
    assert.equal(explicit.parsed[0].localDate, "2026-01-01");
    assert.equal(explicit.parsed[0].signedAmountMinor, -1000n);
  }
});

test("Due Date preference keeps unrelated date choices and rejects invalid timestamps", () => {
  for (const [columns, values, date, localDate] of [
    ["Due Date", "2026-01-01", 0, "2026-01-01"],
    ["Settlement Date,Due Date,Date & Time", "2026-03-03,2026-01-01,2026-02-02", 0, "2026-03-03"],
    ["Due Date,Date & Time,Value Date,Transaction Date", "2026-01-01,2026-02-02,2026-04-04,2026-03-03", 3, "2026-03-03"],
  ]) {
    const result = importCsv(`${columns},Description,Amount\n${values},Shop,-10`);
    assert.deepEqual(result.errors, []);
    assert.equal(result.mapping.date, date);
    assert.equal(result.parsed[0].localDate, localDate);
    assert.equal(result.parsed[0].signedAmountMinor, -1000n);
  }
  const invalid = importCsv("Due Date,Date & Time,Description,Amount\n2026-01-01,not a date,Shop,-10", {
    dateFormat: "YYYY-MM-DD",
  });
  assert.equal(invalid.mapping.date, 1);
  assert.equal(invalid.parsed.length, 0);
  assert.deepEqual(invalid.errors.map(({ rowNumber, message }) => ({ rowNumber, message })), [
    { rowNumber: 1, message: "Unrecognised date (expected YYYY-MM-DD)" },
  ]);
});

test("Value Date alone and other previously preferred date headings remain valid", () => {
  const valueOnly = importCsv("Value Date,Description,Amount\n2027-01-02,Demo,10");
  assert.deepEqual(valueOnly.errors, []);
  assert.equal(valueOnly.mapping.date, 0);
  assert.equal(valueOnly.parsed[0].localDate, "2027-01-02");
  for (const heading of ["Date", "Posting Date", "Txn Date"]) {
    const result = importCsv(`${heading},Value Date,Transaction Date,Description,Amount\n2027-01-03,2027-01-02,2027-01-01,Demo,10`);
    assert.deepEqual(result.errors, []);
    assert.equal(result.mapping.date, 0);
    assert.equal(result.parsed[0].localDate, "2027-01-03");
  }
});

test("automatic mapping skips a birth date before the settlement date", () => {
  for (const birth of ["Date of Birth", " date OF birth ", "DateOfBirth", "date_of_birth"]) {
    const csv = `${birth},Description,Settlement Date,Amount\n2000-01-01,Demo,2026-01-01,5`;
    const [header, ...rows] = parseCsv(csv);
    assert.equal(guessMapping(header, rows).date, 2);
    const result = importCsv(csv);
    assert.equal(result.mapping.date, 2);
    assert.deepEqual(result.errors, []);
    assert.equal(result.parsed[0].localDate, "2026-01-01");
    assert.equal(result.parsed[0].signedAmountMinor, 500n);
  }
});

test("real transaction dates remain usable before or alongside a birth date", () => {
  for (const heading of ["Settlement Date", "Posting Date", "Transaction Date", "Date"]) {
    const csv = `${heading},Description,Date of Birth,Amount\n2026-01-01,Demo,2000-01-01,5`;
    const result = importCsv(csv);
    assert.equal(result.mapping.date, 0);
    assert.deepEqual(result.errors, []);
    assert.equal(result.parsed[0].localDate, "2026-01-01");
    assert.equal(result.parsed[0].signedAmountMinor, 500n);
  }
});

test("a birth date alone requires an explicit mapping", () => {
  const csv = "Date of Birth,Description,Amount\n2000-01-01,Demo,5";
  const [header, ...rows] = parseCsv(csv);
  assert.equal(guessMapping(header, rows).date, undefined);
  assert.throws(() => importCsv(csv), /Provide a mapping/);
  assert.throws(() => importCsv(csv, { dateFormat: "YYYY-MM-DD" }), /Provide a mapping/);
  const mapping = { date: 0, description: 1, amount: 2, dateFormat: "YYYY-MM-DD" };
  const result = importCsv(csv, { mapping });
  assert.deepEqual(result.errors, []);
  assert.equal(result.parsed[0].localDate, "2000-01-01");
  assert.equal(result.parsed[0].signedAmountMinor, 500n);
});

test("automatic mapping skips Expiry Date in either column order", () => {
  for (const expiry of ["Expiry Date", " expiry DATE ", "ExpiryDate", "expiry_date", "expiry-date"]) {
    const expiryFirst = `Description,${expiry},Payment Date,Amount\nShop,2028-03-05,2027-01-02,-10`;
    const paymentFirst = `Description,Payment Date,${expiry},Amount\nShop,2027-01-02,2028-03-05,-10`;
    for (const [csv, paymentIndex, expiryIndex] of [
      [expiryFirst, 2, 1],
      [paymentFirst, 1, 2],
    ]) {
      const [header, ...rows] = parseCsv(csv);
      assert.equal(guessMapping(header, rows).date, paymentIndex, header.join(","));
      const result = importCsv(csv);
      assert.equal(result.mapping.date, paymentIndex, header.join(","));
      assert.deepEqual(result.errors, []);
      assert.equal(result.parsed[0].localDate, "2027-01-02");
      assert.equal(result.parsed[0].signedAmountMinor, -1000n);
      assert.equal(toActualCsv(result), "Date,Description,Amount,Reference\r\n2027-01-02,Shop,-10.00,\r\n");

      const explicit = importCsv(csv, {
        mapping: { date: expiryIndex, description: 0, amount: 3, dateFormat: "YYYY-MM-DD" },
      });
      assert.equal(explicit.mapping.date, expiryIndex);
      assert.deepEqual(explicit.errors, []);
      assert.equal(explicit.parsed[0].localDate, "2028-03-05");
      assert.equal(explicit.parsed[0].signedAmountMinor, -1000n);
      assert.equal(toActualCsv(explicit), "Date,Description,Amount,Reference\r\n2028-03-05,Shop,-10.00,\r\n");
    }
  }
});

test("an expiry date alone requires an explicit mapping and does not fall back when Payment Date is invalid", () => {
  const expiryOnly = "Description,Expiry Date,Amount\nShop,2028-03-05,-10";
  const [header, ...rows] = parseCsv(expiryOnly);
  assert.equal(guessMapping(header, rows).date, undefined);
  assert.equal(guessMapping(header, rows).dateFormat, undefined);
  assert.throws(() => importCsv(expiryOnly), /Provide a mapping/);
  assert.throws(() => importCsv(expiryOnly, { dateFormat: "YYYY-MM-DD" }), /Provide a mapping/);
  const mapping = { date: 1, description: 0, amount: 2, dateFormat: "YYYY-MM-DD" };
  const explicit = importCsv(expiryOnly, { mapping });
  assert.deepEqual(explicit.errors, []);
  assert.equal(explicit.mapping.date, 1);
  assert.equal(explicit.parsed[0].localDate, "2028-03-05");
  assert.equal(explicit.parsed[0].signedAmountMinor, -1000n);
  assert.equal(toActualCsv(explicit), "Date,Description,Amount,Reference\r\n2028-03-05,Shop,-10.00,\r\n");

  const invalidPayment = importCsv("Description,Expiry Date,Payment Date,Amount\nShop,2028-03-05,not a date,-10", {
    dateFormat: "YYYY-MM-DD",
  });
  assert.equal(invalidPayment.mapping.date, 2);
  assert.deepEqual(invalidPayment.parsed, []);
  assert.deepEqual(invalidPayment.errors.map(({ rowNumber, message }) => ({ rowNumber, message })), [
    { rowNumber: 1, message: "Unrecognised date (expected YYYY-MM-DD)" },
  ]);
  assert.throws(() => toActualCsv(invalidPayment), /every source row/);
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

test("duplicate Reference headers require an explicit column", () => {
  for (const columns of ["Reference,Reference", " reference ,REFERENCE"]) {
    const csv = `Date,Description,Amount,${columns}\n2026-04-02,Demo,20,00123,00456`;
    const [header, ...rows] = parseCsv(csv);
    assert.equal(guessMapping(header, rows).reference, undefined);
    assert.throws(() => importCsv(csv), (error) => {
      assert.match(error.message, /multiple Reference columns.*--mapping.*reference index/i);
      assert.doesNotMatch(error.message, /Demo|2026|00123|00456/);
      return true;
    });
    const mapping = { date: 0, description: 1, amount: 2, dateFormat: "YYYY-MM-DD" };
    const left = importCsv(csv, { mapping: { ...mapping, reference: 3 } });
    const right = importCsv(csv, { mapping: { ...mapping, reference: 4 } });
    assert.match(toActualCsv(left), /,00123\r\n$/);
    assert.match(toActualCsv(right), /,00456\r\n$/);
    const omitted = importCsv(csv, { mapping });
    assert.equal(omitted.parsed[0].reference, null);
    assert.match(toActualCsv(omitted), /Demo,20\.00,\r\n$/);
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

test("importCsv and normalize validate hasHeader before choosing which rows to import", async () => {
  const rows = "2027-01-01,First,10\n2027-01-02,Second,20";
  const mapping = { date: 0, description: 1, amount: 2, dateFormat: "YYYY-MM-DD" };
  const error = { name: "TypeError", message: "hasHeader must be a boolean." };
  for (const hasHeader of ["false", "private-value", 0, 1, null, {}, []]) {
    assert.throws(() => importCsv(rows, { mapping, hasHeader }), error);
    assert.throws(() => normalize(parseCsv(rows), { mapping, hasHeader }), error);
  }
  const wallet = await readFile(new URL("../examples/momo-lens/mtn-synthetic.csv", import.meta.url), "utf8");
  assert.throws(() => importCsv(wallet, { hasHeader: "false" }), error);

  const headerless = importCsv(rows, { mapping, hasHeader: false });
  assert.deepEqual(normalize(parseCsv(rows), { mapping, hasHeader: false }), headerless);
  assert.deepEqual(headerless.parsed.map(row => [row.description, row.signedAmountMinor]), [
    ["First", 1000n], ["Second", 2000n],
  ]);
  for (const options of [{ hasHeader: true }, {}]) {
    const csv = "Date,Description,Amount\n" + rows;
    const result = importCsv(csv, options);
    assert.deepEqual(normalize(parseCsv(csv), options), result);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.parsed, headerless.parsed);
  }
});

test("mapRows rejects non-boolean hasHeader before selecting rows", () => {
  const rows = parseCsv("2027-01-01,First,10\n2027-01-02,Second,20");
  const mapping = { date: 0, description: 1, amount: 2, dateFormat: "YYYY-MM-DD" };
  const error = { name: "TypeError", message: "hasHeader must be a boolean." };
  for (const hasHeader of ["false", "true", "", 0, 1, null, {}, []]) {
    assert.throws(() => mapRows(rows, mapping, { hasHeader }), error);
    assert.throws(() => mapRows([], mapping, { hasHeader }), error);
  }
});

test("mapRows retains both fictional payments with false, true or the default", () => {
  const rows = parseCsv("2027-01-01,First,10\n2027-01-02,Second,20");
  const mapping = { date: 0, description: 1, amount: 2, dateFormat: "YYYY-MM-DD" };
  const expected = [
    [1, "2027-01-01", "First", 1000n],
    [2, "2027-01-02", "Second", 2000n],
  ];
  const header = [["Date", "Description", "Amount"], ...rows];
  for (const result of [
    mapRows(rows, mapping, { hasHeader: false }),
    mapRows(header, mapping, { hasHeader: true }),
    mapRows(header, mapping),
    mapRows(header, mapping, { hasHeader: undefined }),
  ]) {
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.parsed.map(({ rowNumber, localDate, description, signedAmountMinor }) =>
      [rowNumber, localDate, description, signedAmountMinor]), expected);
  }
  assert.deepEqual(mapRows([], mapping, { hasHeader: false }), { parsed: [], errors: [] });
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

test("explicit amount mapping preserves the reported amount instead of deriving a balance movement", () => {
  const csv = "Date,Description,Amount,Balance Before,Balance After\n2026-04-01,Demo,35,20,21";
  const derived = importCsv(csv);
  const mapped = importCsv(csv, {
    mapping: { date: 0, description: 1, amount: 2, balance: 4, dateFormat: "YYYY-MM-DD" },
  });

  assert.equal(derived.derivedAmounts, true);
  assert.equal(mapped.derivedAmounts, false);
  assert.deepEqual(derived.errors, []);
  assert.deepEqual(mapped.errors, []);
  assert.deepEqual(derived.parsed.map(({ localDate, signedAmountMinor, balanceMinor }) =>
    [localDate, signedAmountMinor, balanceMinor]), [["2026-04-01", 100n, 2100n]]);
  assert.deepEqual(mapped.parsed.map(({ localDate, signedAmountMinor, balanceMinor }) =>
    [localDate, signedAmountMinor, balanceMinor]), [["2026-04-01", 3500n, 2100n]]);
});

test("case-insensitive signed amount headings do not trigger balance derivation", () => {
  for (const heading of ["signed amount", "SIGNED AMOUNT", "sIgNeD aMoUnT", " Signed amount ", "Signed amount"]) {
    const csv = `Date,Description,${heading},Balance Before,Balance After\n2026-01-01,Demo,30,40,20`;
    const rows = parseCsv(csv);
    assert.equal(withSignedAmount(rows), rows);
    assert.equal(withSignedAmount(rows, { inferBalanceGaps: true }), rows);
    const result = importCsv(csv);
    assert.equal(result.derivedAmounts, false);
    assert.equal(result.mapping.amount, 2);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.parsed.map(row => [row.localDate, row.signedAmountMinor, row.balanceMinor, row.raw]), [
      ["2026-01-01", 3000n, 2000n, rows[1]],
    ]);
  }
});

test("genuine balance derivation and explicit mappings retain their behavior", () => {
  const csv = "Date,Description,Amount,Balance Before,Balance After\n2026-01-01,Demo,30,40,20";
  const derived = importCsv(csv);
  assert.equal(derived.derivedAmounts, true);
  assert.equal(derived.mapping.amount, 5);
  assert.deepEqual(derived.errors, []);
  assert.equal(derived.parsed[0].signedAmountMinor, -2000n);
  const explicit = importCsv(csv.replace(",Amount,", ",signed amount,"), {
    mapping: { date: 0, description: 1, amount: 2, balance: 4, dateFormat: "YYYY-MM-DD" },
  });
  assert.equal(explicit.derivedAmounts, false);
  assert.deepEqual(explicit.errors, []);
  assert.equal(explicit.parsed[0].signedAmountMinor, 3000n);
  assert.equal(explicit.parsed[0].balanceMinor, 2000n);
});

test("invalid supplied signed amounts cannot fall back to a balance movement", () => {
  const csv = [
    "Date,Description,signed amount,Balance Before,Balance After",
    "2026-01-01,Demo,,40,20",
    "2026-01-02,Demo,not-money,20,10",
    "2026-01-03,Demo,0,10,5",
  ].join("\n");
  const result = importCsv(csv);
  assert.equal(result.derivedAmounts, false);
  assert.deepEqual(result.parsed, []);
  assert.deepEqual(result.errors.map(row => row.rowNumber), [1, 2, 3]);
  assert.equal(result.errors[0].message, "Missing signed amount");
  assert.match(result.errors[1].message, /Use digits/);
  assert.equal(result.errors[2].message, "Amount is zero");
});

test("CLI JSON does not label a supplied signed amount as derived", () => {
  const result = cli(fixture("signed-amount-heading.csv"));
  assert.equal(result.status, 0, result.stderr);
  const { derivedAmounts, transactions, errors } = JSON.parse(result.stdout);
  assert.equal(derivedAmounts, false);
  assert.deepEqual(errors, []);
  assert.deepEqual(transactions.map(row => [row.localDate, row.signedAmountMinor, row.balanceMinor]), [
    ["2026-01-01", "3000", "2000"],
  ]);
});

test("wallet gap inference is off unless requested, and derived cells preserve the header index", () => {
  const rows = [
    ["Date", "Description", "Amount", "Bal Before", "Bal After", "Reference"],
    ["2026-01-01", "Cash in", "10", "10", "20"],
    ["2026-01-02", "Cash out", "5", "20", "15"],
    ["2026-01-03", "Cash in", "1", "14", "15"],
  ];
  const error = { name: "TypeError", message: "inferBalanceGaps must be a boolean." };
  for (const inferBalanceGaps of ["false", "true", 0, 1, null, {}, []]) {
    assert.throws(() => withSignedAmount(rows, { inferBalanceGaps }), error);
    assert.throws(() => withSignedAmount([], { inferBalanceGaps }), error);
  }

  const derived = withSignedAmount(rows);
  assert.equal(derived.length, rows.length);
  assert.equal(derived[1][6], "10.00");
  assert.deepEqual(withSignedAmount(rows, { inferBalanceGaps: false }), derived);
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

test("CSV numeric cells reject array members instead of coercing them", () => {
  for (const value of [[23], ["-1.25"], [], ["23", "24"]]) {
    assert.throws(() => toCsv([[{ number: value }]]), { message: "Invalid numeric CSV cell" });
  }
});

test("CSV numeric cells reject non-string primitive members", () => {
  for (const value of [23, -1.25, 0, true, null, undefined]) {
    assert.throws(() => toCsv([[{ number: value }]]), { message: "Invalid numeric CSV cell" });
  }
});

test("CSV numeric strings preserve decimal notation and ordinary text quoting", () => {
  assert.equal(toCsv([
    [{ number: "23.00" }, { number: "-1.25" }, { number: "0" }, "23"],
    ['Fictional, "quoted"', "-1.25", "ordinary text"],
  ]), '23.00,-1.25,0,23\r\n"Fictional, ""quoted""",\'-1.25,ordinary text');
  for (const value of ["1e3", "", " 23", "23.", "+23", "23,00"]) {
    assert.throws(() => toCsv([[{ number: value }]]), { message: "Invalid numeric CSV cell" });
  }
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

test("parseStatementDate rejects line breaks before AM or PM", () => {
  for (const [date, format] of [
    ["2027-01-01", "YYYY-MM-DD"], ["02/03/2027", "DD/MM/YYYY"],
    ["02/03/2027", "MM/DD/YYYY"], ["01 Jan 2027", "DD-MMM-YYYY"],
  ]) {
    for (const separator of ["\n", "\r\n", "\r", "\v", "\f", "\u2028", "\u2029"]) {
      for (const time of ["10:20", "10:20:30"]) {
        for (const meridiem of ["AM", "pm"]) {
          assert.equal(parseStatementDate(`${date} ${time}${separator}${meridiem}`, format), null);
        }
      }
    }
  }
});

test("parseStatementDate preserves same-line whitespace before AM or PM", () => {
  for (const [date, format, localDate] of [
    ["2027-01-01", "YYYY-MM-DD", "2027-01-01"],
    ["02/03/2027", "DD/MM/YYYY", "2027-03-02"],
    ["02/03/2027", "MM/DD/YYYY", "2027-02-03"],
    ["01 Jan 2027", "DD-MMM-YYYY", "2027-01-01"],
  ]) {
    for (const separator of ["", " ", "  ", "\t", "\u00a0", "\u202f"]) {
      assert.deepEqual(parseStatementDate(`${date} 10:20${separator}PM`, format), {
        localDate, at: new Date(`${localDate}T12:00:00.000Z`),
      });
    }
  }
});

test("quoted date fields reject LF and CRLF before PM without losing multiline descriptions", () => {
  const result = importCsv([
    "Date,Description,Amount",
    '"01 Jan 2027 10:20\nPM",Demo invalid LF,20.00',
    '"01 Jan 2027 10:20\r\nPM",Demo invalid CRLF,-12.50',
    '"01 Jan 2027 10:20 PM","Demo line one\nDemo line two",12.34',
    '"02 Jan 2027 10:20 AM","Demo line three\r\nDemo line four",-5.67',
  ].join("\r\n"), { dateFormat: "DD-MMM-YYYY" });
  assert.deepEqual(result.errors.map(({ rowNumber, message }) => [rowNumber, message]), [
    [1, "Unrecognised date (expected DD-MMM-YYYY)"],
    [2, "Unrecognised date (expected DD-MMM-YYYY)"],
  ]);
  assert.deepEqual(result.parsed.map(row => [row.rowNumber, row.localDate, row.occurredAt.toISOString(), row.description, row.signedAmountMinor]), [
    [3, "2027-01-01", "2027-01-01T12:00:00.000Z", "Demo line one\nDemo line two", 1234n],
    [4, "2027-01-02", "2027-01-02T12:00:00.000Z", "Demo line three\r\nDemo line four", -567n],
  ]);
  assert.throws(() => toActualCsv(result), /every source row/);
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

test("a plus sign inside accounting parentheses is rejected", () => {
  const amounts = ["(+12)", "(+12) DR", "( + GHS 1,200.00 )", "+12", "(12)", "-12", "(-12)", "(12) DR", "+12 CR"];
  const rows = amounts.map(amount => `2026-04-02,Demo,"${amount}"`);
  const result = importCsv(["Date,Description,Amount", ...rows].join("\n"));
  assert.deepEqual(result.parsed.map(row => [row.rowNumber, row.signedAmountMinor]), [
    [4, 1200n], [5, -1200n], [6, -1200n], [7, -1200n], [8, -1200n], [9, 1200n],
  ]);
  assert.deepEqual(result.errors.map(row => row.rowNumber), [1, 2, 3]);
  for (const error of result.errors) {
    assert.match(error.message, /plus sign inside parentheses/i);
    assert.ok(!error.message.includes(amounts[error.rowNumber - 1]));
  }
  assert.throws(() => toActualCsv(result), /requires every source row/);
});

test("a single leading Unicode minus parses as negative without rewriting descriptions", () => {
  const amounts = ["−12", "-12", "−12 DR", "GHS −1 234.56 DR", " − 12 "];
  const csv = ["Date,Description,Amount", ...amounts.map(amount => `2026-01-01,Demo − label,${amount}`)].join("\n");
  const result = importCsv(csv);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.parsed.map(row => [row.localDate, row.signedAmountMinor, row.description]), [
    ["2026-01-01", -1200n, "Demo − label"],
    ["2026-01-01", -1200n, "Demo − label"],
    ["2026-01-01", -1200n, "Demo − label"],
    ["2026-01-01", -123456n, "Demo − label"],
    ["2026-01-01", -1200n, "Demo − label"],
  ]);
  assert.equal(result.parsed[0].raw[2], "−12");
});

test("Unicode minus keeps repeated and conflicting signs invalid", () => {
  const amounts = ["−−12", "−-12", "-−12", "−+12", "+−12", "12−", "−(12)", "(−12)", "−12 CR"];
  const result = importCsv(["Date,Description,Amount", ...amounts.map(amount => `2026-01-01,Demo,${amount}`)].join("\n"));
  assert.deepEqual(result.parsed, []);
  assert.deepEqual(result.errors.map(row => row.rowNumber), amounts.map((_, i) => i + 1));
  assert.match(result.errors.at(-1).message, /sign conflicts.*marker/i);
  assert.ok(result.errors.every(error => !error.message.includes(amounts[error.rowNumber - 1])));
});

test("Unicode minus uses the same signed parser for running balances and derived amounts", () => {
  const ordinary = importCsv("Date,Description,Amount,Balance\n2026-01-01,Demo,5,−12");
  assert.equal(ordinary.parsed[0].balanceMinor, -1200n);
  const derived = importCsv("Date,Description,Balance Before,Balance After\n2026-01-01,Demo,−12,−24");
  assert.deepEqual(derived.errors, []);
  assert.equal(derived.parsed[0].signedAmountMinor, -1200n);
  assert.equal(derived.parsed[0].balanceMinor, -2400n);
});

test("CLI preserves Unicode descriptions and rejects strict exports containing repeated signs", () => {
  const input = fixture("unicode-minus.csv");
  const result = cli(input);
  assert.equal(result.status, 2, result.stderr);
  const { transactions, errors } = JSON.parse(result.stdout);
  assert.deepEqual(transactions.map(row => [row.rowNumber, row.localDate, row.description, row.signedAmountMinor]), [
    [1, "2026-01-01", "Demo − label", "-1200"],
    [2, "2026-01-02", "ASCII", "-1200"],
  ]);
  assert.deepEqual(errors.map(row => row.rowNumber), [3, 4]);
  assert.match(errors[1].message, /sign conflicts.*marker/i);
  assert.equal(result.stdout.includes("−-12"), false);
  const strict = cli(input, "--format", "actual-csv");
  assert.equal(strict.status, 2, strict.stderr);
  assert.equal(strict.stdout, "");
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

test("conflicting balance markers leave the transaction available without a running balance", () => {
  const result = importCsv([
    "Date,Description,Amount,Balance",
    "2026-04-01,Demo,10,-90CR",
    "2026-04-02,Demo,-10,+90DR",
    "2026-04-03,Demo,10,-90DR",
    "2026-04-04,Demo,180,+90CR",
  ].join("\n"));
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.parsed.map(row => [row.signedAmountMinor, row.balanceMinor]), [
    [1000n, null], [-1000n, null], [1000n, -9000n], [18000n, 9000n],
  ]);
});

test("derived amounts require consistent signs on both balances", () => {
  const result = importCsv([
    "Date,Description,Balance Before,Balance After",
    "2026-04-01,Demo,-100.00 CR,-150.00",
    "2026-04-02,Demo,-150.00,+90DR",
    "2026-04-03,Demo,-90DR,-100.00 DR",
  ].join("\n"));
  assert.deepEqual(result.errors.map(row => row.message), [
    "Invalid balance before transaction", "Invalid balance after transaction",
  ]);
  assert.deepEqual(result.parsed.map(row => row.signedAmountMinor), [-1000n]);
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

test("duplicate Money Out headings require explicit mapping choices", () => {
  const row = "2027-01-01,Shop,5,90,0";
  for (const columns of ["Money Out,Money Out,Money In", "Money Out, money OUT ,Money In"]) {
    const header = `Date,Description,${columns}`;
    const csv = `${header}\n${row}`;
    const [headings, ...rows] = parseCsv(csv);
    const guess = guessMapping(headings, rows);
    assert.equal(guess.debit, undefined);
    assert.equal(guess.credit, undefined);
    assert.throws(() => importCsv(csv), /multiple Debit columns.*--mapping.*debit index/i);

    const mapping = { date: 0, description: 1, debit: 3, credit: 4, dateFormat: "YYYY-MM-DD" };
    const selected = importCsv(csv, { mapping });
    assert.equal(selected.parsed[0].localDate, "2027-01-01");
    assert.equal(selected.parsed[0].signedAmountMinor, -9000n);
    assert.match(toActualCsv(selected), /2027-01-01,Shop,-90\.00,/);

    const balanced = importCsv(`${header},Balance Before,Balance After\n${row},100,75`);
    assert.equal(balanced.parsed[0].signedAmountMinor, -2500n);
    const signed = importCsv(`${header},Signed Amount\n${row},-12`);
    assert.equal(signed.parsed[0].signedAmountMinor, -1200n);
  }
  const ordinary = importCsv("Date,Description,Money Out,Money In\n2027-01-01,Shop,5,0\n2027-01-02,Refund,0,20");
  assert.deepEqual(ordinary.parsed.map(row => row.signedAmountMinor), [-500n, 2000n]);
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

test("soft hyphens alone do not count as a description but remain in meaningful text", () => {
  const read = description => importCsv(`Date,Description,Amount\n2027-01-01,"${description}",10`);
  for (const description of ["\u00ad", " \u00ad \u00ad "]) {
    const result = read(description);
    assert.equal(result.parsed.length, 0);
    assert.equal(result.errors[0].message, "Missing description");
    assert.equal(result.errors[0].raw[1], description);
    assert.throws(() => toActualCsv(result), /every source row to pass/);
  }

  const word = "Book\u00adshop";
  const result = read(word);
  assert.equal(result.parsed[0].description, word);
  assert.equal(result.parsed[0].raw[1], word);
  assert.ok(toActualCsv(result).includes(word));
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
    "Date,Description,Amount\n2026-04-01,\u2060,10",
    'Date,Description,Amount\n2026-04-01,"\u2060\u2060",10',
    "Date,Description,Amount\n2026-04-01, \u2060\t ,10",
    'Date,Description,Amount\n2026-04-01," \u2060\u200b ",10',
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
  const ok = importCsv(`Date,Description,Amount\n2026-04-01,"${family} Gift",10\n2026-04-02,"Café\u200bNotes",15\n2026-04-03,"Café\u2060Notes",20`);
  assert.equal(ok.errors.length, 0);
  assert.deepEqual(ok.parsed.map((r) => r.description), [`${family} Gift`, "Café\u200bNotes", "Café\u2060Notes"]);
  const exported = toActualCsv(ok);
  assert.ok(exported.includes(`${family} Gift`));
  assert.ok(exported.includes("Café\u200bNotes"));
});

test("rejects standalone and mixed zero-width-joiner-only descriptions", () => {
  for (const description of ["\u200d", "\u200d\u200d", "\u200d\u200b\u2060\u00ad\0", " \u200d\t\u2060 "]) {
    for (const field of [description, `"${description}"`]) {
      const result = importCsv(`Date,Description,Amount\n2027-01-01,${field},10`);
      assert.deepEqual(result.parsed, []);
      assert.deepEqual(result.errors, [{
        rowNumber: 1, message: "Missing description", raw: ["2027-01-01", description, "10"],
      }]);
      assert.throws(() => toActualCsv(result), /every source row to pass/);
    }
  }
});

test("joiner-only rejected rows prevent strict exports even with valid transactions", () => {
  const result = importCsv([
    "Date,Description,Amount",
    '2027-01-01," \u200d\r\n\u2060 ",20.00',
    '2027-01-02,"👩\u200d🔬 Demo",12.34',
    '2027-01-03,"\u00ad\u200d\u200b",-10.00',
    '2027-01-04,"క్\u200dష Demo",-5.67',
  ].join("\r\n"));
  assert.deepEqual(result.errors.map(({ rowNumber, message }) => [rowNumber, message]), [
    [1, "Missing description"], [3, "Missing description"],
  ]);
  assert.deepEqual(result.parsed.map(row => [row.rowNumber, row.localDate, row.description, row.signedAmountMinor]), [
    [2, "2027-01-02", "👩\u200d🔬 Demo", 1234n],
    [4, "2027-01-04", "క్\u200dష Demo", -567n],
  ]);
  assert.throws(() => toActualCsv(result), /every source row to pass/);
});

test("zero-width joiners inside meaningful descriptions are preserved in Actual CSV", () => {
  const descriptions = ["👩\u200d🔬 Demo", "क्\u200dष Demo", "క్\u200dష Demo", "ع\u200dر Demo", "Café\u200dNotes"];
  const result = importCsv(["Date,Description,Amount", ...descriptions.map(
    (description, index) => `2027-01-0${index + 1},"${description}",${index % 2 ? "-5.67" : "12.34"}`,
  )].join("\n"));
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.parsed.map(row => row.description), descriptions);
  assert.deepEqual(result.parsed.map(row => row.raw[1]), descriptions);
  assert.deepEqual(parseCsv(toActualCsv(result)).slice(1).map(row => row.slice(0, 3)), descriptions.map(
    (description, index) => [`2027-01-0${index + 1}`, description, index % 2 ? "-5.67" : "12.34"],
  ));
});

test("reference aliases match complete words, even after a misleading heading", () => {
  for (const heading of ["Transaction ID", "transaction_id", "transactionId", "TxnID", "Txn ID", "Ref",
    "PaymentReference", "payment_ref", "Receipt Number", "F_ID", "FID"]) {
    const result = importCsv(`Date,Description,Amount,Preference,${heading}\n2026-04-02,Demo,10,Blue,TR01`);
    assert.equal(result.parsed[0].reference, "TR01", heading);
  }
});

test("unrelated headings do not supply references", () => {
  const result = importCsv("Date,Description,Amount,Preference,Refund,Transaction Identity,Receipted\n2026-04-02,Demo,10,Blue,No,Demo,Yes");
  assert.equal(result.parsed[0].reference, null);
});

test("DR Amount and CR Amount preserve direction in both orders", () => {
  for (const [heading, debit, credit] of [
    ["DR Amount,CR Amount", "10,0", "0,15"],
    ["cr amount,dr amount", "0,10", "15,0"],
    ["DR. Amount,CR. Amount", "10,", ",15"],
  ]) {
    const input = ["Date,Description," + heading, "2026-01-01,A," + debit,
      "2026-01-02,B," + credit, "2026-01-03,C,1,2"].join("\n");
    const result = importCsv(input);
    assert.deepEqual(result.parsed.map(row => row.signedAmountMinor), [-1000n, 1500n]);
    assert.deepEqual(result.errors.map(row => row.rowNumber), [3]);
    assert.match(result.errors[0].message, /both debit and credit/);
  }
});

test("DR and CR aliases respect explicit mappings and signed amounts", () => {
  const input = "Date,Description,DR Amount,CR Amount,Signed amount\n2026-01-01,A,12,0,7";
  assert.equal(importCsv(input).parsed[0].signedAmountMinor, 700n);
  const mapping = { date: 0, description: 1, debit: 2, credit: 3, dateFormat: "YYYY-MM-DD" };
  assert.equal(importCsv(input, { mapping }).parsed[0].signedAmountMinor, -1200n);
  assert.throws(() => importCsv("Date,Description,DR Amount,Debit,CR Amount\n2026-01-01,A,10,0,0"), /Multiple Debit/);
  assert.throws(() => importCsv("Date,Description,CR Amount,CR Amount\n2026-01-01,A,10,0"), /Multiple Credit/);
});

test("prefers ledger balance over blocked balance in both orders and ignores blocked funds alone", () => {
  const blockedFirst = "Date,Description,Amount,Blocked Balance,Ledger Balance\n2026-01-01,Demo,4,2,51";
  const ledgerFirst = "Date,Description,Amount,Ledger Balance,Blocked Balance\n2026-01-01,Demo,4,51,2";
  assert.equal(importCsv(blockedFirst).parsed[0].balanceMinor, 5100n);
  assert.equal(importCsv(ledgerFirst).parsed[0].balanceMinor, 5100n);
  for (const heading of ["Blocked Balance", "Blocked_Balance", "blockedBalance"]) {
    const alone = `Date,Description,Amount,${heading}\n2026-01-01,Demo,4,2`;
    const res = importCsv(alone);
    assert.equal(res.mapping.balance, undefined, heading);
    assert.equal(res.parsed[0].balanceMinor, null, heading);
  }
  const explicit = { date: 0, description: 1, amount: 2, balance: 3, dateFormat: "YYYY-MM-DD" };
  assert.equal(importCsv(blockedFirst, { mapping: explicit }).parsed[0].balanceMinor, 200n);
});

for (const csv of [
  "Date,Description,Amount,Undeposited Funds\n2027-01-01,Demo,-10,12",
  "Date,Description,Undeposited Funds,Amount\n2027-01-01,Demo,12,-10"
]) {
  test(`Undeposited Funds is not treated as a credit column: ${csv.split("\n")[0]}`, () => {
    const result = importCsv(csv);

    assert.deepEqual(result.errors, []);
    assert.equal(result.parsed.length, 1);
    assert.equal(result.parsed[0].signedAmountMinor, -1000n);
  });
}

test("genuine Deposit and Withdrawal columns preserve transaction direction", () => {
  const csv = "Date,Description,Deposit,Withdrawal\n2027-01-01,Salary,100,\n2027-01-02,Shopping,,25";

  const result = importCsv(csv);

  assert.deepEqual(result.errors, []);
  assert.equal(result.parsed.length, 2);
  assert.equal(result.parsed[0].signedAmountMinor, 10000n);
  assert.equal(result.parsed[1].signedAmountMinor, -2500n);
});

for (const csv of [
  "Date,Memory,Details,Amount\n2026-01-01,3,Shop,-10",
  "Date,Details,Memory,Amount\n2026-01-01,Shop,3,-10",
]) {
  test(`Memory is not treated as a Memo column: ${csv.split("\n")[0]}`, () => {
    const result = importCsv(csv);

    assert.deepEqual(result.errors, []);
    assert.equal(result.parsed.length, 1);
    assert.equal(result.parsed[0].description, "Shop");
    assert.equal(result.parsed[0].signedAmountMinor, -1000n);
  });
}

test("Memory alone is not selected as the description column", () => {
  assert.throws(
    () => importCsv("Date,Memory,Amount\n2026-01-01,3,-10"),
    /Provide a mapping with date, description/,
  );
});

for (const heading of ["Memo", "Payee Memo", "Transaction_Memo"]) {
  test(`genuine ${heading} heading is still detected as description`, () => {
    const result = importCsv(`Date,${heading},Amount\n2026-01-01,Shop,-10`);

    assert.deepEqual(result.errors, []);
    assert.equal(result.parsed.length, 1);
    assert.equal(result.parsed[0].description, "Shop");
    assert.equal(result.parsed[0].signedAmountMinor, -1000n);
  });
}