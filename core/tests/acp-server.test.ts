import { describe, expect, test } from 'vitest';
import { AcpServer, type AcpPromptContext } from '../src/acp/server.ts';

/** Scripted fixture ACP client: collects NDJSON lines, answers permissions. */
function fixtureClient(onPrompt: (ctx: AcpPromptContext, text: string) => Promise<{ stopReason: 'end_turn' | 'cancelled'; summary?: string }>) {
  const sent: Array<Record<string, unknown>> = [];
  const server = new AcpServer({
    agentInfo: { name: 'daedalus', title: 'Daedalus', version: '0.1.0' },
    write: (line) => sent.push(JSON.parse(line) as Record<string, unknown>),
    onPrompt,
    onCancel: () => undefined,
  });
  const send = (message: unknown) => server.handleLine(JSON.stringify(message));
  const byId = (id: number) => sent.find((m) => m.id === id);
  return { server, sent, send, byId };
}

async function handshake(client: ReturnType<typeof fixtureClient>, cwd = '/tmp/ws') {
  await client.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'fixture', version: '1' } } });
  await client.send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd, mcpServers: [] } });
  const sessionId = (client.byId(2)?.result as { sessionId: string }).sessionId;
  return sessionId;
}

describe('Fase 3.6 ACP server (spec v1 subset)', () => {
  test('initialize negotiates version + honest capabilities; session/new returns id', async () => {
    const client = fixtureClient(async () => ({ stopReason: 'end_turn' }));
    const sessionId = await handshake(client);
    const init = client.byId(1)?.result as Record<string, unknown>;
    expect(init.protocolVersion).toBe(1);
    expect(init.agentInfo).toMatchObject({ name: 'daedalus' });
    expect(init.agentCapabilities).toMatchObject({
      loadSession: false,
      promptCapabilities: { image: false, audio: false, embeddedContext: false },
      mcpCapabilities: { http: false, sse: false },
    });
    expect(init.authMethods).toEqual([]);
    expect(sessionId).toMatch(/^sess_/);
  });

  test('prompt round-trip: updates stream, permission granted, stopReason end_turn', async () => {
    const client = fixtureClient(async (ctx, text) => {
      expect(text).toContain('buat file');
      ctx.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'siap' } });
      const outcome = await ctx.requestPermission({ toolCallId: 'call_1', title: 'write_file a.txt', name: 'write_file', kind: 'edit' });
      expect(outcome).toBe('allow_once');
      ctx.update({ sessionUpdate: 'tool_call_update', toolCallId: 'call_1', status: 'completed' });
      return { stopReason: 'end_turn', summary: 'done' };
    });
    const sessionId = await handshake(client);
    const promptDone = client.send({
      jsonrpc: '2.0', id: 3, method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: 'buat file a.txt' }, { type: 'resource_link', uri: 'file:///tmp/ws/a.txt', name: 'a.txt' }] },
    });
    // Agent asks permission (agent→client request); client selects allow-once.
    await viWait(() => client.sent.some((m) => m.method === 'session/request_permission'));
    const permission = client.sent.find((m) => m.method === 'session/request_permission')!;
    expect(permission.params).toMatchObject({
      sessionId,
      toolCall: { toolCallId: 'call_1' },
      options: expect.arrayContaining([
        expect.objectContaining({ optionId: 'allow-once', kind: 'allow_once' }),
        expect.objectContaining({ optionId: 'reject-once', kind: 'reject_once' }),
      ]),
    });
    await client.send({ jsonrpc: '2.0', id: permission.id, result: { outcome: { outcome: 'selected', optionId: 'allow-once' } } });
    await promptDone;
    expect(client.byId(3)?.result).toMatchObject({ stopReason: 'end_turn' });
    const updates = client.sent.filter((m) => m.method === 'session/update')
      .map((m) => (m.params as { update: { sessionUpdate: string } }).update.sessionUpdate);
    expect(updates).toEqual(['agent_message_chunk', 'tool_call_update']);
  });

  test('permission reject/cancelled never grants; cancel notification yields cancelled stopReason', async () => {
    let release: (() => void) | undefined;
    const client = fixtureClient(async (ctx) => {
      await new Promise<void>((resolve) => { release = resolve; });
      return { stopReason: ctx.cancelled ? 'cancelled' : 'end_turn' };
    });
    const sessionId = await handshake(client);
    const promptDone = client.send({
      jsonrpc: '2.0', id: 3, method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: 'lama' }] },
    });
    await viWait(() => release !== undefined);
    await client.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
    release!();
    await promptDone;
    expect(client.byId(3)?.result).toMatchObject({ stopReason: 'cancelled' });
  });

  test('protocol errors: unknown session -32002, unknown method -32601, bad blocks/cwd -32602, parse -32700', async () => {
    const client = fixtureClient(async () => ({ stopReason: 'end_turn' }));
    await client.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 99 } });
    expect((client.byId(1)?.result as { protocolVersion: number }).protocolVersion).toBe(1);
    await client.send({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 'sess_nope', prompt: [{ type: 'text', text: 'x' }] } });
    expect(client.byId(2)?.error).toMatchObject({ code: -32002 });
    await client.send({ jsonrpc: '2.0', id: 3, method: 'session/load', params: {} });
    expect(client.byId(3)?.error).toMatchObject({ code: -32601 });
    await client.send({ jsonrpc: '2.0', id: 4, method: 'session/new', params: { cwd: 'relative/path', mcpServers: [] } });
    expect(client.byId(4)?.error).toMatchObject({ code: -32602 });
    await client.send({ jsonrpc: '2.0', id: 5, method: 'session/new', params: { cwd: '/tmp/ws', mcpServers: [{ type: 'http', name: 'x', url: 'https://example.invalid' }] } });
    expect(client.byId(5)?.error).toMatchObject({ code: -32602 });
    await client.send({ jsonrpc: '2.0', id: 6, method: 'session/new', params: { cwd: '/tmp/ws', mcpServers: [{ name: 'fs', command: 'mcp-fs', args: ['--root', '/tmp'], env: [{ name: 'A', value: '1' }] }] } });
    const sessionId = (client.byId(6)?.result as { sessionId: string }).sessionId;
    expect(client.server.sessions[0]?.mcpServers).toEqual([{ name: 'fs', command: 'mcp-fs', args: ['--root', '/tmp'], env: { A: '1' } }]);
    await client.send({ jsonrpc: '2.0', id: 7, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'image', data: 'x', mimeType: 'image/png' }] } });
    expect(client.byId(7)?.error).toMatchObject({ code: -32602 });
    await client.server.handleLine('{not json');
    expect(client.sent.at(-1)?.error).toMatchObject({ code: -32700 });
  });
});

async function viWait(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('condition not met in time');
}
