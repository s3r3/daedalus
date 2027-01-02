import { useEffect, useRef } from 'react'
import { useDaedalusStore } from '../../state/taskStore'
import { SettingsPanel } from './settings-panel'

/**
 * The settings surface the top-bar button opens: a modal over the workbench,
 * so provider/session changes are made in place instead of hunting for a
 * panel in a column. Everything inside is the real SettingsPanel — the same
 * controls, wired to the gateway; this wrapper owns only open/close.
 *
 * As an aria-modal dialog it also owns the keyboard contract: focus moves
 * inside on open, Tab cycles within the dialog, and closing returns focus
 * to whatever opened it.
 */
export function SettingsDialog() {
  const setSettingsOpen = useDaedalusStore((state) => state.setSettingsOpen)
  const dialogRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const dialog = dialogRef.current
    const focusables = (): HTMLElement[] =>
      dialog
        ? [...dialog.querySelectorAll<HTMLElement>('button, [href], input, select, textarea, [tabIndex]:not([tabIndex="-1"])')].filter(
            (el) => !el.hasAttribute('disabled') && !el.closest('[hidden]'),
          )
        : []
    focusables()[0]?.focus()

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        setSettingsOpen(false)
        return
      }
      if (event.key !== 'Tab' || !dialog) return
      const items = focusables()
      if (items.length === 0) return
      const first = items[0]!
      const last = items[items.length - 1]!
      const active = document.activeElement
      if (event.shiftKey && (active === first || !dialog.contains(active))) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && (active === last || !dialog.contains(active))) {
        event.preventDefault()
        first.focus()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      previouslyFocused?.focus()
    }
  }, [setSettingsOpen])

  return (
    <div
      ref={dialogRef}
      className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-surface-base/70 p-3 sm:items-center sm:p-6"
      data-testid="settings-dialog"
      role="dialog"
      aria-modal="true"
      aria-label="settings"
    >
      <div className="absolute inset-0" aria-hidden="true" onClick={() => setSettingsOpen(false)} data-testid="settings-backdrop" />
      <div className="relative max-h-[90vh] w-[min(760px,94vw)] overflow-y-auto">
        <SettingsPanel onClose={() => setSettingsOpen(false)} />
      </div>
    </div>
  )
}
