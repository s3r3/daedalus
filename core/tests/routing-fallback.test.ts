import { describe, expect, test } from 'vitest';
import {
  FallbackChainProvider,
  LLMContentPolicyError,
  LLMRateLimitError,
  ModelPoolProvider,
  classifyTaskComplexity,
  loadSettings,
  parseFallbackChain,
  parseRoutingRules,
  preferredTierForRoute,
  type ChatResponse,
  type FallbackSwitch,
  type LLMProvider,
} from '../src/index.ts';

function response(content: string): ChatResponse {
  return { message: { role: 'assistant', content } };
}

function fakeProvider(name: string, chat: () => Promise<ChatResponse>): LLMProvider {
  return {
    name,
    chat,
    async *stream() {
      const result = await chat();
      yield { type: 'delta', content: String(result.message.content) };
    },
  };
}

describe('Fase 3.1 complexity classification + routing rules', () => {
  test('classifies simple vs complex goals deterministically', () => {
    expect(classifyTaskComplexity('apa itu closure?')).toBe('simple');
    expect(classifyTaskComplexity('fix typo di README')).toBe('simple');
    expect(classifyTaskComplexity('Refactor arsitektur dan migrasi skema database seluruh modul keamanan')).toBe('complex');
    expect(classifyTaskComplexity('tambah endpoint login dengan validasi input, hashing password, dan unit test untuk kasus gagal')).toBe('standard');
    expect(classifyTaskComplexity('cek file ini', { attachments: 3 })).toBe('standard');
  });

  test('user rules win over complexity defaults; first full match wins', () => {
    const rules = parseRoutingRules('[{"taskType":"research","tier":"strong"},{"complexity":"simple","tier":"balanced"}]');
    expect(preferredTierForRoute({ taskType: 'research', complexity: 'simple' }, rules)).toBe('strong');
    expect(preferredTierForRoute({ taskType: 'coding', complexity: 'simple' }, rules)).toBe('balanced');
    expect(preferredTierForRoute({ complexity: 'complex' })).toBe('strong');
    expect(preferredTierForRoute({ complexity: 'simple' })).toBe('fast');
    expect(preferredTierForRoute({ complexity: 'standard' })).toBeUndefined();
    expect(() => parseRoutingRules('[{"tier":"huge"}]')).toThrow(/tier/);
    expect(() => parseRoutingRules('bukan json')).toThrow(/not JSON/);
  });

  test('pool routes complex work to strong and simple work to fast', async () => {
    const calls: string[] = [];
    const pool = new ModelPoolProvider({
      models: ['fast-model', 'strong-model'],
      tiers: { 'fast-model': 'fast', 'strong-model': 'strong' },
      createProvider: (model) => fakeProvider(model, async () => {
        calls.push(model);
        return response(`done:${model}`);
      }),
    });
    await pool.chat([{ role: 'user', content: 'x' }], undefined, { complexity: 'complex', taskType: 'coding' });
    await pool.chat([{ role: 'user', content: 'x' }], undefined, { complexity: 'simple', taskType: 'coding' });
    expect(calls).toEqual(['strong-model', 'fast-model']);
  });

  test('settings parse fallback chain + routing rules from env', () => {
    const settings = loadSettings({
      DAEDALUS_FALLBACK_CHAIN: 'backup:llama3:8b, second',
      DAEDALUS_ROUTING_RULES: '[{"taskType":"slide","tier":"fast"}]',
    });
    expect(settings.llm.fallbackChain).toEqual([
      { providerId: 'backup', model: 'llama3:8b' },
      { providerId: 'second' },
    ]);
    expect(settings.llm.routingRules).toEqual([{ taskType: 'slide', tier: 'fast' }]);
    expect(parseFallbackChain('')).toEqual([]);
    expect(() => parseFallbackChain(':model')).toThrow(/Invalid/);
  });
});

describe('Fase 3.1 cross-provider fallback chain', () => {
  test('primary 429 fails over to the next provider and records the switch', async () => {
    const switches: FallbackSwitch[] = [];
    const chain = new FallbackChainProvider({
      entries: [
        { label: 'primary', provider: fakeProvider('a', async () => { throw new LLMRateLimitError('provider rate limited'); }) },
        { label: 'backup:model-b', provider: fakeProvider('b', async () => response('done:from backup')) },
      ],
      onSwitch: (event) => { switches.push(event); },
    });
    await expect(chain.chat([{ role: 'user', content: 'hi' }])).resolves.toMatchObject({
      message: { content: 'done:from backup' },
    });
    expect(chain.lastAttemptedLabels).toEqual(['primary', 'backup:model-b']);
    expect(switches).toEqual([
      expect.objectContaining({ from: 'primary', to: 'backup:model-b', reason: 'rate_limit', attempt: 1 }),
    ]);
  });

  test('content-policy refusal never fails over', async () => {
    let backupCalled = false;
    const chain = new FallbackChainProvider({
      entries: [
        { label: 'primary', provider: fakeProvider('a', async () => { throw new LLMContentPolicyError('refused'); }) },
        { label: 'backup', provider: fakeProvider('b', async () => { backupCalled = true; return response('no'); }) },
      ],
    });
    await expect(chain.chat([{ role: 'user', content: 'hi' }])).rejects.toThrow(/refused/);
    expect(backupCalled).toBe(false);
  });

  test('stream fails over only before the first chunk', async () => {
    const chain = new FallbackChainProvider({
      entries: [
        {
          label: 'primary',
          provider: {
            name: 'a',
            chat: async () => response('x'),
            async *stream() { throw new LLMRateLimitError('provider rate limited'); },
          },
        },
        { label: 'backup', provider: fakeProvider('b', async () => response('streamed from backup')) },
      ],
    });
    const chunks: string[] = [];
    for await (const chunk of chain.stream([{ role: 'user', content: 'hi' }])) {
      if (chunk.type === 'delta') chunks.push(chunk.content);
    }
    expect(chunks).toEqual(['streamed from backup']);
  });

  test('serving model is attributable after failover (Fase 3.2 cost)', async () => {
    // Live-found 2027-01-01: the chain exposed only labels, so
    // MODEL_REQUEST_FINISHED carried no model and cost reported
    // "BELUM ADA: provider tidak melaporkan usage" despite real usage.
    const chain = new FallbackChainProvider({
      entries: [
        { label: 'primary', model: 'model-a', provider: fakeProvider('a', async () => { throw new LLMRateLimitError('provider rate limited'); }) },
        { label: 'backup:model-b', model: 'model-b', provider: fakeProvider('b', async () => response('ok')) },
      ],
    });
    await chain.chat([{ role: 'user', content: 'hi' }]);
    expect(chain.lastAttemptedModels).toEqual(['model-a', 'model-b']);
    expect(chain.lastAttemptedModel).toBe('model-b');
    expect(chain.model).toBe('model-b');
    // Cooldown call: only the fallback is attempted and attributed.
    await chain.chat([{ role: 'user', content: 'again' }]);
    expect(chain.lastAttemptedModels).toEqual(['model-b']);
  });

  test('model resolves from the provider when the entry does not name one', async () => {
    const inner = { ...fakeProvider('b', async () => response('ok')), model: 'model-from-provider' };
    const chain = new FallbackChainProvider({
      entries: [
        { label: 'primary', provider: fakeProvider('a', async () => { throw new LLMRateLimitError('provider rate limited'); }) },
        { label: 'backup', provider: inner },
      ],
    });
    await chain.chat([{ role: 'user', content: 'hi' }]);
    expect(chain.lastAttemptedModel).toBe('model-from-provider');
  });

  test('cooldown skips a just-failed provider on the next call', async () => {
    let primaryCalls = 0;
    const chain = new FallbackChainProvider({
      entries: [
        { label: 'primary', provider: fakeProvider('a', async () => { primaryCalls++; throw new LLMRateLimitError('provider rate limited'); }) },
        { label: 'backup', provider: fakeProvider('b', async () => response('ok')) },
      ],
    });
    await chain.chat([{ role: 'user', content: '1' }]);
    await chain.chat([{ role: 'user', content: '2' }]);
    expect(primaryCalls).toBe(1);
    expect(chain.lastAttemptedLabels).toEqual(['backup']);
  });
});
