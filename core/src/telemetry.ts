import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { LLMProvider } from './providers/llm/types.ts';

/**
 * OpenTelemetry GenAI spans, opt-in only (Fase 4.4).
 *
 * Default OFF: no spans, no file, no network, no phone-home — ever.
 * Enable explicitly:
 *   DAEDALUS_TELEMETRY=console          spans as JSON lines on stderr
 *   DAEDALUS_TELEMETRY=file:<path>      spans appended as JSON lines
 *   DAEDALUS_TELEMETRY=otlp:<endpoint>  OTLP/HTTP JSON trace export to
 *                                       <endpoint> (a bare base URL gets
 *                                       /v1/traces appended), batched and
 *                                       flushed at task end. Optional auth
 *                                       headers via the standard
 *                                       OTEL_EXPORTER_OTLP_HEADERS env
 *                                       ("k=v,k2=v2").
 *
 * Why hand-rolled instead of @opentelemetry/*: the API+SDK+exporter
 * tree is heavy for an opt-in feature. The span shape and attribute names follow the OTel
 * GenAI semantic conventions (gen_ai.*), and `SpanExporter` mirrors
 * the OTel exporter seam, so wiring a real OTel SDK later is an
 * adapter, not a rewrite. Prompt/response CONTENT is never recorded —
 * only counts, model, and timing.
 */

export type GenAiSpan = {
  name: string;
  trace_id: string;
  span_id: string;
  start_time: string;
  end_time: string;
  duration_ms: number;
  status: 'ok' | 'error';
  attributes: Record<string, string | number | boolean>;
};

export interface SpanExporter {
  export(span: GenAiSpan): void;
  /** Deliver anything buffered. Must never throw. */
  flush?(): Promise<void>;
}

export const consoleSpanExporter: SpanExporter = {
  export(span) {
    process.stderr.write(`${JSON.stringify(span)}\n`);
  },
};

export function fileSpanExporter(path: string): SpanExporter {
  return {
    export(span) {
      mkdirSync(dirname(path), { recursive: true });
      appendFileSync(path, `${JSON.stringify(span)}\n`, 'utf8');
    },
  };
}

/* ------------------------------------------------------------------ */
/* OTLP/HTTP JSON exporter (opt-in: DAEDALUS_TELEMETRY=otlp:<endpoint>) */
/* ------------------------------------------------------------------ */

export type OtlpExporterOptions = {
  /** Spans per POST before an immediate flush. Default 20. */
  batchSize?: number;
  /** Idle delay before a partial batch is sent. Default 2000ms. */
  flushIntervalMs?: number;
  /** Per-POST timeout. Default 3000ms — telemetry never stalls a task. */
  timeoutMs?: number;
  /** Extra headers (e.g. collector auth). Never logged. */
  headers?: Record<string, string>;
  /** Injectable for tests. */
  fetchImpl?: typeof fetch;
};

type OtlpAttribute = {
  key: string;
  value: { boolValue: boolean } | { intValue: string } | { doubleValue: number } | { stringValue: string };
};

function otlpAttributes(attrs: Record<string, string | number | boolean>): OtlpAttribute[] {
  return Object.entries(attrs).map(([key, value]) => ({
    key,
    value: typeof value === 'boolean'
      ? { boolValue: value }
      : typeof value === 'number'
        ? (Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value })
        : { stringValue: value },
  }));
}

function unixNano(iso: string): string {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? '0' : String(BigInt(ms) * 1_000_000n);
}

/** GenAiSpan -> OTLP/HTTP JSON ExportTraceServiceRequest body. */
export function otlpTracePayload(spans: GenAiSpan[]): Record<string, unknown> {
  return {
    resourceSpans: [{
      resource: {
        attributes: otlpAttributes({
          'service.name': 'daedalus',
          'telemetry.sdk.name': 'daedalus-handrolled',
          'telemetry.sdk.language': 'nodejs',
        }),
      },
      scopeSpans: [{
        scope: { name: 'daedalus.genai' },
        spans: spans.map((span) => ({
          traceId: span.trace_id,
          spanId: span.span_id,
          name: span.name,
          kind: 3, // SPAN_KIND_CLIENT — a call out to a model provider
          startTimeUnixNano: unixNano(span.start_time),
          endTimeUnixNano: unixNano(span.end_time),
          attributes: otlpAttributes(span.attributes),
          status: { code: span.status === 'error' ? 2 : 1 }, // ERROR / OK
        })),
      }],
    }],
  };
}

/**
 * Normalize an OTLP endpoint: a bare base URL (no path, or "/") gets the
 * standard /v1/traces suffix; an explicit path is used verbatim.
 * Returns undefined for anything that is not an http(s) URL (fail closed).
 */
export function otlpTracesUrl(endpoint: string): string | undefined {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
  if (url.pathname === '' || url.pathname === '/') url.pathname = '/v1/traces';
  return url.toString();
}

/**
 * Batched OTLP/HTTP JSON exporter. Spans queue in memory and are POSTed
 * when the batch fills, after a short idle interval, or on flush()
 * (task end). Every failure — DNS, refused, timeout, non-2xx — drops
 * the batch silently: telemetry must never break or stall a task, and
 * a dead collector must not accumulate an unbounded queue.
 */
export function otlpSpanExporter(endpoint: string, options: OtlpExporterOptions = {}): SpanExporter | undefined {
  const url = otlpTracesUrl(endpoint);
  if (!url) return undefined;
  const batchSize = Math.max(1, options.batchSize ?? 20);
  const flushIntervalMs = Math.max(0, options.flushIntervalMs ?? 2_000);
  const timeoutMs = Math.max(1, options.timeoutMs ?? 3_000);
  const fetchImpl = options.fetchImpl ?? fetch;
  const headers = { 'content-type': 'application/json', ...(options.headers ?? {}) };

  let queue: GenAiSpan[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<void> = Promise.resolve();

  const send = async (spans: GenAiSpan[]): Promise<void> => {
    try {
      await fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(otlpTracePayload(spans)),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      /* collector unreachable/slow: drop the batch, never surface */
    }
  };

  const flush = (): Promise<void> => {
    if (timer) { clearTimeout(timer); timer = undefined; }
    if (queue.length === 0) return inFlight;
    const spans = queue;
    queue = [];
    inFlight = inFlight.then(() => send(spans));
    return inFlight;
  };

  return {
    export(span) {
      queue.push(span);
      if (queue.length >= batchSize) {
        void flush();
      } else if (!timer && flushIntervalMs > 0) {
        timer = setTimeout(() => { timer = undefined; void flush(); }, flushIntervalMs);
        timer.unref?.();
      }
    },
    flush,
  };
}

/** Parse OTEL_EXPORTER_OTLP_HEADERS ("k=v,k2=v2"); malformed pairs skipped. */
function otlpHeadersFromEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const pair of (env.OTEL_EXPORTER_OTLP_HEADERS ?? '').split(',')) {
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    headers[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
  }
  return headers;
}

/**
 * The active exporter is a process-wide singleton per env value: the
 * runtime asks for an exporter per provider construction, but batching
 * and task-end flush only work if every span lands in the same queue.
 */
let cachedExporter: { key: string; exporter: SpanExporter | undefined } | undefined;

/** Parse DAEDALUS_TELEMETRY. Anything unrecognized = off (fail closed). */
export function telemetryExporterFromEnv(env: NodeJS.ProcessEnv = process.env): SpanExporter | undefined {
  const raw = env.DAEDALUS_TELEMETRY?.trim();
  if (!raw || raw === 'off' || raw === '0' || raw === 'false') return undefined;
  if (raw === 'console') return consoleSpanExporter;
  const key = `${raw}\n${env.OTEL_EXPORTER_OTLP_HEADERS ?? ''}`;
  if (cachedExporter?.key === key) return cachedExporter.exporter;
  let exporter: SpanExporter | undefined;
  if (raw.startsWith('file:') && raw.length > 'file:'.length) {
    exporter = fileSpanExporter(raw.slice('file:'.length));
  } else if (raw.startsWith('otlp:') && raw.length > 'otlp:'.length) {
    exporter = otlpSpanExporter(raw.slice('otlp:'.length), { headers: otlpHeadersFromEnv(env) });
  }
  cachedExporter = { key, exporter };
  return exporter;
}

/**
 * Flush buffered telemetry (task end). No-op when telemetry is off or
 * the exporter is unbuffered; never throws, bounded by the exporter's
 * own POST timeout.
 */
export async function flushTelemetry(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  try {
    await telemetryExporterFromEnv(env)?.flush?.();
  } catch {
    /* telemetry must never break a task */
  }
}

function hex(bytes: number): string {
  return randomBytes(bytes).toString('hex');
}

/**
 * Wrap a provider so each chat/stream call emits one GenAI span.
 * With no exporter the provider is returned untouched (zero overhead,
 * zero behavior change) — that is the default path.
 */
export function withGenAiTelemetry(
  provider: LLMProvider,
  options: { exporter?: SpanExporter; model?: string; system?: string } = {},
): LLMProvider {
  const exporter = options.exporter;
  if (!exporter) return provider;
  const system = options.system ?? provider.name;

  const emit = (started: number, startIso: string, attrs: Record<string, string | number | boolean>, status: 'ok' | 'error'): void => {
    try {
      exporter.export({
        name: `chat ${options.model ?? 'unknown'}`,
        trace_id: hex(16),
        span_id: hex(8),
        start_time: startIso,
        end_time: new Date().toISOString(),
        duration_ms: Date.now() - started,
        status,
        attributes: {
          'gen_ai.operation.name': 'chat',
          'gen_ai.system': system,
          ...(options.model ? { 'gen_ai.request.model': options.model } : {}),
          ...attrs,
        },
      });
    } catch {
      /* telemetry must never break a model call */
    }
  };

  return {
    name: provider.name,
    async chat(messages, tools, chatOptions) {
      const started = Date.now();
      const startIso = new Date(started).toISOString();
      try {
        const response = await provider.chat(messages, tools, chatOptions);
        emit(started, startIso, {
          ...(response.usage ? {
            'gen_ai.usage.input_tokens': response.usage.prompt_tokens,
            'gen_ai.usage.output_tokens': response.usage.completion_tokens,
          } : {}),
          ...(response.finish_reason ? { 'gen_ai.response.finish_reasons': response.finish_reason } : {}),
          'daedalus.messages.count': messages.length,
          'daedalus.tools.count': tools?.length ?? 0,
        }, 'ok');
        return response;
      } catch (error) {
        emit(started, startIso, { 'error.type': error instanceof Error ? error.name : 'unknown' }, 'error');
        throw error;
      }
    },
    async *stream(messages, tools, chatOptions) {
      const started = Date.now();
      const startIso = new Date(started).toISOString();
      let chunks = 0;
      try {
        for await (const chunk of provider.stream(messages, tools, chatOptions)) {
          chunks += 1;
          yield chunk;
        }
        emit(started, startIso, {
          'daedalus.stream.chunks': chunks,
          'daedalus.messages.count': messages.length,
        }, 'ok');
      } catch (error) {
        emit(started, startIso, { 'error.type': error instanceof Error ? error.name : 'unknown', 'daedalus.stream.chunks': chunks }, 'error');
        throw error;
      }
    },
  };
}
