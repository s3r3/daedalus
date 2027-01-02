import { useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { useDaedalusStore } from '../../state/taskStore'
import type { ResearchClaimView, ResearchSourceView } from '../../api/client'
import { cn } from '../../lib/utils'

const CONFIDENCE_LABEL: Record<string, string> = {
  high: 'High',
  moderate: 'Moderate',
  low: 'Low',
}

function ClaimBlock({ claim, sources, contestedSourceIds }: { claim: ResearchClaimView; sources: ResearchSourceView[]; contestedSourceIds: ReadonlySet<string> }) {
  const [open, setOpen] = useState(false)
  const traceIds = useDaedalusStore((state) => state.researchTraceSourceIds)
  const setTrace = useDaedalusStore((state) => state.setResearchTraceSourceIds)
  const setPreviewSourceId = useDaedalusStore((state) => state.setResearchPreviewSourceId)
  const traced = claim.sourceIds.some((id) => traceIds.includes(id))

  const toggleTrace = (): void => {
    setTrace(traced ? [] : claim.sourceIds)
  }

  return (
    <div
      data-testid="research-claim"
      data-claim-id={claim.id}
      className={cn(
        'rounded border px-2 py-1.5 text-[12px]',
        traced ? 'border-primary bg-primary/10' : 'border-line bg-surface-base',
      )}
    >
      <button
        type="button"
        data-testid="research-claim-trace"
        onClick={toggleTrace}
        className="w-full text-left"
        title="Click to highlight supporting sources in the right panel"
      >
        <span>{claim.text}</span>
        <span
          className={cn(
            'ml-2 inline-flex rounded border px-1 text-xs',
            claim.confidence === 'high' ? 'border-green-500/50 text-green-400'
            : claim.confidence === 'moderate' ? 'border-yellow-500/50 text-yellow-400'
            : 'border-red-500/50 text-red-400',
          )}
          data-testid="research-claim-confidence"
        >
          {CONFIDENCE_LABEL[claim.confidence] ?? claim.confidence}
        </span>
        {claim.sourceIds.some((id) => contestedSourceIds.has(id)) ? (
          <span className="ml-2 inline-flex rounded border border-yellow-500/60 bg-yellow-500/10 px-1 text-xs text-yellow-400" data-testid="research-claim-contested">
            contested — sources disagree
          </span>
        ) : null}
      </button>
      <div className="mt-1 flex flex-wrap items-center gap-1">
        {claim.sourceIds.map((sid) => {
          const src = sources.find((s) => s.id === sid)
          return (
            <button
              key={sid}
              type="button"
              onClick={() => setPreviewSourceId(sid)}
              data-testid="research-claim-source-link"
              className="text-xs text-primary underline underline-offset-2 hover:opacity-80"
              title={`${src?.title ?? sid} — click to preview in the center panel`}
            >
              [{sid}]
            </button>
          )
        })}
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="ml-auto inline-flex items-center gap-0.5 text-xs text-muted hover:text-foreground"
          aria-expanded={open}
        >
          <ChevronDown className={cn('size-3 transition-transform', open && 'rotate-180')} aria-hidden />
          quotes
        </button>
      </div>
      {open ? (
        <ul className="mt-1 space-y-1 border-t border-line pt-1" data-testid="research-claim-excerpts">
          {claim.excerpts.map((ex, i) => (
            <li key={i} className="border-l-2 border-primary/40 pl-2 text-xs italic text-muted">
              "{ex}"
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

/**
 * Tengah — Laporan Riset. Dokumen tumbuh section per section dari
 * klaim terverifikasi; tiap klaim bisa diklik untuk jejak klaim
 * (sumber pendukung menyala di panel kanan). Kutipan verbatim bisa
 * di-expand; badge confidence per klaim.
 */
export function ResearchReportView() {
  const report = useDaedalusStore((state) => state.researchReport)
  const running = useDaedalusStore((state) => state.researchRunning)
  const setDomain = useDaedalusStore((state) => state.setDomain)
  const setComposer = useDaedalusStore((state) => state.setComposer)

  const handoff = (domain: 'dokumen' | 'slide'): void => {
    if (!report) return
    const claims = report.claims.map((claim) => `- ${claim.text} [${claim.sourceIds.join(', ')}]`).join('\n')
    const goal = domain === 'dokumen'
      ? `Write a document from this research report.\n\nQuestion: ${report.question}\nSummary: ${report.summary}\n\nVerified claims:\n${claims}`
      : `Create a presentation from this research report.\n\nQuestion: ${report.question}\nSummary: ${report.summary}\n\nVerified claims:\n${claims}`
    setComposer({ goal })
    setDomain(domain)
  }

  return (
    <section
      className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto rounded-md border border-line bg-surface-base p-3"
      data-testid="research-report-view"
      aria-label="Research report"
    >
      {!report && !running ? (
        <div className="flex flex-1 items-center justify-center" data-testid="research-report-empty">
          <p className="max-w-md text-center text-[12px] text-muted">
            The research report grows here, section by section — every claim stays attached to its original,
            clickable source. Start with "Create research plan", review it in the left panel, then "Run research".
          </p>
        </div>
      ) : null}
      {running && !report ? (
        <div className="flex flex-1 items-center justify-center" data-testid="research-report-loading">
          <p className="text-[12px] text-muted">Research running — the report is assembled from verified claims…</p>
        </div>
      ) : null}
      {report ? (
        <article data-testid="research-report">
          <h2 className="mb-1 text-[15px] font-semibold" data-testid="research-report-question">{report.question}</h2>
          {report.conflicts.length > 0 ? (
            <p role="alert" data-testid="research-conflict-warning" className="mb-3 rounded border border-yellow-500/50 bg-yellow-500/10 px-2 py-1.5 text-xs text-yellow-400">
              Warning: sources disagree on {report.conflicts.length} topic{report.conflicts.length === 1 ? '' : 's'}.
              Claims marked “contested” rest on a source another source contradicts — read both positions below before relying on them.
            </p>
          ) : null}
          <p className="mb-3 text-xs text-muted" data-testid="research-report-badges">
            <span className="mr-2 rounded border border-green-500/50 px-1 text-green-400">Verify PASSED</span>
            {report.claims.length} claims · {report.sources.length} sources
            {report.verification.claimsDropped > 0 ? ` · ${report.verification.claimsDropped} claims dropped` : null}
          </p>
          {report.sections.map((section) => (
            <section key={section.id} className="mb-4" data-testid="research-report-section">
              <h3 className="mb-2 text-[13px] font-semibold">{section.title}</h3>
              <div className="flex flex-col gap-2">
                {section.claimIds.map((cid) => {
                  const claim = report.claims.find((c) => c.id === cid)
                  if (!claim) return null
                  return <ClaimBlock key={claim.id} claim={claim} sources={report.sources} contestedSourceIds={new Set(report.conflicts.flatMap((c) => c.positions.map((p) => p.sourceId)))} />
                })}
              </div>
            </section>
          ))}
          {report.conflicts.length > 0 ? (
            <section className="mb-4" data-testid="research-report-conflicts">
              <h3 className="mb-2 text-[13px] font-semibold">Sources that disagree</h3>
              {report.conflicts.map((conflict, i) => (
                <div key={i} className="mb-2 rounded border border-yellow-500/40 bg-yellow-500/5 p-2 text-[12px]">
                  <p className="font-medium">{conflict.topic}</p>
                  <ul className="mt-1 list-disc pl-4">
                    {conflict.positions.map((pos, j) => (
                      <li key={j}>
                        <span className="text-muted">[{pos.sourceId}]</span> {pos.stance}
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </section>
          ) : null}
          <div className="mb-3 flex flex-wrap gap-1.5" data-testid="research-handoff">
            <button type="button" data-testid="research-handoff-document" onClick={() => handoff('dokumen')} className="rounded border border-line px-2 py-1 text-xs hover:bg-surface">
              Send to Document
            </button>
            <button type="button" data-testid="research-handoff-slide" onClick={() => handoff('slide')} className="rounded border border-line px-2 py-1 text-xs hover:bg-surface">
              Send to Slide
            </button>
          </div>
          <section className="mb-2" data-testid="research-report-limitations">
            <h3 className="mb-1 text-[13px] font-semibold">Limitations</h3>
            <ul className="list-disc pl-4 text-xs text-muted">
              {report.limitations.map((lim, i) => (
                <li key={i}>{lim}</li>
              ))}
            </ul>
          </section>
        </article>
      ) : null}
    </section>
  )
}
