export function firstLine(markdown) { return markdown.split('\n')[0] ?? ''; }
export function extractTitle(markdown) {
  const m = /^# (.+)$/m.exec(markdown);
  return m ? m[1] : '';
}
