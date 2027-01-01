import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { LLMProvider } from './providers/llm/types.ts';

/**
 * OpenTelemetry GenAI spans, opt-in only (Fase 4.4).
 *
 * Default OFF: no spans, no file, no network, no phone-home — ever.
 * Enable explicitly:
 *   DAEDALUS_TELEMETRY=console        spans as JSON lines on stderr
 *   DAEDALUS_TELEMETRY=file:<path>    spans appended as JSON lines
 *
 * Why hand-rolled instead of @opentelemetry/*: the API+SDK+exporter
 * tree is heavy for an opt-in local feature, and the only exporter we
 * ship is local. The span shape and attribute names follow the OTel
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

/** Parse DAEDALUS_TELEMETRY. Anything unrecognized = off (fail closed). */
export function telemetryExporterFromEnv(env: NodeJS.ProcessEnv = process.env): SpanExporter | undefined {
  const raw = env.DAEDALUS_TELEMETRY?.trim();
  if (!raw || raw === 'off' || raw === '0' || raw === 'false') return undefined;
  if (raw === 'console') return consoleSpanExporter;
  if (raw.startsWith('file:') && raw.length > 'file:'.length) return fileSpanExporter(raw.slice('file:'.length));
  return undefined;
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
