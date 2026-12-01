import { randomUUID } from 'node:crypto';
import express from 'express';
import jwt from 'jsonwebtoken';
import neo4j, { type Driver } from 'neo4j-driver';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import clientLogsRoutes from '../src/routes/clientLogs.js';
import { fanoutPushForMessage } from '../src/websocket/chatHandler.js';

const state = vi.hoisted(() => ({ driver: undefined as Driver | undefined }));
vi.mock('../src/db.js', () => ({ getDriver: () => state.driver }));

const { NEO4J_TEST_URI: uri, NEO4J_TEST_USER: user, NEO4J_TEST_PASSWORD: password } = process.env;
const integration = uri && user && password ? describe.sequential : describe.skip;

integration('OpenChat message delivery diagnostics', () => {
  const suffix = randomUUID();
  const [sender, recipient, unrelated] = ['sender', 'recipient', 'unrelated'].map(role => `${role}-${suffix}`);
  const conversationId = `chat-${suffix}`;
  const messageId = `msg-${suffix}`;
  const oldId = `old-${suffix}`;
  const missingId = `missing-${suffix}`;
  const token = `test-device-${suffix}`;
  const createdAt = '2026-01-01T00:00:00Z';
  const secret = 'test-delivery-diagnostics-jwt';
  const auth = (userId: string, embedded?: string) => `Bearer ${jwt.sign({ userId, email: 'private@example.test', embedded }, secret)}`;
  const app = express();
  app.use(express.json());
  app.use('/api/client-logs', clientLogsRoutes);
  const path = (id = messageId) => `/api/client-logs/delivery/${id}`;
  const get = (userId: string, id?: string) => request(app).get(path(id)).set('Authorization', auth(userId));
  const report = (userId: string, receipt: string, id?: string) => request(app).post(path(id)).set('Authorization', auth(userId))
    .send({ receipt, observation: 'native_foreground' });

  beforeAll(async () => {
    vi.stubEnv('JWT_SECRET', secret);
    state.driver = neo4j.driver(uri!, neo4j.auth.basic(user!, password!));
    const session = state.driver.session();
    try {
      await session.run(`
        CREATE (c:Conversation {id:$conversationId, type:'direct'}),
               (:User {id:$sender})-[:PARTICIPATES_IN]->(c),
               (recipient:User {id:$recipient})-[:PARTICIPATES_IN]->(c),
               (:User {id:$unrelated}),
               (recipient)-[:HAS_PUSH_TOKEN]->(:NativePushToken {token:$token, platform:'ios'}),
               (:Message {id:$messageId, conversationId:$conversationId, senderId:$sender,
                 content:'private-message-body', createdAt:datetime($createdAt)})-[:IN_CONVERSATION]->(c),
               (:Message {id:$oldId, conversationId:$conversationId, senderId:$sender,
                 content:'older-private-message', createdAt:datetime($createdAt)})-[:IN_CONVERSATION]->(c)
      `, { conversationId, sender, recipient, unrelated, token, messageId, oldId, createdAt });
    } finally { await session.close(); }
  });

  afterEach(() => vi.unstubAllGlobals());
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (!state.driver) return;
    const session = state.driver.session();
    try {
      await session.run(`
        MATCH (n)
        WHERE n.id IN $ids OR (n:NativePushToken AND n.token = $token)
        DETACH DELETE n
      `, { ids: [sender, recipient, unrelated, conversationId, messageId, oldId], token });
    } finally {
      await session.close();
      await state.driver.close();
    }
  });

  it('correlates actual persisted metadata, a controlled Expo ticket and an authenticated client report', async () => {
    const empty = await get(recipient, oldId).expect(200);
    expect(empty.body).toEqual({
      messageId: oldId,
      serverAcceptance: { status: 'persisted', createdAt: createdAt },
      pushEnqueue: { native: { status: 'unknown' }, web: { status: 'unknown' } },
      clientDelivery: { status: 'unknown' },
      telemetryWindowSeconds: 86400,
    });

    const provider = vi.fn(async () => Response.json({ data: [{ status: 'ok', id: 'secret-provider-id' }] }));
    vi.stubGlobal('fetch', provider);
    await fanoutPushForMessage(conversationId, sender, {
      id: messageId,
      content: 'private-notification-body',
      sender: { name: 'private-sender-name' },
    });
    expect(provider).toHaveBeenCalledTimes(1);
    const [, init] = provider.mock.calls[0] as unknown as [string, RequestInit];
    const [push] = JSON.parse(String(init.body));
    expect(push.to).toBe(token);
    expect(push.data.messageId).toBe(messageId);
    const receipt = push.data.deliveryReceipt as string;
    expect(receipt).toMatch(/^[a-f0-9]{32}$/);

    const before = await get(recipient).expect(200).expect('Cache-Control', 'no-store');
    expect(before.body.pushEnqueue.native).toEqual({ status: 'provider_accepted', enqueuedAt: expect.any(String) });
    expect(before.body.clientDelivery).toEqual({ status: 'unknown' });
    await report(recipient, '0'.repeat(32)).expect(404);
    await report(sender, receipt).expect(404);
    await report(unrelated, receipt).expect(404);
    await request(app).post(path()).set('Authorization', auth(recipient))
      .send({ receipt, observation: 'native_foreground', text: 'extra' }).expect(400);
    await report(recipient, receipt).expect(204);
    const after = await get(recipient).expect(200);
    expect(after.body).toEqual({
      ...before.body,
      clientDelivery: { status: 'reported', observation: 'native_foreground', reportedAt: expect.any(String) },
    });
    await report(recipient, receipt).expect(204);
    expect((await get(recipient).expect(200)).body).toEqual(after.body);
    expect((await get(sender).expect(200)).body.pushEnqueue).toEqual(empty.body.pushEnqueue);
    expect((await get(sender).expect(200)).body.clientDelivery).toEqual(empty.body.clientDelivery);
    for (const privateValue of [receipt, token, 'secret-provider-id', 'private-message-body', sender, recipient, conversationId]) {
      expect(after.text).not.toContain(privateValue);
    }
  });

  it('denies non-members, deleted messages, embedded sessions, agent keys and anonymous callers', async () => {
    const missing = await get(recipient, missingId).expect(404);
    expect((await get(unrelated).expect(404)).body).toEqual(missing.body);
    await request(app).get(path()).expect(401).expect('Cache-Control', 'no-store');
    await request(app).get(path()).set('Authorization', 'Bearer oc_not-a-session').expect(401);
    await request(app).get(path()).set('Authorization', auth(recipient, 'unlinked')).expect(403);
    const session = state.driver!.session();
    try {
      await session.run('MATCH (m:Message {id:$oldId}) SET m.deletedAt = datetime()', { oldId });
      expect((await get(recipient, oldId).expect(404)).body).toEqual(missing.body);
      await session.run(`
        MATCH (s:User {id:$sender}), (r:User {id:$recipient})
        CREATE (s)-[:BLOCKED]->(r)
      `, { sender, recipient });
      expect((await get(recipient).expect(404)).body).toEqual(missing.body);
      await session.run(`
        MATCH (:User {id:$sender})-[b:BLOCKED]->(:User {id:$recipient})
        DELETE b
      `, { sender, recipient });
      await session.run(`
        MATCH (:User {id:$recipient})-[p:PARTICIPATES_IN]->(:Conversation {id:$conversationId})
        DELETE p
      `, { recipient, conversationId });
      expect((await get(recipient).expect(404)).body).toEqual(missing.body);
    } finally { await session.close(); }
  });


  it('rate limits one account without affecting another account', async () => {
    const rateLimitedAccount = `rate-${suffix}`;
    for (let i = 0; i < 120; i++) await get(rateLimitedAccount, 'invalid.id').expect(404);
    await get(rateLimitedAccount, 'invalid.id').expect(429).expect('Retry-After', /^[0-9]+$/);
    await get(sender).expect(200);
  });

  it('rejects ambiguous persisted matches for both lookup and native reporting', async () => {
    const records = ['chat-a', 'chat-b'].map(id => ({
      get: (key: string) => key === 'conversationId' ? id : createdAt,
    }));
    const run = vi.fn(async (_query: string) => ({ records }));
    const session = vi.spyOn(state.driver!, 'session')
      .mockReturnValue({ run, close: async () => {} } as unknown as ReturnType<Driver['session']>);
    try {
      const lookup = await get(sender).expect(404);
      const post = await report(sender, '1'.repeat(32)).expect(404);
      expect(lookup.body).toEqual(post.body);
      expect(run).toHaveBeenCalledTimes(2);
      expect(run.mock.calls[0][0]).toContain('LIMIT 2');
    } finally {
      session.mockRestore();
    }
  });

  it('caps concurrent graph work and recovers when the requests finish', async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const run = vi.fn(async () => {
      await held;
      return { records: [] };
    });
    const session = vi.spyOn(state.driver!, 'session')
      .mockReturnValue({ run, close: async () => {} } as unknown as ReturnType<Driver['session']>);
    const requests = Array.from({ length: 64 }, () => get(sender).expect(404).then(response => response));
    try {
      await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(64));
      await get(sender).expect(429).expect('Retry-After', '1');
    } finally {
      release();
      try { await Promise.all(requests); } finally { session.mockRestore(); }
    }
    await get(sender).expect(200);
  });
});
