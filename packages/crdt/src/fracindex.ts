/**
 * Fractional indexing over base-62 strings.
 *
 * Keys behave like fractions in [0, 1) written in base 62 with no trailing
 * zeros, ordered by plain string comparison. `keyBetween(a, b)` returns a key
 * strictly between its arguments, so a shape can be re-stacked between two
 * others without renumbering anything else — concurrent inserts at the same
 * gap still order deterministically (ties broken by shape id downstream).
 *
 * Midpoint algorithm after D. Greenspan's "Implementing Fractional Indexing".
 */
const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const ZERO = DIGITS[0]!;

function midpoint(a: string, b: string | undefined): string {
  if (b !== undefined && a >= b) {
    throw new Error(`midpoint: ${JSON.stringify(a)} >= ${JSON.stringify(b)}`);
  }
  if (a.slice(-1) === ZERO || (b !== undefined && b.slice(-1) === ZERO)) {
    throw new Error('midpoint: keys must not end with the zero digit');
  }
  if (b !== undefined) {
    // Recurse past the longest common prefix.
    let n = 0;
    while ((a.charAt(n) || ZERO) === b.charAt(n)) n++;
    if (n > 0) return b.slice(0, n) + midpoint(a.slice(n), b.slice(n));
  }
  const digitA = a ? DIGITS.indexOf(a.charAt(0)) : 0;
  const digitB = b !== undefined ? DIGITS.indexOf(b.charAt(0)) : DIGITS.length;
  if (digitB - digitA > 1) {
    return DIGITS[Math.round(0.5 * (digitA + digitB))]!;
  }
  // Consecutive first digits.
  if (b !== undefined && b.length > 1) return b.slice(0, 1);
  return (DIGITS[digitA] ?? DIGITS[0]!) + midpoint(a.slice(1), undefined);
}

/** Key strictly between a and b; null means unbounded on that side. */
export function keyBetween(a: string | null, b: string | null): string {
  if (a !== null && b !== null && a >= b) {
    throw new Error(`keyBetween: ${a} >= ${b}`);
  }
  return midpoint(a ?? '', b ?? undefined);
}
