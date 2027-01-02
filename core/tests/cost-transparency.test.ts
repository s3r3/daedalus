import { describe, expect, test } from 'vitest';
import {
  estimateCost,
  formatCostEstimate,
  loadSettings,
  normalizeModelPrices,
  parseModelPrices,
} from '../src/index.ts';

const usage = { prompt_tokens: 1_000_000, completion_tokens: 500_000, total_tokens: 1_500_000 };

describe('Fase 3.2 cost transparency', () => {
  test('unknown (NOT AVAILABLE) when no price is configured — never invented', () => {
    const cost = estimateCost([{ model: 'model-a', usage }], {});
    expect(cost.status).toBe('unknown');
    if (cost.status === 'unknown') {
      expect(cost.reason).toContain('NOT AVAILABLE');
      expect(cost.unpricedModels).toEqual(['model-a']);
    }
    expect(formatCostEstimate(cost)).toContain('NOT AVAILABLE');
  });

  test('estimates from the user price table per model', () => {
    const prices = parseModelPrices('{"model-a":{"inputPer1M":2,"outputPer1M":10,"currency":"USD"}}');
    const cost = estimateCost([{ model: 'model-a', usage }], prices);
    // 1M in * 2 + 0.5M out * 10 = 7
    expect(cost).toMatchObject({ status: 'estimated', amount: 7, currency: 'USD' });
  });

  test('mixed currencies and unattributed usage stay unknown', () => {
    const prices = parseModelPrices('{"a":{"inputPer1M":1,"outputPer1M":1,"currency":"USD"},"b":{"inputPer1M":1,"outputPer1M":1,"currency":"IDR"}}');
    expect(estimateCost([{ model: 'a', usage }, { model: 'b', usage }], prices).status).toBe('unknown');
    expect(estimateCost([{ usage }], prices).status).toBe('unknown');
    expect(estimateCost([], prices).status).toBe('unknown');
  });

  test('settings parse DAEDALUS_MODEL_PRICES; invalid fails fast; stored config is lenient', () => {
    const settings = loadSettings({ DAEDALUS_MODEL_PRICES: '{"m":{"inputPer1M":1,"outputPer1M":2}}' });
    expect(settings.llm.modelPrices).toEqual({ m: { inputPer1M: 1, outputPer1M: 2, currency: 'USD' } });
    expect(() => parseModelPrices('{"m":{"inputPer1M":-1,"outputPer1M":2}}')).toThrow(/non-negative/);
    expect(normalizeModelPrices({ m: { inputPer1M: 'x' }, ok: { inputPer1M: 1, outputPer1M: 1 } }))
      .toEqual({ ok: { inputPer1M: 1, outputPer1M: 1, currency: 'USD' } });
  });
});
