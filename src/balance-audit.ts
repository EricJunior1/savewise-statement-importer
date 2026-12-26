import type { ParsedRow } from "./csv.js";

export type BalanceOrder = "oldest-first" | "newest-first";

export interface BalanceMismatch {
  rowNumber: number;
  precedingRowNumber: number;
  expectedBalanceMinor: bigint;
  actualBalanceMinor: bigint;
}

export interface BalanceAudit {
  status: "balanced" | "mismatch" | "inconclusive";
  order: BalanceOrder | null;
  checkedTransitions: number;
  uncheckedTransitions: number;
  mismatches: BalanceMismatch[];
}

function checkTransitions(rows: readonly ParsedRow[], order: BalanceOrder) {
  const mismatches: BalanceMismatch[] = [];
  let checkedTransitions = 0;

  for (let index = 1; index < rows.length; index++) {
    const [preceding, transaction] = order === "oldest-first"
      ? [rows[index - 1], rows[index]]
      : [rows[index], rows[index - 1]];
    if (rows[index].rowNumber - rows[index - 1].rowNumber !== 1 ||
        preceding.balanceMinor === null || transaction.balanceMinor === null) {
      continue;
    }
    checkedTransitions++;
    const expectedBalanceMinor = preceding.balanceMinor + transaction.signedAmountMinor;
    if (expectedBalanceMinor !== transaction.balanceMinor) {
      mismatches.push({
        rowNumber: transaction.rowNumber,
        precedingRowNumber: preceding.rowNumber,
        expectedBalanceMinor,
        actualBalanceMinor: transaction.balanceMinor,
      });
    }
  }
  return { checkedTransitions, mismatches };
}

function inferOrder(rows: readonly ParsedRow[]): BalanceOrder | null {
  let rises = false;
  let falls = false;
  for (let index = 1; index < rows.length; index++) {
    rises ||= rows[index - 1].localDate < rows[index].localDate;
    falls ||= rows[index - 1].localDate > rows[index].localDate;
  }
  if (rises && falls) return null;
  if (rises || falls) return rises ? "oldest-first" : "newest-first";

  // Dates alone cannot order same-day rows. Only choose an order when all
  // comparable balances agree in one direction and contradict the other.
  const forward = checkTransitions(rows, "oldest-first");
  const backward = checkTransitions(rows, "newest-first");
  if (forward.checkedTransitions === 0) return null;
  if (forward.mismatches.length === 0 && backward.mismatches.length > 0) return "oldest-first";
  if (backward.mismatches.length === 0 && forward.mismatches.length > 0) return "newest-first";
  return null;
}

/** Check consecutive running balances in the original statement order. */
export function auditRunningBalances(
  rows: readonly ParsedRow[],
  { order = inferOrder(rows) }: { order?: BalanceOrder | null } = {},
): BalanceAudit {
  const transitions = Math.max(0, rows.length - 1);
  if (order === null) {
    return {
      status: "inconclusive", order, checkedTransitions: 0,
      uncheckedTransitions: transitions, mismatches: [],
    };
  }
  const { checkedTransitions, mismatches } = checkTransitions(rows, order);
  const uncheckedTransitions = transitions - checkedTransitions;
  const status = mismatches.length > 0 ? "mismatch"
    : checkedTransitions === 0 || uncheckedTransitions > 0 ? "inconclusive"
    : "balanced";
  return { status, order, checkedTransitions, uncheckedTransitions, mismatches };
}
