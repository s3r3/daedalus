export function first(values) { return values[0]; }
export function unique(values) {
  const seen = new Set();
  const result = [];
  for (const v of values) {
    if (!seen.has(v)) {
      seen.add(v);
      result.push(v);
    }
  }
  return result;
}
