import { describe, expect, test } from 'vitest';
import { palette, paletteLight } from '../src/palette.ts';

describe('muted text contrast (UAT G30)', () => {
  // WCAG 2.x relative luminance + contrast ratio.
  function contrast(a: string, b: string): number {
    const lum = (hex: string): number => {
      const n = parseInt(hex.slice(1), 16)
      const channels = [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff].map((v) => {
        const c = v / 255
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
      })
      return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!
    }
    const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x)
    return (hi! + 0.05) / (lo! + 0.05)
  }

  test('dark muted (fgMoreSubtle) is >= 4.5:1 on base/surface/raised', () => {
    for (const bg of [palette.bgBase, palette.bgSurface, palette.bgRaised]) {
      expect(contrast(palette.fgMoreSubtle, bg), bg).toBeGreaterThanOrEqual(4.5)
    }
  })

  test('light muted (fgMoreSubtle) is >= 4.5:1 on base/surface/raised/overlay', () => {
    for (const bg of [paletteLight.bgBase, paletteLight.bgSurface, paletteLight.bgRaised, paletteLight.bgOverlay]) {
      expect(contrast(paletteLight.fgMoreSubtle, bg), bg).toBeGreaterThanOrEqual(4.5)
    }
  })
})
