export function firstLine(markdown) { return markdown.split('\n')[0] ?? ''; }

// ponytail: first ATX H1 only; add fence-skip if headings appear inside code blocks
export function extractTitle(markdown) {
  return markdown.match(/^# (.+)$/m)?.[1].trim() ?? '';
}
