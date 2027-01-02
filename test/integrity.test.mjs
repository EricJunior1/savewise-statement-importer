import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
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

test("balance audits reject invalid orders and distinguish null from inference", () => {
  const { parsed } = fromRows(first, second, third);
  for (const order of ["", "oldest", "newest-first ", false, 0]) {
    assert.throws(() => auditRunningBalances(parsed, { order }), {
      name: "TypeError", message: /order.*oldest-first.*newest-first.*null/i,
    });
  }
  const forward = auditRunningBalances(parsed, { order: "oldest-first" });
  assert.equal(forward.status, "balanced");
  assert.deepEqual(auditRunningBalances(parsed), forward);
  assert.equal(auditRunningBalances(fromRows(third, second, first).parsed, { order: "newest-first" }).status, "balanced");
  const unknown = auditRunningBalances(parsed, { order: null });
  assert.equal(unknown.status, "inconclusive");
  assert.equal(unknown.checkedTransitions, 0);
});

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

test("malformed --mapping JSON does not leak file contents to stderr", () => {
  const dir = mkdtempSync(join(tmpdir(), "savewise-map-"));
  try {
    const mappingPath = join(dir, "broken.json");
    writeFileSync(mappingPath, '{"date":0,"description":1,"amount":DEMO_PRIVATE_482}', "utf8");
    const result = cli("./fixtures/partial.csv", "--mapping", mappingPath);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /--mapping file contains invalid JSON/i);
    assert.doesNotMatch(result.stderr, /DEMO_PRIVATE_482/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--mapping JSON may start with one UTF-8 BOM", () => {
  const dir = mkdtempSync(join(tmpdir(), "savewise-map-"));
  try {
    const mappingPath = join(dir, "map.json");
    const run = (contents) => {
      writeFileSync(mappingPath, contents, "utf8");
      return cli("./fixtures/partial.csv", "--mapping", mappingPath);
    };
    const json = '{"date":0,"description":1,"amount":2,"dateFormat":"YYYY-MM-DD"}';
    const plain = run(json);
    const withBom = run(`\uFEFF${json}`);
    assert.notEqual(plain.stdout, "");
    assert.deepEqual(
      [withBom.status, withBom.stdout, withBom.stderr],
      [plain.status, plain.stdout, plain.stderr],
    );
    for (const invalid of ["\uFEFF", "\uFEFF{", `\uFEFF\uFEFF${json}`]) {
      const result = run(invalid);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /--mapping file contains invalid JSON/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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

for (const [headings, balances, ledger] of [
  ["Pending Balance,Ledger Balance", ["900,90", "900,85"], 3],
  ["Ledger Balance,Pending Balance", ["90,900", "85,900"], 2],
  ["pendingBalance, Ledger_Balance ", ["900,90", "900,85"], 3],
  ["LEDGER BALANCE,pending_balance", ["90,900", "85,900"], 2],
]) {
  test(`Pending Balance is not audited as the ledger: ${headings}`, () => {
    const input = `Date,Description,${headings},Amount\n2027-01-01,Shop,${balances[0]},-10\n2027-01-02,Payment,${balances[1]},-5`;
    const result = importCsv(input);
    assert.deepEqual(result.errors, []);
    assert.equal(result.mapping.balance, ledger);
    assert.deepEqual(result.parsed.map(row => row.balanceMinor), [9000n, 8500n]);
    assert.deepEqual(result.parsed.map(row => row.signedAmountMinor), [-1000n, -500n]);
    assert.deepEqual(auditRunningBalances(result.parsed), {
      status: "balanced", order: "oldest-first", checkedTransitions: 1,
      uncheckedTransitions: 0, mismatches: [],
    });
    assert.equal(toActualCsv(result), "Date,Description,Amount,Reference\r\n2027-01-01,Shop,-10.00,\r\n2027-01-02,Payment,-5.00,\r\n");

    const explicit = importCsv(input, { mapping: {
      date: 0, description: 1, amount: 4, balance: ledger === 2 ? 3 : 2, dateFormat: "YYYY-MM-DD",
    } });
    assert.deepEqual(explicit.errors, []);
    assert.deepEqual(explicit.parsed.map(row => row.balanceMinor), [90000n, 90000n]);
    assert.equal(auditRunningBalances(explicit.parsed).status, "mismatch");
    assert.equal(toActualCsv(explicit), toActualCsv(result));
  });
}

test("Pending/Ledger balance does not fall back to pending funds when the ledger cell is invalid", () => {
  const result = importCsv("Date,Description,Pending Balance,Ledger Balance,Amount\n2027-01-01,Shop,900,90,-10\n2027-01-02,Payment,900,invalid,-5");
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.parsed.map(row => row.balanceMinor), [9000n, null]);
  assert.deepEqual(auditRunningBalances(result.parsed), {
    status: "inconclusive", order: "oldest-first", checkedTransitions: 0,
    uncheckedTransitions: 1, mismatches: [],
  });
});

test("Pending/Ledger balance preserves standalone and preferred balance headings and duplicate guards", () => {
  for (const heading of ["Pending Balance", "Ledger Balance", "Available Balance"]) {
    const result = importCsv(`Date,Description,Amount,${heading}\n2027-01-01,Shop,-10,90`);
    assert.equal(result.parsed[0].balanceMinor, 9000n);
  }
  for (const heading of ["Balance", "Running Balance", "Closing Balance", "Book Balance", "Balance After"]) {
    const result = importCsv(`Date,Description,Amount,Pending Balance,Ledger Balance,${heading}\n2027-01-01,Shop,-10,900,90,80`);
    assert.equal(result.mapping.balance, 5);
    assert.equal(result.parsed[0].balanceMinor, 8000n);
  }
  assert.throws(() => importCsv("Date,Description,Amount,Pending Balance,Ledger Balance,Balance,Balance\n2027-01-01,Shop,-10,900,90,80,70"), /multiple Balance columns.*--mapping.*balance index/i);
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

const line = (y, ...cells) => cells.map((str, i) => ({ str, x: i * 160, y, width: 60, height: 10 }));

test("dated Total Amount summaries do not duplicate PDF purchases", () => {
  for (const label of ["Total Amount", "Total Amount:"]) {
    const page = [
      ...line(100, "Date", "Description", "Amount"),
      ...line(80, "2027-01-01", "Total Fuel Station", "-10"),
      ...line(60, "2027-01-01", "Total Amount Books", "-3.50"),
      ...line(40, "2027-01-01", label, "-13.50"),
    ];
    assert.deepEqual(tableFromPdfWords([page]).rows, [
      ["2027-01-01", "Total Fuel Station", "-10"],
      ["2027-01-01", "Total Amount Books", "-3.50"],
    ]);
  }
});

test("PDF purchases starting with Total or Subtotal survive alongside summary rows", () => {
  const table = tableFromPdfWords([[
    ...line(120, "Date", "Description", "Amount"),
    ...line(100, "2027-01-01", "Total Fuel Station", "-10"),
    ...line(80, "2027-01-01", "Subtotal", "-10"),
    ...line(60, "2027-01-02", "Subtotal Café", "-4.25"),
    ...line(40, "2027-01-02", "Total", "-14.25"),
    ...line(20, "2027-01-02", "SUB-TOTALS:", "-14.25"),
    ...line(0, "2027-01-02", "Total Debits", "-14.25"),
  ]]);
  assert.deepEqual(table.rows, [
    ["2027-01-01", "Total Fuel Station", "-10"],
    ["2027-01-02", "Subtotal Café", "-4.25"],
  ]);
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

test("Actual CSV rejects embedded NULs without exposing the affected text", () => {
  const start = "Date,Description,Amount,Reference\n2026-04-01,Deposit,10,A\n";
  const description = importCsv(start + "2026-04-02,Fi\0le,5,B");
  const reference = importCsv(start + "2026-04-02,Transfer,5,De\0mo");
  assert.throws(() => toActualCsv(description), { message: "Actual CSV cannot contain NUL. Check Description in data row 2." });
  assert.throws(() => toActualCsv(reference), { message: "Actual CSV cannot contain NUL. Check Reference in data row 2." });
});

test("Actual CSV preserves Unicode and quoted line breaks in text fields", () => {
  const result = importCsv('Date,Description,Amount,Reference\n2026-04-01,"Café\nKɔkɔɔ",10,"例\n42"');
  assert.equal(toActualCsv(result), 'Date,Description,Amount,Reference\r\n2026-04-01,"Café\nKɔkɔɔ",10.00,"例\n42"\r\n');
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

test("strict CLI requires a mapping for repeated Money Out headings", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "savewise-money-out-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const statement = join(directory, "demo.csv");
  const config = join(directory, "map.json");
  writeFileSync(statement, "Date,Description,Money Out,Money Out,Money In\n2027-01-01,Shop,5,90,0\n");
  const run = (...args) => spawnSync(process.execPath, [
    fileURLToPath(new URL("../dist/cli.js", import.meta.url)), statement,
    "--format", "actual-csv", ...args,
  ], { encoding: "utf8" });
  const rejected = run();
  assert.equal(rejected.status, 1, rejected.stdout);
  assert.equal(rejected.stdout, "");
  assert.match(rejected.stderr, /multiple Debit columns.*--mapping.*debit index/i);
  assert.doesNotMatch(rejected.stderr, /Shop|90\.00|,5,90,0/);

  writeFileSync(config, JSON.stringify({
    date: 0, description: 1, debit: 3, credit: 4, dateFormat: "YYYY-MM-DD",
  }));
  const selected = run("--mapping", config);
  assert.equal(selected.status, 0, selected.stderr);
  assert.equal(selected.stdout, "Date,Description,Amount,Reference\r\n2027-01-01,Shop,-90.00,\r\n");
});

test("CLI accepts an explicit month-first date format", () => {
  const result = cli("./fixtures/slash-dates.csv", "--date-format", "MM/DD/YYYY");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).transactions[0].localDate, "2026-02-01");
});

for (const [first, second] of [["DD/MM/YYYY", "MM/DD/YYYY"], ["MM/DD/YYYY", "DD/MM/YYYY"]]) {
  test(`CLI rejects conflicting date formats in order ${first}, ${second}`, () => {
    const result = cli("./fixtures/slash-dates.csv", "--date-format", first, `--date-format=${second}`);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "statement-importer: Conflicting --date-format options. Specify a single date format.\n");
  });
}

test("CLI rejects conflicting date formats before reading the statement or mapping", () => {
  const directory = mkdtempSync(join(tmpdir(), "savewise-date-format-"));
  try {
    const result = spawnSync(process.execPath, [
      fileURLToPath(new URL("../dist/cli.js", import.meta.url)), join(directory, "missing.csv"),
      "--mapping", join(directory, "missing.json"),
      "--date-format", "DD/MM/YYYY", "--date-format", "MM/DD/YYYY",
    ], { encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "statement-importer: Conflicting --date-format options. Specify a single date format.\n");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("CLI accepts repeated identical valid date formats and keeps single-option behavior", () => {
  for (const [format, expected] of [["DD/MM/YYYY", "2026-01-02"], ["MM/DD/YYYY", "2026-02-01"]]) {
    const single = cli("./fixtures/slash-dates.csv", "--date-format", format);
    const repeated = cli("./fixtures/slash-dates.csv", `--date-format=${format}`, "--date-format", format);
    assert.equal(single.status, 0, single.stderr);
    assert.equal(repeated.status, 0, repeated.stderr);
    assert.equal(repeated.stdout, single.stdout);
    assert.equal(JSON.parse(repeated.stdout).transactions[0].localDate, expected);
  }
  const invalid = cli("./fixtures/slash-dates.csv", "--date-format", "invalid", "--date-format", "invalid");
  assert.equal(invalid.status, 1);
  assert.equal(invalid.stdout, "");
  assert.match(invalid.stderr, /--date-format must be YYYY-MM-DD/);
});

test("CLI rejects conflicting --format and --mapping options before reading any file", () => {
  const directory = mkdtempSync(join(tmpdir(), "savewise-repeated-"));
  try {
    const first = join(directory, "private-a.json");
    const second = join(directory, "private-b.json");
    for (const [option, a, b, name] of [
      ["--format", "actual-csv", "json", "output format"],
      ["--mapping", first, second, "mapping file"],
    ]) {
      for (const pair of [[a, b], [b, a], [a, b, a]]) {
        const result = spawnSync(process.execPath, [
          fileURLToPath(new URL("../dist/cli.js", import.meta.url)), join(directory, "missing.csv"),
          ...pair.flatMap(value => [option, value]),
        ], { encoding: "utf8" });
        assert.equal(result.status, 1);
        assert.equal(result.stdout, "");
        assert.equal(result.stderr, `statement-importer: Conflicting ${option} options. Specify a single ${name}.\n`);
      }
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("CLI accepts repeated identical --format and --mapping options and defaults to JSON", () => {
  const mapping = fileURLToPath(new URL("../examples/mapping.json", import.meta.url));
  const run = (...args) => {
    const result = cli("../examples/headerless.csv", "--no-header", ...args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const single = run("--mapping", mapping);
  assert.equal(JSON.parse(single).transactions.length, 2);
  assert.equal(run("--mapping", mapping, `--mapping=${mapping}`), single);
  assert.equal(run("--mapping", mapping, "--format", "json"), single);
  const csv = run("--mapping", mapping, "--format", "csv");
  assert.notEqual(csv, single);
  assert.equal(run("--mapping", mapping, "--format", "csv", "--format=csv"), csv);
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

test("CLI rejects an empty mapping path before reading the statement file", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "savewise-empty-mapping-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const statement = join(directory, "demo.csv");
  const missing = join(directory, "missing.csv");
  writeFileSync(statement, "Date,Description,Amount,Reference\n2026-04-01,Demo,10,ABC\n");

  const run = (target, ...args) => spawnSync(process.execPath, [
    fileURLToPath(new URL("../dist/cli.js", import.meta.url)), target, ...args,
  ], { encoding: "utf8" });

  for (const args of [
    ["--mapping=", "--format", "actual-csv"],
    ["--mapping", "", "--format", "actual-csv"],
  ]) {
    const result = run(statement, ...args);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /--mapping.*non-empty file path/i);

    const beforeRead = run(missing, ...args);
    assert.equal(beforeRead.status, 1, beforeRead.stderr);
    assert.equal(beforeRead.stdout, "");
    assert.match(beforeRead.stderr, /--mapping.*non-empty file path/i);
    assert.doesNotMatch(beforeRead.stderr, /ENOENT/);
  }

  const auto = run(statement, "--format", "actual-csv");
  assert.equal(auto.status, 0, auto.stderr);
  assert.match(auto.stdout, /2026-04-01,Demo,10\.00,ABC/);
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

test("CLI validates mapping keys without printing statement or mapping data", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "savewise-mapping-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const statement = join(directory, "demo.csv");
  const config = join(directory, "map.json");
  writeFileSync(statement, "Date,Description,Amount,Reference,Balance\n2026-04-01,Demo,10,ABC,20\n");
  const invoke = (mapping) => {
    writeFileSync(config, JSON.stringify(mapping));
    return spawnSync(process.execPath, [
      fileURLToPath(new URL("../dist/cli.js", import.meta.url)), statement, "--mapping", config,
    ], { encoding: "utf8" });
  };
  const signed = { date: 0, description: 1, amount: 2, dateFormat: "YYYY-MM-DD" };
  for (const mapping of [
    { ...signed, referance: 3 },
    { ...signed, reference: 3, unexpected: "fictional-value" },
    { ...signed, ["__proto__"]: "fictional-value" },
  ]) {
    const result = invoke(mapping);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /--mapping.*unknown key/i);
    assert.match(result.stderr, /reference/);
    assert.doesNotMatch(result.stderr, /fictional-value|ABC|Demo|referance|__proto__/);
  }
  const corrected = invoke({ ...signed, reference: 3, balance: 4 });
  assert.equal(corrected.status, 0, corrected.stderr);
  const { transactions, errors } = JSON.parse(corrected.stdout);
  assert.deepEqual(errors, []);
  assert.deepEqual(transactions.map(row => [row.reference, row.signedAmountMinor, row.balanceMinor]), [
    ["ABC", "1000", "2000"],
  ]);
  const omitted = invoke(signed);
  assert.equal(omitted.status, 0, omitted.stderr);
  assert.equal(JSON.parse(omitted.stdout).transactions[0].reference, null);

  writeFileSync(statement, "Date,Description,Debit,Credit,Reference\n2026-04-01,Demo,10,,ABC\n");
  const split = invoke({ date: 0, description: 1, debit: 2, credit: 3, reference: 4, dateFormat: "YYYY-MM-DD" });
  assert.equal(split.status, 0, split.stderr);
  assert.equal(JSON.parse(split.stdout).transactions[0].signedAmountMinor, "-1000");
});

test("Unpaid Invoices is not a Paid In column in either order", () => {
  for (const [headers, values] of [
    ["Amount,Unpaid Invoices", "-10,2"],
    ["Unpaid Invoices,Amount", "2,-10"],
    ["Amount,Prepaid Outgoings", "-10,2"],
  ]) {
    const result = importCsv("Date,Description," + headers + "\n2027-01-01,Demo," + values);
    assert.deepEqual(result.errors, []);
    assert.equal(result.parsed[0].signedAmountMinor, -1000n);
  }
  const split = importCsv("Date,Description,Paid In,Paid Out\n2027-01-01,Demo,2,\n2027-01-02,Demo,,3");
  assert.deepEqual(split.parsed.map(row => row.signedAmountMinor), [200n, -300n]);
  const manual = importCsv("Date,Description,Amount,Unpaid Invoices\n2027-01-01,Demo,-10,2", {
    mapping: { date: 0, description: 1, amount: 3, dateFormat: "YYYY-MM-DD" },
  });
  assert.equal(manual.parsed[0].signedAmountMinor, 200n);
});

test("a multiline optional balance cannot certify a running balance", () => {
  for (const value of ["\r110", "110\n", "110\r\n", "110\u2028"]) {
    const result = fromRows('2026-01-01,Deposit,10,"' + value + '"', second);
    assert.deepEqual(result.errors, []);
    assert.equal(result.parsed.length, 2);
    assert.equal(result.parsed[0].balanceMinor, null);
    assert.equal(result.parsed[0].raw[3], value);
    assert.equal(auditRunningBalances(result.parsed).status, "inconclusive");
  }
  const valid = fromRows("2026-01-01,Deposit,10, 110 ", second);
  assert.equal(auditRunningBalances(valid.parsed).status, "balanced");
});

test("CLI accepts semicolon input and preserves quoted semicolons", t => {
  const dir = mkdtempSync(join(tmpdir(), "savewise-delimiter-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = pathToFileURL(join(dir, "demo.csv"));
  writeFileSync(file, 'Date;Description;Amount;Reference\n2027-01-01;"Demo; test";10;ABC');
  const result = cli(file, "--delimiter", ";");
  assert.equal(result.status, 0, result.stderr);
  const [row] = JSON.parse(result.stdout).transactions;
  assert.equal(row.description, "Demo; test");
  assert.equal(row.signedAmountMinor, "1000");
  assert.equal(row.reference, "ABC");
});

test("CLI defaults to comma and accepts explicit comma input", () => {
  const file = "../examples/mobile-money.csv";
  const result = cli(file, "--delimiter=,");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, cli(file).stdout);
});

test("CLI rejects unsupported, conflicting and PDF delimiters before reading input", () => {
  for (const [file, args, message] of [
    ["demo.csv", ["--delimiter", "|"], /--delimiter must be/],
    ["demo.csv", ["--delimiter=,", "--delimiter", ";"], /Conflicting --delimiter/],
    ["demo.pdf", ["--delimiter", ","], /--delimiter is for CSV only/],
  ]) {
    const result = cli(file, ...args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, message);
  }
});
