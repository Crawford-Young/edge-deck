/**
 * Sine and cosine from `+ - * /` and `Math.round` (exactly specified) alone. Those are exactly rounded by IEEE 754, so the result is
 * bit-identical on every JS engine, unlike `Math.sin` and `Math.cos`, whose last bits differ
 * between JavaScriptCore and V8. The layout seed uses them so the same agents settle the same
 * way under the tests (Bun/JSC) and the app (WebView2/V8).
 */
const TAU = 6.283185307179586
const TERMS = 13

/** Taylor series about 0 after reducing `x` into [-π, π]; error stays under 1e-13 for the seed's angles. */
const series = (x: number, first: number): number => {
  const reduced = x - TAU * Math.round(x / TAU)
  const square = reduced * reduced
  let term = first === 0 ? 1 : reduced
  let sum = term
  for (let k = 1; k < TERMS; k += 1) {
    term = (-term * square) / ((2 * k - 1 + first) * (2 * k + first))
    sum += term
  }
  return sum
}

export const detCos = (x: number): number => series(x, 0)
export const detSin = (x: number): number => series(x, 1)
