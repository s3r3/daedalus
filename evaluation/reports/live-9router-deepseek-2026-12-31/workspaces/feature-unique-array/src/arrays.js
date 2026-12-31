export function first(values) { return values[0]; }
// ponytail: Set-based — objects dedupe by reference; add a key fn only when callers need it.
export function unique(values) { return [...new Set(values)]; }
