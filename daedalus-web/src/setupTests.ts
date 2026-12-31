import { afterEach } from 'vitest'
import { cleanup } from '@testing-library/react'
import { __cancelPendingEventTimers } from './state/taskStore'

afterEach(() => {
  // Vitest globals are off, so RTL auto-cleanup never registers: a test that
  // renders without unmounting (e.g. the Spinner glyph test) leaks its
  // 50ms interval past jsdom teardown, and the next tick's setState makes
  // react-dom read the deleted `window` — an unhandled "window is not
  // defined" that fails the run despite every test passing. Unmount first
  // so effect cleanups clear their intervals.
  cleanup()
  // TaskStore debounces event/revision updates via setTimeout; a suite that
  // ends with a timer pending fires it after the jsdom environment is torn
  // down and surfaces a spurious unhandled "window is not defined". Drop the
  // handles after each test so the environment can tear down cleanly.
  __cancelPendingEventTimers()
})

window.matchMedia ??= ((query: string) => ({
  matches: false,
  media: query,
  onchange: null,
  addListener: () => undefined,
  removeListener: () => undefined,
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
  dispatchEvent: () => false,
})) as unknown as typeof window.matchMedia

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
window.ResizeObserver ??= ResizeObserverStub as unknown as typeof ResizeObserver

Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
  configurable: true,
  value: () => ({
    canvas: document.createElement('canvas'),
    fillRect: () => undefined,
    clearRect: () => undefined,
    getImageData: () => ({ data: [] }),
    putImageData: () => undefined,
    createImageData: () => [],
    setTransform: () => undefined,
    drawImage: () => undefined,
    save: () => undefined,
    restore: () => undefined,
    beginPath: () => undefined,
    closePath: () => undefined,
    moveTo: () => undefined,
    lineTo: () => undefined,
    stroke: () => undefined,
    translate: () => undefined,
    scale: () => undefined,
    rotate: () => undefined,
    arc: () => undefined,
    fill: () => undefined,
    measureText: () => ({ width: 0 }),
  }),
})

Object.defineProperty(HTMLCanvasElement.prototype, 'toDataURL', {
  configurable: true,
  value: () => 'data:image/png;base64,',
})
