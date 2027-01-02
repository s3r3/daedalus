import { Code2, FileText, Presentation, Sheet, Telescope } from 'lucide-react'
import { useDaedalusStore, type WebDomain } from '../../state/taskStore'
import { pathForDomain, saveDomain } from '../../state/prefs'
import { cn } from '../../lib/utils'

/**
 * Domain switcher (Agentic Coding | Agentic Slide). Domains are what the
 * harness produces, not how autonomously it works: switching re-skins the
 * center canvas around the same workspace, chat, and core. The route names
 * the domain ('/slide' vs '/'), so choosing also pushes the matching URL —
 * back/forward then replays the switch via App's popstate listener. The
 * choice persists as a browser pref (App also mirrors store changes back).
 */
const OPTIONS: Array<{ domain: WebDomain; label: string; Icon: typeof Code2 }> = [
  { domain: 'coding', label: 'Coding', Icon: Code2 },
  { domain: 'slide', label: 'Slide', Icon: Presentation },
  { domain: 'dokumen', label: 'Document', Icon: FileText },
  { domain: 'spreadsheet', label: 'Spreadsheet', Icon: Sheet },
  { domain: 'research', label: 'Research', Icon: Telescope },
]

export function DomainSwitch() {
  const domain = useDaedalusStore((state) => state.domain)
  const setDomain = useDaedalusStore((state) => state.setDomain)

  const choose = (next: WebDomain): void => {
    setDomain(next)
    saveDomain(next)
    // The URL names the domain: push it so the choice is shareable and
    // back/forward navigates domains (App's popstate listener re-reads it).
    if (typeof window !== 'undefined') window.history.pushState(null, '', pathForDomain(next))
  }

  return (
    <div
      data-testid="domain-switch"
      role="group"
      aria-label="product domain"
      className="inline-flex max-w-full flex-wrap items-center gap-0.5 rounded-md border border-line bg-surface p-0.5"
    >
      {OPTIONS.map(({ domain: value, label, Icon }) => {
        const active = domain === value
        return (
          <button
            key={value}
            type="button"
            data-testid={`domain-${value}`}
            aria-pressed={active}
            aria-label={label}
            onClick={() => choose(value)}
            className={cn(
              'inline-flex h-6 items-center gap-1 rounded px-2 text-xs font-semibold transition-colors',
              active ? 'bg-primary text-on-primary' : 'text-foreground-subtle hover:text-foreground',
            )}
          >
            <Icon className="size-3.5" aria-hidden />
            <span className="hidden min-[480px]:inline">{label}</span>
          </button>
        )
      })}
    </div>
  )
}
