import assert from "node:assert/strict";
import { test } from "node:test";
import { importCsv, parseCsv, toActualCsv, withSignedAmount } from "../dist/index.js";

const statement = (before, after, values = "10,15") =>
  `Date,Description,Amount,${before},${after}\n2026-01-01,Demo,-10,${values}`;

test("a payment keeps its supplied amount beside outstanding debt balances", () => {
  for (const [before, after, values] of [
    ["Outstanding Balance Before", "Outstanding Balance After"],
    ["Outstanding Balance After", "Outstanding Balance Before", "15,10"],
    ["Outstanding_Loan Balance Before", "Outstanding_Loan Balance After"],
    ["Loan Balance Before", "Loan Balance After"],
    ["Loans Opening Balance", "Loans Closing Balance"],
    ["Debt Balance Before", "Debt Balance After"],
    ["Debts Opening Balance", "Debts Closing Balance"],
    ["Opening Balance Owed", "Closing Balance Owed"],
    ["Opening Balance Owing", "Closing Balance Owing"],
    ["OPENING BALANCE DUE", "CLOSING BALANCE DUE"],
    ["Arrears Bal. Before", "Arrears Bal. After"],
    ["Mortgage Opening Balance", "Mortgage Closing Balance"],
    ["Credit Card Opening Balance", "Credit Card Closing Balance"],
  ]) {
    const csv = statement(before, after, values);
    const result = importCsv(csv);
    assert.equal(result.derivedAmounts, false, before);
    assert.equal(result.mapping.amount, 2, before);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.parsed.map((row) => row.signedAmountMinor), [-1000n], before);
    assert.equal(toActualCsv(result).split("\r\n")[1], "2026-01-01,Demo,-10.00,");
    const rows = parseCsv(csv);
    assert.equal(withSignedAmount(rows), rows, before);
    assert.equal(withSignedAmount(rows, { inferBalanceGaps: true }), rows, before);
  }
});

test("a debt balance is not paired with an account balance", () => {
  for (const [before, after] of [
    ["Balance Before", "Outstanding Balance After"],
    ["Outstanding Balance Before", "Balance After"],
  ]) {
    const result = importCsv(statement(before, after));
    assert.equal(result.derivedAmounts, false);
    assert.deepEqual(result.parsed.map((row) => row.signedAmountMinor), [-1000n]);
  }
});

test("account balances are used when debt balances come first", () => {
  // The account moves from 100 to 89: 10 paid and a fee of 1.
  const result = importCsv([
    "Date,Description,Amount,Loan Balance Before,Loan Balance After,Balance Before,Balance After",
    "2026-01-01,Demo,10,50,40,100,89",
    "2026-01-02,Unchanged,,40,30,89,89",
  ].join("\n"));
  assert.equal(result.derivedAmounts, true);
  assert.deepEqual(result.parsed.map((row) => row.signedAmountMinor), [-1100n]);
  assert.deepEqual(result.errors.map(({ rowNumber, message }) => [rowNumber, message]),
    [[2, "No amount: nothing changed hands, so there's nothing to import"]]);
});

test("a credit card balance is not read as money in", () => {
  const result = importCsv("Date,Description,Credit Card Balance,Amount\n2026-01-01,Demo,15,-10");
  assert.equal(result.mapping.credit, undefined);
  assert.deepEqual(result.parsed.map((row) => row.signedAmountMinor), [-1000n]);
});

test("debt balances without an amount column need a mapping", () => {
  const csv = "Date,Description,Outstanding Balance Before,Outstanding Balance After\n2026-01-01,Demo,10,15";
  assert.throws(() => importCsv(csv), /Provide a mapping/);
});

test("ordinary account balances still derive the signed amount", () => {
  for (const [before, after] of [
    ["Balance Before", "Balance After"],
    ["Bal Before", "Bal After"],
    ["Opening Balance", "Closing Balance"],
    ["Available Balance Before", "Available Balance After"],
    ["Wallet Balance Before (GHS)", "Wallet Balance After (GHS)"],
    ["Credit Balance Before", "Credit Balance After"],
  ]) {
    const result = importCsv(statement(before, after));
    assert.equal(result.derivedAmounts, true, before);
    assert.deepEqual(result.parsed.map((row) => row.signedAmountMinor), [500n], before);
  }
});
