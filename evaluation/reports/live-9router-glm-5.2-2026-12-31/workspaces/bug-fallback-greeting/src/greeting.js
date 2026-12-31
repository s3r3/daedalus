export function greet(name) {
  // ponytail: ceiling — whitespace-only names fall through; add .trim() if needed.
  return name ? 'Hello, ' + name : 'Hello, friend';
}
