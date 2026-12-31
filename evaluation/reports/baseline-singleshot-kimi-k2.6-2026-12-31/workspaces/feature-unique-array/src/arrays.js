export function first(values) { return values[0]; }
export function unique(values) {
  const seen = new Set();
  return values.filter(v => seen.has(v) ? false : (seen.add(v), true));
}
