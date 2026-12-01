import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectorDelegationService } from '../src/services/connectorDelegation.js';
import { connectorDelegationGuard } from '../src/routes/connectorDelegation.js';
import { createDelegatedConnector } from '../../mcp-server/src/delegated.js';

const mocks = vi.hoisted(() => ({ run: vi.fn(), effect: vi.fn() }));
vi.mock('../src/db.js', () => ({ getDriver: () => ({ session: () => ({ run: mocks.run, close: async () => {} }) }) }));
vi.mock('../src/websocket/chatHandler.js', () => ({ broadcastMessageToParticipants: mocks.effect,
  fanoutPushForMessage: async () => mocks.effect(), joinUserSocketsToConversation: vi.fn(),
  leaveUserSocketsFromConversation: vi.fn(), isUserOnline: vi.fn() }));
vi.mock('../src/services/linkPreview.js', () => ({ processLinkPreviews: mocks.effect, loadPreviewsForMessages: vi.fn() }));
vi.mock('../src/services/extractThoughtsFromMessage.js', () => ({ createThoughtsFromMessageTags: async () => mocks.effect() }));
vi.mock('../src/services/assistantTrigger.js', () => ({ maybeTriggerAssistant: mocks.effect }));
vi.mock('../src/services/secretary.js', () => ({ maybeTriggerSecretary: mocks.effect }));
vi.mock('../src/services/webhookDispatch.js', () => ({ dispatchMessageEvent: mocks.effect }));
vi.mock('../src/services/embeddings.js', () => ({ embedAndStoreMessage: async () => mocks.effect(),
  semanticSearchMessages: vi.fn(), embeddingsEnabled: vi.fn() }));
import chatRoutes from '../src/routes/chat.js';

const callback = 'https://fixture.example.test/callback';
const verifier = 'A'.repeat(43);
const record = (values: Record<string, unknown>) => ({ get: (key: string) => values[key] });
// The owner's send-as policy lookup (services/agentSendAs) is a read keyed by ownerId; count the rest.
const routeQueries = () => mocks.run.mock.calls.filter(([, params]) => !params?.ownerId);

describe('real delegated send route', () => {
  const messages = new Map<string, Record<string, unknown>>();
  const conversations = new Map<string, Record<string, unknown>>();
  const service = new ConnectorDelegationService({ enabled: true,
    clients: [{ id: 'fixture', secret: 'secret', callbacks: [callback] }] });
  const app = express();
  app.use(express.json());
  app.set('io', {});
  app.use('/api', connectorDelegationGuard(service));
  app.use('/api/chat', chatRoutes);
  const issue = (connectorGrantId = 'grant') => {
    const tx = service.start({ clientId: 'fixture', callback, connectorGrantId, connectorUserId: 'notes-alice',
      scopes: ['openchat.read', 'openchat.send'], state: 'state',
      codeChallenge: createHash('sha256').update(verifier).digest('base64url') })!;
    service.review(tx, 'alice');
    const code = service.consent(tx, 'alice', ['openchat.read', 'openchat.send'])!.code;
    return service.exchange({ clientId: 'fixture', callback, code, state: 'state', verifier })!.token;
  };
  const send = (token: string, clientRequestId: string, content: string, conversation = 'shared', extra = {}) =>
    request(app).post(`/api/chat/conversations/${conversation}/messages`)
      .set('Authorization', `Bearer ${token}`).send({ clientRequestId, content, ...extra });

  beforeEach(() => {
    messages.clear(); conversations.clear(); mocks.effect.mockClear(); mocks.run.mockReset();
    mocks.run.mockImplementation(async (_query, params) => {
      if (params.userId) return { records: [record({ blockedRelationship: false })] };
      if (params.content === undefined) {
        const message = (params.ids as string[] | undefined ?? [params.id]).map(id => messages.get(id)).find(Boolean);
        return { records: message ? [record({ message })] : [] };
      }
      const message = { id: params.id, content: params.content, senderId: params.senderId,
        conversationId: params.conversationId, createdAt: params.now };
      messages.set(params.id, message);
      conversations.set(params.conversationId, { lastMessagePreview: params.preview, lastMessageAt: params.now });
      return { records: [record({ message, participantIds: ['alice'], wasCreated: true })] };
    });
  });

  it('returns a fixed tool failure for a dropped send while preserving the REST anti-probe response', async () => {
    mocks.run.mockResolvedValue({ records: [record({ blockedRelationship: true })] });
    const token = issue();
    const direct = await send(token, 'blocked-direct', 'private text');
    expect(direct.status).toBe(200);
    expect(direct.body).toEqual({ success: true, dropped: true });
    const server = app.listen(0, '127.0.0.1');
    try {
      await new Promise<void>((resolve, reject) => {
        if (server.listening) { resolve(); return; }
        server.once('listening', resolve);
        server.once('error', reject);
      });
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing fixture port');
      const identity = { connectorGrantId: 'grant', connectorUserId: 'notes-alice', openChatUserId: 'alice' };
      const connector = createDelegatedConnector({ upstreamOrigin: `http://127.0.0.1:${address.port}`,
        resolve: async () => ({ ...identity, token, scopes: ['openchat.read', 'openchat.send'],
          expiresAt: Date.now() + 30_000 }) });
      const result = await connector.call(identity, 'oc_send_message', {
        conversationId: 'shared', text: 'private text', clientRequestId: 'blocked-tool',
      });
      expect(result).toEqual({ isError: true, content: [{ type: 'text', text: 'OpenChat request failed' }] });
      expect(messages.size).toBe(0);
      expect(conversations.size).toBe(0);
      expect(mocks.effect).not.toHaveBeenCalled();
      expect(routeQueries()).toHaveLength(2);
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });

  it('a delegated send as the owner gets an ordinary-looking id, and a retry cannot switch modes', async () => {
    const base = mocks.run.getMockImplementation()!;
    const audits: Array<Record<string, unknown>> = [];
    mocks.run.mockImplementation(async (query: string, params: Record<string, unknown>) => {
      if (String(query).includes('AS policy')) return { records: [record({ policy: 'choose' })] };
      if (String(query).includes('AS entitled')) return { records: [record({ entitled: true })] };
      if (params.auditVia) audits.push({ id: params.id, mode: params.auditMode, publicKind: params.sentByKind });
      return base(query, params);
    });
    const token = issue();
    const asMe = await send(token, 'me-1', 'Running late', 'shared', { sendAs: 'me' });
    expect(asMe.status).toBe(201);
    expect(asMe.body.id).toMatch(/^[A-Za-z0-9_-]{21}$/);
    expect(asMe.body.id).not.toMatch(/^oc[ud]_/);
    expect(audits).toEqual([{ id: asMe.body.id, mode: 'me', publicKind: null }]);
    // Same retry key: the same message, whatever the mode would now be.
    expect((await send(token, 'me-1', 'Running late')).body.id).toBe(asMe.body.id);
    expect(await send(token, 'me-1', 'Running late', 'shared', { sendAs: 'agent' }))
      .toMatchObject({ status: 409, body: { code: 'send_as_conflict' } });
    const asAgent = await send(token, 'agent-1', 'Hello', 'shared', { sendAs: 'agent' });
    expect(asAgent.body.id).toMatch(/^ocd_[a-f0-9]{64}$/);
    expect(messages.size).toBe(2);
  });

  it('retries across reauthorization without writes, preview changes, or delivery effects', async () => {
    const token = issue();
    const a = await send(token, 'A', ' exact A ');
    expect(a.status).toBe(201);
    expect((await send(token, 'B', 'B')).status).toBe(201);
    const preview = { ...conversations.get('shared') };
    const effects = mocks.effect.mock.calls.length;
    mocks.run.mockClear();
    const retry = await send(issue(), 'A', ' exact A ');
    expect(retry.status).toBe(200);
    expect(retry.body).toEqual(a.body);
    expect(messages.size).toBe(2);
    expect(conversations.get('shared')).toEqual(preview);
    expect(mocks.effect).toHaveBeenCalledTimes(effects);
    expect(routeQueries()).toHaveLength(2);
    expect(mocks.run.mock.calls.every(([, params]) => params.content === undefined)).toBe(true);
    expect(mocks.run.mock.calls.every(([query]) => !String(query).includes('CREATE'))).toBe(true);
    if (process.env.OPENCHAT_TEST_EVIDENCE_DIR) writeFileSync(`${process.env.OPENCHAT_TEST_EVIDENCE_DIR}/connector-send-route.json`, JSON.stringify({
      context: 'Real chat send route via HTTP, mocked Neo4j and delivery effects; no production messages',
      first: { status: a.status, body: a.body }, retryAfterReauthorization: { status: retry.status, body: retry.body },
      persistedMessages: [...messages.values()], conversationPreviewBeforeRetry: preview, conversationPreviewAfterRetry: conversations.get('shared'),
      deliveryEffectsBeforeRetry: effects, deliveryEffectsAfterRetry: mocks.effect.mock.calls.length,
    }, null, 2));
  });

  it('denies nonmembers on real read and send routes before persistence or delivery', async () => {
    mocks.run.mockResolvedValue({ records: [] });
    const token = issue();
    const sent = await send(token, 'nonmember', 'forbidden', 'private');
    const read = await request(app).get('/api/chat/conversations/private/messages')
      .set('Authorization', `Bearer ${token}`);
    expect(sent.status).toBe(404);
    expect(read.status).toBe(404);
    expect(messages.size).toBe(0);
    expect(mocks.effect).not.toHaveBeenCalled();
    if (process.env.OPENCHAT_TEST_EVIDENCE_DIR) writeFileSync(`${process.env.OPENCHAT_TEST_EVIDENCE_DIR}/connector-membership.json`, JSON.stringify({
      context: 'Real chat read/send routes via HTTP; Neo4j reports no membership',
      send: { status: sent.status, body: sent.body }, read: { status: read.status, body: read.body }, persistedMessages: [...messages.values()],
      deliveryEffects: mocks.effect.mock.calls.length,
    }, null, 2));
  });

  it('rejects changed payload or conversation before mutation and scopes IDs by grant', async () => {
    const token = issue();
    const first = await send(token, 'A', 'A');
    const effects = mocks.effect.mock.calls.length;
    mocks.run.mockClear();
    expect((await send(issue(), 'A', 'changed')).status).toBe(409);
    expect((await send(token, 'A', 'A', 'other')).status).toBe(409);
    expect(messages.size).toBe(1);
    expect(conversations.has('other')).toBe(false);
    expect(mocks.run.mock.calls.every(([, params]) => params.content === undefined)).toBe(true);
    expect(mocks.run.mock.calls.every(([query]) => !String(query).includes('CREATE'))).toBe(true);
    expect(mocks.effect).toHaveBeenCalledTimes(effects);
    const otherGrant = await send(issue('other-grant'), 'A', 'A');
    expect(otherGrant.status).toBe(201);
    expect(otherGrant.body.id).not.toBe(first.body.id);
    expect((await send(token, 'A', 'A', 'shared', { id: 'caller-chosen' })).status).toBe(400);
  });
});
