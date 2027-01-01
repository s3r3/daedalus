import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { telemetryExporterFromEnv, withGenAiTelemetry, type GenAiSpan } from '../src/telemetry.ts';
import type { LLMProvider } from '../src/providers/llm/types.ts';

const fakeProvider: LLMProvider = {
  name: 'fake-system',
  async chat() {
    return {
      message: { role: 'assistant', content: 'hi' },
      usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
      finish_reason: 'stop',
    };
  },
  async *stream() {
    yield { type: 'text', text: 'hi' } as never;
  },
};

describe('GenAI telemetry (Fase 4.4)', () => {
  test('disabled by default: provider untouched, no exporter from empty env', async () => {
    expect(telemetryExporterFromEnv({})).toBeUndefined();
    expect(telemetryExporterFromEnv({ DAEDALUS_TELEMETRY: 'off' })).toBeUndefined();
    expect(telemetryExporterFromEnv({ DAEDALUS_TELEMETRY: 'https://evil.example/otlp' })).toBeUndefined();
    const wrapped = withGenAiTelemetry(fakeProvider, { exporter: undefined, model: 'm1' });
    expect(wrapped).toBe(fakeProvider);
  });

  test('enabled: one span per chat with GenAI semconv attributes, no content', async () => {
    const spans: GenAiSpan[] = [];
    const wrapped = withGenAiTelemetry(fakeProvider, {
      exporter: { export: (span) => spans.push(span) },
      model: 'm1',
    });
    await wrapped.chat([{ role: 'user', content: 'secret prompt text' }], []);
    expect(spans).toHaveLength(1);
    const span = spans[0]!;
    expect(span.name).toBe('chat m1');
    expect(span.status).toBe('ok');
    expect(span.attributes).toMatchObject({
      'gen_ai.operation.name': 'chat',
      'gen_ai.system': 'fake-system',
      'gen_ai.request.model': 'm1',
      'gen_ai.usage.input_tokens': 11,
      'gen_ai.usage.output_tokens': 7,
      'gen_ai.response.finish_reasons': 'stop',
    });
    expect(JSON.stringify(span)).not.toContain('secret prompt text');
  });

  test('file exporter writes JSON lines locally; error path emits error span', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dae-telemetry-'));
    try {
      const file = join(dir, 'spans.jsonl');
      const exporter = telemetryExporterFromEnv({ DAEDALUS_TELEMETRY: `file:${file}` });
      expect(exporter).toBeDefined();
      const failing: LLMProvider = {
        name: 'fake-system',
        async chat() { throw new Error('boom'); },
        async *stream() { /* none */ },
      };
      const wrapped = withGenAiTelemetry(failing, { exporter, model: 'm1' });
      await expect(wrapped.chat([], [])).rejects.toThrow('boom');
      expect(existsSync(file)).toBe(true);
      const span = JSON.parse(readFileSync(file, 'utf8').trim()) as GenAiSpan;
      expect(span.status).toBe('error');
      expect(span.attributes['error.type']).toBe('Error');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
