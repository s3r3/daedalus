import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useDaedalusStore } from '../../state/taskStore'
import { ResearchComposerControls } from '../composer/research-controls'
import { ResearchPlanPanel } from './plan-panel'
import { ResearchReportView } from './report-view'
import { ResearchSourcesPanel } from './sources-panel'
import { ResearchVerifyPanel } from './verify-panel'
import { ResearchSummaryPanel } from './summary-panel'
import { ResearchSourcePreview } from './source-preview'
import type { ResearchPlanSpec, ResearchReportView as ReportView } from '../../api/client'

const researchPlanMock = vi.fn()
const researchRunMock = vi.fn()
const researchGetPlanMock = vi.fn()
const researchGetReportMock = vi.fn()
const researchProgressMock = vi.fn()
const researchSourceContentMock = vi.fn()
const researchRunStatusMock = vi.fn()

vi.mock('../../api/client', () => ({
  ApiError: class ApiError extends Error {
    status: number
    data: unknown
    constructor(status: number, message: string, data?: unknown) {
      super(message)
      this.name = 'ApiError'
      this.status = status
      this.data = data
    }
  },
  api: {
    researchPlan: (...args: unknown[]) => researchPlanMock(...args),
    researchRun: (...args: unknown[]) => researchRunMock(...args),
    researchGetPlan: (...args: unknown[]) => researchGetPlanMock(...args),
    researchGetReport: (...args: unknown[]) => researchGetReportMock(...args),
    researchProgress: (...args: unknown[]) => researchProgressMock(...args),
    researchSourceContent: (...args: unknown[]) => researchSourceContentMock(...args),
    researchRunStatus: (...args: unknown[]) => researchRunStatusMock(...args),
  },
  daemonAuthHeaders: async () => ({}),
}))

const fixturePlan: ResearchPlanSpec = {
  planId: 'plan-1',
  question: 'Apa itu Sinta?',
  language: 'id',
  subQuestions: [
    { id: 'sq1', text: 'Apa itu Sinta Kemdikbud?', rationale: 'definisi' },
    { id: 'sq2', text: 'Bagaimana peringkat Sinta 1-6?', rationale: 'peringkat' },
  ],
  sourceStrategy: 'sumber resmi Kemdikbud',
  budget: { maxQueries: 4, maxSources: 8 },
  createdAt: '2026-10-12T00:00:00.000Z',
}

const fixtureReport: ReportView = {
  reportId: 'r1',
  question: 'Apa itu Sinta?',
  language: 'id',
  sections: [{ id: 'sec1', title: 'Gambaran', claimIds: ['c1'] }],
  claims: [{
    id: 'c1',
    text: 'Sinta memeringkat jurnal dari 1 sampai 6.',
    sourceIds: ['s1'],
    excerpts: ['Sinta memeringkat jurnal dari 1 sampai 6'],
    confidence: 'high',
    status: 'verified',
  }],
  sources: [{
    id: 's1',
    url: 'https://sinta.kemdikbud.go.id/tentang',
    title: 'Tentang Sinta',
    fetchedAt: '2026-10-12T00:00:00.000Z',
    credibility: { tier: 'sinta2', verified: true, detail: 'Sinta 2 — sinta.kemdikbud.go.id' },
  }],
  conflicts: [{ topic: 'Cakupan', positions: [{ sourceId: 's1', stance: 'Nasional' }] }],
  limitations: ['Uji terbatas.'],
  summary: 'Sinta adalah indeks jurnal Indonesia.',
  bibliography: { apa: ['Sinta. (2026). Tentang Sinta. https://sinta.kemdikbud.go.id/tentang'], ieee: ['[1] "Tentang Sinta," 2026.'] },
  budget: { queriesUsed: 2, sourcesFetched: 1 },
  verification: { claimsVerified: 1, claimsDropped: 0, gatePassed: true },
}

beforeEach(() => {
  vi.clearAllMocks()
  researchPlanMock.mockResolvedValue({ planId: 'plan-1', plan: fixturePlan, question: fixturePlan.question })
  researchProgressMock.mockResolvedValue({ events: [] })
  useDaedalusStore.getState().clearResearch()
  useDaedalusStore.getState().setComposer({ goal: '' })
})

afterEach(() => {
  cleanup()
})

describe('ResearchComposerControls', () => {
  test('renders badge + plan button; creating a plan stages it in the store', async () => {
    render(<ResearchComposerControls />)
    expect(screen.getByTestId('research-mode-badge')).toBeTruthy()
    expect(screen.queryByTestId('research-plan-chip')).toBeNull()

    useDaedalusStore.getState().setComposer({ goal: 'Apa itu Sinta?' })
    await waitFor(() => expect((screen.getByTestId('research-plan-create') as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(screen.getByTestId('research-plan-create'))
    await waitFor(() => expect(researchPlanMock).toHaveBeenCalledWith('Apa itu Sinta?'))
    await waitFor(() => expect(screen.getByTestId('research-plan-chip')).toBeTruthy())
    expect(useDaedalusStore.getState().researchPlanId).toBe('plan-1')
  })
})

describe('ResearchPlanPanel (left)', () => {
  test('empty state explains the flow', () => {
    render(<ResearchPlanPanel />)
    expect(screen.getByTestId('research-plan-empty')).toBeTruthy()
  })

  test('staged plan renders sub-questions, budget, and the run gate', async () => {
    useDaedalusStore.getState().setResearchPlan('plan-1', fixturePlan)
    render(<ResearchPlanPanel />)
    await waitFor(() => expect(screen.getByTestId('research-plan-staged')).toBeTruthy())
    expect(screen.getAllByTestId('research-plan-subquestion')).toHaveLength(2)
    expect(screen.getByTestId('research-plan-budget').textContent).toContain('4')
    expect(screen.getByTestId('research-run')).toBeTruthy()
  })

  test('"Jalankan riset" runs the staged plan and stores the report', async () => {
    researchRunMock.mockResolvedValue({ report: fixtureReport })
    useDaedalusStore.getState().setResearchPlan('plan-1', fixturePlan)
    render(<ResearchPlanPanel />)
    fireEvent.click(screen.getByTestId('research-run'))
    await waitFor(() => expect(researchRunMock).toHaveBeenCalledWith('plan-1'))
    await waitFor(() => expect(useDaedalusStore.getState().researchReport?.reportId).toBe('r1'))
  })

  test('double-click "Jalankan riset" only fires one run (in-flight lock)', async () => {
    let release!: () => void
    const gate = new Promise<{ report: ReportView }>((r) => { release = () => r({ report: fixtureReport }) })
    researchRunMock.mockReturnValue(gate)
    useDaedalusStore.getState().setResearchPlan('plan-1', fixturePlan)
    render(<ResearchPlanPanel />)
    const btn = screen.getByTestId('research-run')
    fireEvent.click(btn)
    fireEvent.click(btn)
    fireEvent.click(btn)
    await new Promise((r) => setTimeout(r, 50))
    expect(researchRunMock).toHaveBeenCalledTimes(1)
    release()
    await waitFor(() => expect(useDaedalusStore.getState().researchReport?.reportId).toBe('r1'))
  })

  test('409 already_running recovers via run-status instead of "kedaluwarsa"', async () => {
    const { ApiError } = await import('../../api/client')
    researchRunMock.mockRejectedValue(new ApiError(409, 'already_running'))
    researchRunStatusMock
      .mockResolvedValueOnce({ status: 'running' })
      .mockResolvedValueOnce({ status: 'done', reportId: 'r1' })
    researchGetReportMock.mockResolvedValue({ report: fixtureReport })
    useDaedalusStore.getState().setResearchPlan('plan-1', fixturePlan)
    render(<ResearchPlanPanel />)
    fireEvent.click(screen.getByTestId('research-run'))
    await waitFor(() => expect(researchRunStatusMock).toHaveBeenCalledWith('plan-1'), { timeout: 10000 })
    await waitFor(() => expect(useDaedalusStore.getState().researchReport?.reportId).toBe('r1'), { timeout: 10000 })
    expect(useDaedalusStore.getState().researchRunError).toBeNull()
  }, 20000)
})

describe('ResearchReportView (center)', () => {
  test('empty state explains the flow', () => {
    render(<ResearchReportView />)
    expect(screen.getByTestId('research-report-empty')).toBeTruthy()
  })

  test('report renders sections, clickable claims, and confidence badges', async () => {
    useDaedalusStore.getState().setResearchReport(fixtureReport)
    render(<ResearchReportView />)
    await waitFor(() => expect(screen.getByTestId('research-report')).toBeTruthy())
    expect(screen.getByTestId('research-report-question').textContent).toContain('Apa itu Sinta?')
    expect(screen.getByTestId('research-claim')).toBeTruthy()
    expect(screen.getByTestId('research-claim-confidence').textContent).toContain('High')
    // Jejak klaim: klik klaim -> sumber menyala di store.
    fireEvent.click(screen.getByTestId('research-claim-trace'))
    expect(useDaedalusStore.getState().researchTraceSourceIds).toEqual(['s1'])
    // Kutipan verbatim expandable.
    fireEvent.click(screen.getByText('quotes'))
    await waitFor(() => expect(screen.getByTestId('research-claim-excerpts')).toBeTruthy())
  })
})

describe('ResearchSourcesPanel (right)', () => {
  test('renders nothing without a report; with report shows tier badge + exports', async () => {
    const { rerender } = render(<ResearchSourcesPanel />)
    expect(screen.queryByTestId('research-sources-panel')).toBeNull()

    useDaedalusStore.getState().setResearchReport(fixtureReport)
    rerender(<ResearchSourcesPanel />)
    await waitFor(() => expect(screen.getByTestId('research-sources-panel')).toBeTruthy())
    expect(screen.getByTestId('research-source-tier').textContent).toContain('Sinta 2')
    expect(screen.getByTestId('research-export-bibtex')).toBeTruthy()
    expect(screen.getByTestId('research-export-ris')).toBeTruthy()
    expect(screen.getByTestId('research-bibliography')).toBeTruthy()
  })
})

describe('ResearchVerifyPanel + ResearchSummaryPanel (right)', () => {
  test('verify panel shows gate verdict and conflicts', async () => {
    useDaedalusStore.getState().setResearchReport(fixtureReport)
    render(<ResearchVerifyPanel />)
    await waitFor(() => expect(screen.getByTestId('research-verify-panel')).toBeTruthy())
    expect(screen.getByTestId('research-verify-summary').textContent).toContain('PASSED')
    expect(screen.getByTestId('research-verify-conflicts')).toBeTruthy()
  })

  test('two conflicting sources: report warns and marks the claim contested', async () => {
    const report = {
      ...fixtureReport,
      conflicts: [{
        topic: 'Coverage',
        positions: [
          { sourceId: 's1', stance: 'National coverage' },
          { sourceId: 's2', stance: 'Regional only' },
        ],
      }],
    }
    useDaedalusStore.getState().setResearchReport(report)
    render(<ResearchReportView />)
    await waitFor(() => expect(screen.getByTestId('research-conflict-warning')).toBeTruthy())
    expect(screen.getByTestId('research-conflict-warning').textContent).toContain('sources disagree')
    expect(screen.getByTestId('research-claim-contested')).toBeTruthy()
    const conflicts = screen.getByTestId('research-report-conflicts')
    expect(conflicts.textContent).toContain('National coverage')
    expect(conflicts.textContent).toContain('Regional only')
  })

  test('handoff to Document carries question, summary, and cited claims into the composer', async () => {
    useDaedalusStore.getState().setResearchReport(fixtureReport)
    render(<ResearchReportView />)
    fireEvent.click(await screen.findByTestId('research-handoff-document'))
    const state = useDaedalusStore.getState()
    expect(state.domain).toBe('dokumen')
    expect(state.composer.goal).toContain('Write a document from this research report')
    expect(state.composer.goal).toContain('[s1]')
  })

  test('summary panel shows the executive summary', async () => {
    useDaedalusStore.getState().setResearchReport(fixtureReport)
    render(<ResearchSummaryPanel />)
    await waitFor(() => expect(screen.getByTestId('research-summary-panel')).toBeTruthy())
    expect(screen.getByTestId('research-summary-text').textContent).toContain('indeks jurnal Indonesia')
  })
})

describe('ResearchSourcePreview (center)', () => {
  const realFetch = globalThis.fetch

  beforeEach(() => {
    useDaedalusStore.getState().clearResearch()
    researchSourceContentMock.mockReset()
  })

  afterEach(() => {
    globalThis.fetch = realFetch
  })

  function mockHeadOk() {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(null, { status: 200, headers: { 'content-type': 'application/pdf' } }),
    )
  }

  function mockHeadFail() {
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(null, { status: 502 }))
  }

  test('renders the PDF document in a reader-style iframe', async () => {
    mockHeadOk()
    useDaedalusStore.getState().setResearchReport(fixtureReport)
    useDaedalusStore.getState().setResearchPreviewSourceId('s1')
    render(<ResearchSourcePreview />)
    await waitFor(() => expect(screen.getByTestId('research-preview-pdf')).toBeTruthy())
    const src = (screen.getByTestId('research-preview-pdf') as HTMLIFrameElement).src
    expect(src).toContain('/research/report/r1/source/s1/document')
    expect(researchSourceContentMock).not.toHaveBeenCalled()
  })

  test('clicking [sN] in the report opens the document preview', async () => {
    mockHeadOk()
    useDaedalusStore.getState().setResearchReport(fixtureReport)
    render(<ResearchReportView />)
    fireEvent.click(screen.getByTestId('research-claim-source-link'))
    expect(useDaedalusStore.getState().researchPreviewSourceId).toBe('s1')
  })

  test('back button returns to the report', async () => {
    mockHeadOk()
    useDaedalusStore.getState().setResearchReport(fixtureReport)
    useDaedalusStore.getState().setResearchPreviewSourceId('s1')
    render(<ResearchSourcePreview />)
    await waitFor(() => expect(screen.getByTestId('research-source-preview')).toBeTruthy())
    fireEvent.click(screen.getByTestId('research-preview-back'))
    expect(useDaedalusStore.getState().researchPreviewSourceId).toBeNull()
  })

  test('failed document falls back to reader mode from cached text', async () => {
    mockHeadFail()
    researchSourceContentMock.mockResolvedValue({
      content: { url: 'https://sinta.kemdikbud.go.id/tentang', title: 'Tentang Sinta', text: 'Paragraf satu.\n\nParagraf dua.', cached: true, isPdf: false, frameable: false },
    })
    useDaedalusStore.getState().setResearchReport(fixtureReport)
    useDaedalusStore.getState().setResearchPreviewSourceId('s1')
    render(<ResearchSourcePreview />)
    await waitFor(() => expect(screen.getByTestId('research-preview-reader')).toBeTruthy())
    expect(screen.getByTestId('research-preview-reader').textContent).toContain('Paragraf satu')
  })

  test('total failure shows an honest error with a new-tab link', async () => {
    mockHeadFail()
    researchSourceContentMock.mockRejectedValue(new Error('nope'))
    useDaedalusStore.getState().setResearchReport(fixtureReport)
    useDaedalusStore.getState().setResearchPreviewSourceId('s1')
    render(<ResearchSourcePreview />)
    await waitFor(() => expect(screen.getByTestId('research-preview-error')).toBeTruthy())
    expect(screen.getByTestId('research-preview-external-fallback')).toBeTruthy()
  })

  test('clicking a source title in the right panel opens the preview too', async () => {
    useDaedalusStore.getState().setResearchReport(fixtureReport)
    render(<ResearchSourcesPanel />)
    await waitFor(() => expect(screen.getByTestId('research-source-open')).toBeTruthy())
    fireEvent.click(screen.getByTestId('research-source-open'))
    expect(useDaedalusStore.getState().researchPreviewSourceId).toBe('s1')
  })
})
