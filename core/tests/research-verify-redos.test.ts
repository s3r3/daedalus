import { describe, expect, test } from 'vitest';
import { runVerifyGate, type EvidenceEntry } from '../src/research/verify.ts';
import type { ResearchReport } from '../src/research/types.ts';

/**
 * CodeQL js/polynomial-redos (#90): the number-token cleanup used
 * /[.,;:]+$/, which backtracks quadratically on tokens like
 * "1,,,,... %". It is now a linear end-scan (trimChars). Note the older
 * suite at src/research/verify.test.ts is outside core's vitest include
 * (tests/**), so this regression lives here where CI actually runs it.
 */
function reportWithClaim(text: string): ResearchReport {
  return {
    reportId: 'r1',
    question: 'Apa itu Sinta?',
    language: 'id',
    sections: [{ id: 'sec1', title: 'Gambaran', claimIds: ['c1'] }],
    claims: [{
      id: 'c1',
      text,
      sourceIds: ['s1'],
      excerpts: ['Sinta memeringkat jurnal dari 1 sampai 6'],
      confidence: 'moderate',
      status: 'verified',
    }],
    sources: [{
      id: 's1', url: 'https://example.com/a', title: 'A',
      fetchedAt: '2026-10-12T00:00:00.000Z',
      credibility: { tier: 'web', verified: false },
    }],
    conflicts: [],
    limitations: ['Terbatas.'],
    summary: 'Ringkasan.',
    bibliography: { apa: [], ieee: [] },
    budget: { queriesUsed: 2, sourcesFetched: 1 },
    verification: { claimsVerified: 0, claimsDropped: 0, gatePassed: false },
  };
}

function evidence(): Map<string, EvidenceEntry> {
  return new Map([['s1', {
    sourceId: 's1',
    url: 'https://example.com/a',
    status: 200,
    content: 'Portal resmi: Sinta memeringkat jurnal dari 1 sampai 6 menurut Kemdikbud.',
  }]]);
}

describe('runVerifyGate number-token cleanup (CodeQL #90)', () => {
  test('evil repeated-comma token stays linear and is dropped as uncovered', () => {
    const report = reportWithClaim(`Sinta memeringkat jurnal 1${','.repeat(100_000)} % dari 1 sampai 6.`);
    const started = performance.now();
    const r = runVerifyGate({ report, evidence: evidence(), budget: { maxQueries: 12, maxSources: 30 } });
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(r.claimsDropped).toBe(1);
  });

  test('trailing sentence punctuation is still stripped from number tokens', () => {
    const report = reportWithClaim('Sinta memeringkat jurnal dari 1 sampai 6, menurut Kemdikbud.');
    const r = runVerifyGate({ report, evidence: evidence(), budget: { maxQueries: 12, maxSources: 30 } });
    expect(r.ok).toBe(true);
    expect(r.claimsVerified).toBe(1);
  });
});
