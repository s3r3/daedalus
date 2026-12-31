export function quoteCsvCell(value) {
  const s = String(value);
  return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

export function csvRow(values) { return values.map(quoteCsvCell).join(','); }
