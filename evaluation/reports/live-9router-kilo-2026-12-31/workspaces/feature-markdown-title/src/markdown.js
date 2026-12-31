export function firstLine(markdown) { return markdown.split('\n')[0] ?? ''; }
export function extractTitle(markdown) {
  const line = markdown.split('\n').find((l) => /^#{1,6}\s/.test(l) && l.startsWith('# '));
  return line ? line.replace(/^#\s+/, '').replace(/\s+#+\s*$/, '').trim() : '';
}
