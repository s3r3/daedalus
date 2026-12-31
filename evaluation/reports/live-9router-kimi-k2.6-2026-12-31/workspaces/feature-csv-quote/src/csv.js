export function csvRow(values) { return values.map(String).join(','); }

export function quoteCsvCell(value) {
  const s = String(value);
  if (/[,"\n\r]/.test(s)) {
    return '"' + s.replace(/"/g, '""') + '"';
  }
  return s;
}
