export function firstLine(markdown) { return markdown.split('\n')[0] ?? ''; }

export function extractTitle(markdown) {
  const m = markdown.match(/^#\s+(.+)$/m);
  return m ? m[1].trim() : '';
}
