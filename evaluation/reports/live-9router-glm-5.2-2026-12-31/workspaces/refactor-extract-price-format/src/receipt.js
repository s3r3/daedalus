import { formatPrice } from './format.js';

export function receiptLine(name, cents) {
  const price = formatPrice(cents);
  return `${name}: ${price}`;
}
