/**
 * Argument checks for the tools, so a bad date is refused here with a plain
 * message instead of becoming a vendor 400, and nothing a caller types ever
 * rides into a URL unchecked.
 */

export class BadArgumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BadArgumentError";
  }
}

/** A real calendar date as YYYY-MM-DD (2026-02-30 is refused), or undefined. */
export function isoDate(value: string | undefined, what: string): string | undefined {
  if (value === undefined || value === "") return undefined;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!m) throw new BadArgumentError(`${what} must be a date as YYYY-MM-DD.`);
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d || y < 1900 || y > 2100) {
    throw new BadArgumentError(`${what} is not a real date.`);
  }
  return `${m[1]}-${m[2]}-${m[3]}`;
}

/** Both dates valid and in order. */
export function dateRange(from: string | undefined, to: string | undefined, fromWhat: string, toWhat: string) {
  const a = isoDate(from, fromWhat);
  const b = isoDate(to, toWhat);
  if (a && b && a > b) throw new BadArgumentError(`${fromWhat} is after ${toWhat}.`);
  return { from: a, to: b };
}
