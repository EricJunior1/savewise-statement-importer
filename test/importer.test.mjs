import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { importCsv, importPdf, parseCsv, toCsv, withSignedAmount } from "../dist/index.js";

const fixture = (name) => new URL(`./fixtures/${name}`, import.meta.url);
const example = new URL("../examples/mobile-money.csv", import.meta.url);
const cli = (input, ...args) => spawnSync(process.execPath, [
  fileURLToPath(new URL("../dist/cli.js", import.meta.url)),
  fileURLToPath(input),
  ...args,
], { encoding: "utf8" });

test("CSV handles BOM, escaped quotes, CRLF and quoted newlines", () => {
  assert.deepEqual(parseCsv('\uFEFFA,B\r\n"a""b","c\nd"\r\n'), [["A", "B"], ['a"b', "c\nd"]]);
  assert.throws(() => parseCsv('A,B\n"Unterminated'), /quoted field/);
  assert.throws(() => parseCsv('A,B\n"x"stray,1'), /after a quoted CSV field/);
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
