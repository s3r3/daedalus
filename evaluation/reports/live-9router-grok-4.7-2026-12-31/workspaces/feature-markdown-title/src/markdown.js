export function firstLine(markdown) { return markdown.split('\n')[0] ?? ''; }

export function extractTitle(markdown) {
  const line = markdown.split('\n').find((l) => /^# (?!#)/.test(l));
  return line ? line.slice(2).trim() : '';
}
