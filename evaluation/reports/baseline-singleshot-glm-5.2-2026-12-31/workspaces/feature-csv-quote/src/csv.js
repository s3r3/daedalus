export function csvRow(values) { return values.map(String).join(','); }
export function quoteCsvCell(value) {
  const s = String(value);
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
