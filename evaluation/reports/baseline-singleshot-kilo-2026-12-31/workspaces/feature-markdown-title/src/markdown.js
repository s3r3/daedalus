export function firstLine(markdown) { return markdown.split('\n')[0] ?? ''; }

export function extractTitle(markdown) {
  return (markdown.match(/^# (.*)$/m)?.[1] ?? '').trim();
}
