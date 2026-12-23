export class MoneyParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MoneyParseError";
  }
}

const MAX_MINOR = 10n ** 15n; // GH₵ 10 trillion: far above any personal balance, well inside BIGINT.

// Digits with optional thousands commas, optional 1–2 fraction digits. No exponent, no sign.
const AMOUNT_PATTERN = /^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?$/;

/**
 * Parse a user-typed cedi amount ("1,234.50", "75", "0.5") into pesewas.
 * Rejects negatives, scientific notation, >2 decimals, NaN/Infinity and empty input.
 */
export function parseAmountToMinor(input: string): bigint {
  const raw = input.trim().replace(/^GH₵\s*|^GHS\s*/i, "");
  if (raw === "") throw new MoneyParseError("Enter an amount");
  if (!AMOUNT_PATTERN.test(raw)) {
    throw new MoneyParseError("Use digits with up to 2 decimal places, e.g. 1250.50");
  }
  const [whole, fraction = ""] = raw.replace(/,/g, "").split(".");
  const minor = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0"));
  if (minor > MAX_MINOR) throw new MoneyParseError("Amount is too large");
  return minor;
}

export function minorToDecimalString(minor: bigint): string {
  const negative = minor < 0n;
  const abs = negative ? -minor : minor;
  return `${negative ? "-" : ""}${abs / 100n}.${(abs % 100n).toString().padStart(2, "0")}`;
}
