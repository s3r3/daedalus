export function quoteCsvCell(value) {
  const s = String(value);
  if (/[",\n\r]/.test(s)) return `"${s.replaceAll('"', '""')}"`;
  return s;
}

export function csvRow(values) { return values.map(quoteCsvCell).join(','); }
