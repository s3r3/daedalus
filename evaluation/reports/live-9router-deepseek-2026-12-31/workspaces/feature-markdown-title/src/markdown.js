export function firstLine(markdown) { return markdown.split('\n')[0] ?? ''; }

export function extractTitle(markdown) {
  const line = markdown.split('\n').find((l) => /^#\s/.test(l));
  return line ? line.slice(1).trim() : '';
}
