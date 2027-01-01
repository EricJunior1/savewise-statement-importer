import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { auditRunningBalances, guessMapping, importCsv, parseCsv, tableFromPdfWords, toActualCsv } from "../dist/index.js";

const columns = "Date,Description,Amount,Balance";
const first = "2026-01-01,Deposit,10,110";
const second = "2026-01-02,Transfer,-7,103";
const third = "2026-01-03,Grocery,-8,95";
const fromRows = (...rows) => importCsv([columns, ...rows].join("\n"));
const cli = (fixture, ...args) => spawnSync(process.execPath, [
  fileURLToPath(new URL("../dist/cli.js", import.meta.url)),
  fileURLToPath(new URL(fixture, import.meta.url)),
  ...args,
], { encoding: "utf8" });

test("audit verifies exact balances in ascending and descending file order", () => {
  const forward = auditRunningBalances(fromRows(first, second, third).parsed);
  assert.deepEqual(forward, {
    status: "balanced", order: "oldest-first", checkedTransitions: 2,
    uncheckedTransitions: 0, mismatches: [],
  });
  const reverse = auditRunningBalances(fromRows(third, second, first).parsed);
  assert.equal(reverse.order, "newest-first");
  assert.equal(reverse.status, "balanced");
});

test("duplicate Balance headers require a choice before verifying transactions", () => {
  for (const headings of ["Balance,Balance", " balance ,BALANCE "]) {
    const csv = `Date,Description,Amount,${headings}\n2026-04-02,Demo,15,24,42\n2026-04-03,Transfer,-7,17,36`;
    const [header, ...rows] = parseCsv(csv);
    assert.equal(guessMapping(header, rows).balance, undefined);
    assert.throws(() => importCsv(csv), /multiple Balance columns.*--mapping.*balance index/i);

    const mapping = { date: 0, description: 1, amount: 2, dateFormat: "YYYY-MM-DD" };
    const left = importCsv(csv, { mapping: { ...mapping, balance: 3 } });
    const right = importCsv(csv, { mapping: { ...mapping, balance: 4 } });
    assert.deepEqual(left.parsed.map(row => row.balanceMinor), [2400n, 1700n]);
    assert.deepEqual(right.parsed.map(row => row.balanceMinor), [4200n, 3600n]);
    assert.equal(auditRunningBalances(left.parsed).status, "balanced");
    assert.equal(auditRunningBalances(right.parsed).status, "mismatch");
  }
});

test("Balance Before and Balance After still verify using the closing balance", () => {
  const result = importCsv("Date,Description,Balance Before,Balance After\n2026-04-02,Demo,9,24\n2026-04-03,Transfer,24,17");
  assert.equal(result.derivedAmounts, true);
  assert.equal(result.mapping.balance, 3);
  assert.equal(auditRunningBalances(result.parsed).status, "balanced");
});

test("audit reports the exact difference and row numbers", () => {
  const audit = auditRunningBalances(fromRows(first, second, third.replace(",95", ",94")).parsed);
  assert.equal(audit.status, "mismatch");
  assert.deepEqual(audit.mismatches, [{
    rowNumber: 3, precedingRowNumber: 2, expectedBalanceMinor: 9500n, actualBalanceMinor: 9400n,
  }]);
});

test("audit leaves rejected rows, missing balances, and mixed dates unverified", () => {
  const rejected = fromRows(first, second.replace("-7", "invalid"), third);
  assert.equal(rejected.errors.length, 1);
  const withSkippedRow = auditRunningBalances(rejected.parsed);
  assert.equal(withSkippedRow.status, "inconclusive");
  assert.equal(withSkippedRow.uncheckedTransitions, 1);
  assert.equal(auditRunningBalances(fromRows(first, second.replace("103", ""), third).parsed).status, "inconclusive");
  assert.equal(auditRunningBalances(fromRows(second, first, third).parsed).order, null);
  assert.equal(auditRunningBalances(fromRows(first).parsed).status, "inconclusive");
});

test("same-day order must be supported by balances or explicitly supplied", () => {
  const sameDay = fromRows(
    "2026-01-01,A,10,110",
    "2026-01-01,B,-7,103",
    "2026-01-01,C,-8,95",
  ).parsed;
  assert.equal(auditRunningBalances(sameDay).order, "oldest-first");
  assert.equal(auditRunningBalances([...sameDay].reverse().map((row, i) => ({ ...row, rowNumber: i + 1 }))).order, "newest-first");
  assert.equal(auditRunningBalances(fromRows("2026-01-01,A,10,110", "2026-01-01,B,10,194").parsed).order, null);
  assert.equal(auditRunningBalances(sameDay, { order: "newest-first" }).status, "mismatch");
});

test("rows with surplus CSV fields are rejected in both standard and wallet imports", () => {
  const standard = fromRows(first, "2026-01-02,Unquoted,comma,-7,103", third);
  assert.equal(standard.errors[0].rowNumber, 2);
  assert.match(standard.errors[0].message, /more fields/);
  assert.deepEqual(standard.parsed.map((row) => row.rowNumber), [1, 3]);
  const wallet = importCsv("Date,Description,Amount,Bal Before,Bal After\n2026-01-01,A,5,0,5\n2026-01-02,B,2,5,3,unexpected");
  assert.equal(wallet.parsed.length, 1);
  assert.match(wallet.errors[0].message, /more fields/);
});

test("PDFs fail safely if later pages change or reorder columns", () => {
  const page = (headers, cells) => [headers, cells].flatMap((row, y) =>
    row.map((str, x) => ({ str, x: x * 120, y: 100 - y * 20, width: 28, height: 9 })));
  const original = page(["Date", "Description", "Debit", "Credit"], ["2026-01-01", "First", "2", "0"]);
  const swapped = page(["Date", "Description", "Credit", "Debit"], ["2026-01-02", "Second", "5", "0"]);
  const added = page(["Date", "Description", "Amount"], ["2026-01-02", "Second", "5"]);
  const matching = page(["date", "description", "debit", "credit"], ["2026-01-02", "Second", "0", "5"]);
  assert.throws(() => tableFromPdfWords([original, swapped]), /columns change/);
  assert.throws(() => tableFromPdfWords([original, added]), /columns change/);
  assert.equal(tableFromPdfWords([original, matching]).rows.length, 2);
});

test("Actual CSV uses decimal units, escapes text, and rejects incomplete imports", () => {
  const result = fromRows(first, '2026-01-02," =1+1, Store",-5.87,104.13');
  assert.equal(toActualCsv(result), "Date,Description,Amount,Reference\r\n2026-01-01,Deposit,10.00,\r\n2026-01-02,\"'=1+1, Store\",-5.87,\r\n");
  assert.throws(() => toActualCsv(fromRows(first, second.replace("-7", "invalid"))), /requires every source row/);
});

test("strict CLI produces no stdout for rejected rows or unverifiable balances", () => {
  const partial = cli("./fixtures/partial.csv", "--format", "actual-csv");
  assert.equal(partial.status, 2);
  assert.equal(partial.stdout, "");
  const verifyPartial = cli("./fixtures/partial.csv", "--verify-balances");
  assert.equal(verifyPartial.status, 2);
  assert.equal(verifyPartial.stdout, "");
  const mismatch = cli("./fixtures/balance-mismatch.csv", "--format", "actual-csv", "--verify-balances");
  assert.equal(mismatch.status, 3);
  assert.equal(mismatch.stdout, "");
  assert.match(mismatch.stderr, /data row\(s\): 2/);
  const valid = cli("../examples/mobile-money.csv", "--format", "actual-csv", "--verify-balances");
  assert.equal(valid.status, 0, valid.stderr);
  assert.match(valid.stderr, /Verified 1 running balance/);
  assert.match(valid.stdout, /TRANSFER,-10.50,example-02/);
});

test("CLI accepts an explicit month-first date format", () => {
  const result = cli("./fixtures/slash-dates.csv", "--date-format", "MM/DD/YYYY");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).transactions[0].localDate, "2026-02-01");
});

test("CLI keeps both payments in the headerless quickstart", () => {
  const mapping = fileURLToPath(new URL("../examples/mapping.json", import.meta.url));
  const result = cli("../examples/headerless.csv", "--no-header", "--mapping", mapping);
  assert.equal(result.status, 0, result.stderr);
  const { transactions, errors } = JSON.parse(result.stdout);
  assert.deepEqual(errors, []);
  assert.deepEqual(transactions.map(row => [row.reference, row.localDate, row.signedAmountMinor]), [
    ["DEMO-001", "2026-04-03", "-1250"],
    ["DEMO-002", "2026-04-04", "200"],
  ]);
});

test("CLI rejects headerless CSV without a mapping before writing transactions", () => {
  const result = cli("../examples/headerless.csv", "--no-header");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Headerless CSV requires an explicit mapping/);
  assert.equal(result.stdout, "");
});

test("CLI --version prints the package version without a statement file", () => {
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const result = spawnSync(process.execPath, [
    fileURLToPath(new URL("../dist/cli.js", import.meta.url)),
    "--version",
  ], { encoding: "utf8", cwd: tmpdir() });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `${version}\n`);
  assert.equal(result.stderr, "");
});
