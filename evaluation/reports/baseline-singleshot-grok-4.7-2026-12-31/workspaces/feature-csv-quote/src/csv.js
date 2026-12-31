export function csvRow(values) { return values.map(String).join(','); }

export function quoteCsvCell(value) {
  const s = String(value);
  return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}
