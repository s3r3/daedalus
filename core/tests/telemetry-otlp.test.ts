import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, test } from 'vitest';
import {
  flushTelemetry,
  otlpSpanExporter,
  otlpTracePayload,
  otlpTracesUrl,
  telemetryExporterFromEnv,
  withGenAiTelemetry,
  type GenAiSpan,
} from '../src/telemetry.ts';
import type { LLMProvider } from '../src/providers/llm/types.ts';

function span(overrides: Partial<GenAiSpan> = {}): GenAiSpan {
  return {
    name: 'chat test-model',
    trace_id: 'a'.repeat(32),
    span_id: 'b'.repeat(16),
    start_time: '2027-01-02T00:00:00.000Z',
    end_time: '2027-01-02T00:00:01.500Z',
    duration_ms: 1500,
    status: 'ok',
    attributes: {
      'gen_ai.operation.name': 'chat',
      'gen_ai.system': '9router',
      'gen_ai.request.model': 'test-model',
      'gen_ai.usage.input_tokens': 42,
      'gen_ai.usage.output_tokens': 7,
      'gen_ai.response.finish_reasons': 'stop',
    },
    ...overrides,
  };
}

type Captured = { url: string; headers: Record<string, string | string[] | undefined>; body: any };

let server: Server | undefined;
afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

async function stubCollector(): Promise<{ endpoint: string; captured: Captured[] }> {
  const captured: Captured[] = [];
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk as Buffer));
    req.on('end', () => {
      captured.push({
        url: req.url ?? '',
        headers: req.headers,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return { endpoint: `http://127.0.0.1:${port}`, captured };
}

describe('OTLP exporter (opt-in)', () => {
  test('payload is OTLP/HTTP JSON resourceSpans/scopeSpans with gen_ai attrs preserved', () => {
    const payload = otlpTracePayload([span()]) as any;
    const resourceSpan = payload.resourceSpans[0];
    expect(resourceSpan.resource.attributes).toContainEqual({
      key: 'service.name',
      value: { stringValue: 'daedalus' },
    });
    const scopeSpan = resourceSpan.scopeSpans[0];
    expect(scopeSpan.scope.name).toBe('daedalus.genai');
    const [s] = scopeSpan.spans;
    expect(s.traceId).toBe('a'.repeat(32));
    expect(s.spanId).toBe('b'.repeat(16));
    expect(s.name).toBe('chat test-model');
    expect(s.kind).toBe(3);
    expect(s.startTimeUnixNano).toBe(String(BigInt(Date.parse('2027-01-02T00:00:00.000Z')) * 1_000_000n));
    expect(s.endTimeUnixNano).toBe(String(BigInt(Date.parse('2027-01-02T00:00:01.500Z')) * 1_000_000n));
    expect(s.status.code).toBe(1);
    expect(s.attributes).toContainEqual({ key: 'gen_ai.system', value: { stringValue: '9router' } });
    expect(s.attributes).toContainEqual({ key: 'gen_ai.request.model', value: { stringValue: 'test-model' } });
    expect(s.attributes).toContainEqual({ key: 'gen_ai.usage.input_tokens', value: { intValue: '42' } });
    expect(s.attributes).toContainEqual({ key: 'gen_ai.usage.output_tokens', value: { intValue: '7' } });
    // No prompt/response content anywhere in the payload.
    expect(JSON.stringify(payload)).not.toContain('prompt');
  });

  test('error spans map to status code 2', () => {
    const payload = otlpTracePayload([span({ status: 'error' })]) as any;
    expect(payload.resourceSpans[0].scopeSpans[0].spans[0].status.code).toBe(2);
  });

  test('endpoint normalization: bare base gets /v1/traces, explicit path verbatim, junk rejected', () => {
    expect(otlpTracesUrl('http://localhost:4318')).toBe('http://localhost:4318/v1/traces');
    expect(otlpTracesUrl('http://localhost:4318/')).toBe('http://localhost:4318/v1/traces');
    expect(otlpTracesUrl('https://collector.example/v1/traces')).toBe('https://collector.example/v1/traces');
    expect(otlpTracesUrl('https://collector.example/custom')).toBe('https://collector.example/custom');
    expect(otlpTracesUrl('not a url')).toBeUndefined();
    expect(otlpTracesUrl('ftp://localhost:4318')).toBeUndefined();
    expect(otlpSpanExporter('not a url')).toBeUndefined();
  });

  test('spans batch until flush, then one POST to /v1/traces', async () => {
    const { endpoint, captured } = await stubCollector();
    const exporter = otlpSpanExporter(endpoint, { batchSize: 20, flushIntervalMs: 60_000 })!;
    exporter.export(span());
    exporter.export(span({ span_id: 'c'.repeat(16) }));
    expect(captured).toHaveLength(0); // still buffered
    await exporter.flush!();
    expect(captured).toHaveLength(1);
    expect(captured[0]!.url).toBe('/v1/traces');
    expect(captured[0]!.headers['content-type']).toContain('application/json');
    expect(captured[0]!.body.resourceSpans[0].scopeSpans[0].spans).toHaveLength(2);
  });

  test('full batch flushes immediately without explicit flush', async () => {
    const { endpoint, captured } = await stubCollector();
    const exporter = otlpSpanExporter(endpoint, { batchSize: 2, flushIntervalMs: 60_000 })!;
    exporter.export(span());
    exporter.export(span({ span_id: 'c'.repeat(16) }));
    await exporter.flush!(); // joins the in-flight send
    expect(captured).toHaveLength(1);
    expect(captured[0]!.body.resourceSpans[0].scopeSpans[0].spans).toHaveLength(2);
  });

  test('idle interval flushes a partial batch', async () => {
    const { endpoint, captured } = await stubCollector();
    const exporter = otlpSpanExporter(endpoint, { batchSize: 20, flushIntervalMs: 30 })!;
    exporter.export(span());
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(captured).toHaveLength(1);
  });

  test('dead collector: flush resolves, never throws, queue does not wedge', async () => {
    // Port 1 on loopback: connection refused.
    const exporter = otlpSpanExporter('http://127.0.0.1:1', { flushIntervalMs: 60_000, timeoutMs: 500 })!;
    exporter.export(span());
    await expect(exporter.flush!()).resolves.toBeUndefined();
    exporter.export(span());
    await expect(exporter.flush!()).resolves.toBeUndefined();
  });

  test('env parsing: otlp:<endpoint> on, headers parsed, junk/off stays off', async () => {
    const { endpoint, captured } = await stubCollector();
    const env = {
      DAEDALUS_TELEMETRY: `otlp:${endpoint}`,
      OTEL_EXPORTER_OTLP_HEADERS: 'x-api-key=test-key, x-tenant=acme',
    } as NodeJS.ProcessEnv;
    const exporter = telemetryExporterFromEnv(env);
    expect(exporter).toBeDefined();
    // Singleton: same env value returns the same queue.
    expect(telemetryExporterFromEnv(env)).toBe(exporter);
    exporter!.export(span());
    await flushTelemetry(env);
    expect(captured).toHaveLength(1);
    expect(captured[0]!.headers['x-api-key']).toBe('test-key');
    expect(captured[0]!.headers['x-tenant']).toBe('acme');

    expect(telemetryExporterFromEnv({} as NodeJS.ProcessEnv)).toBeUndefined();
    expect(telemetryExporterFromEnv({ DAEDALUS_TELEMETRY: 'off' } as NodeJS.ProcessEnv)).toBeUndefined();
    expect(telemetryExporterFromEnv({ DAEDALUS_TELEMETRY: 'otlp:' } as NodeJS.ProcessEnv)).toBeUndefined();
    expect(telemetryExporterFromEnv({ DAEDALUS_TELEMETRY: 'otlp:not-a-url' } as NodeJS.ProcessEnv)).toBeUndefined();
    expect(telemetryExporterFromEnv({ DAEDALUS_TELEMETRY: 'banana' } as NodeJS.ProcessEnv)).toBeUndefined();
    await expect(flushTelemetry({} as NodeJS.ProcessEnv)).resolves.toBeUndefined();
  });

  test('default OFF: provider returned untouched, no network', async () => {
    const provider = {
      name: 'stub',
      chat: async () => ({ content: 'hi' }),
      stream: async function* () { yield { content: 'hi' }; },
    } as unknown as LLMProvider;
    expect(withGenAiTelemetry(provider, { exporter: telemetryExporterFromEnv({} as NodeJS.ProcessEnv) })).toBe(provider);
  });

  test('wrapped provider emits a span that reaches the collector on flush', async () => {
    const { endpoint, captured } = await stubCollector();
    const env = { DAEDALUS_TELEMETRY: `otlp:${endpoint}` } as NodeJS.ProcessEnv;
    const provider = {
      name: '9router',
      chat: async () => ({
        content: 'secret answer text',
        finish_reason: 'stop',
        usage: { prompt_tokens: 11, completion_tokens: 3 },
      }),
      stream: async function* () { yield { content: 'x' }; },
    } as unknown as LLMProvider;
    const wrapped = withGenAiTelemetry(provider, {
      exporter: telemetryExporterFromEnv(env),
      model: 'test-model',
    });
    const response = await wrapped.chat([{ role: 'user', content: 'secret question text' }] as never, undefined, undefined);
    expect(response.content).toBe('secret answer text');
    await flushTelemetry(env);
    expect(captured).toHaveLength(1);
    const [s] = captured[0]!.body.resourceSpans[0].scopeSpans[0].spans;
    expect(s.attributes).toContainEqual({ key: 'gen_ai.usage.input_tokens', value: { intValue: '11' } });
    expect(JSON.stringify(captured[0]!.body)).not.toContain('secret');
  });
});
