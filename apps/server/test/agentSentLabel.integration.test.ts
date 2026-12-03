import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import express from 'express';
import jwt from 'jsonwebtoken';
import neo4j, { type Driver } from 'neo4j-driver';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({ driver: null as Driver | null }));
vi.mock('../src/db.js', () => ({ getDriver: () => fixture.driver }));

import chatRoutes from '../src/routes/chat.js';
import agentKeyRoutes from '../src/routes/agentKeys.js';
import { enqueueVisionReply } from '../src/services/visionBridge.js';

// Messages an agent sends for its owner are stamped from the credential, so
// recipients can tell; nothing in the request body can add, change or remove it.
const integration = process.env.NEO4J_TEST_URI ? describe.sequential : describe.skip;
integration('agent-sent messages are labelled from the auth path', () => {
  const prefix = `agent-label-${randomUUID()}`;
  const owner = `${prefix}-jacob`, friend = `${prefix}-friend`;
  const secret = 'fixture-only-agent-label-jwt';
  let server: Server;
  let base: string;
  let conversationId: string;
  let agentKey: string;
  let agentKeyId: string;

  async function run(query: string, params = {}) {
    const session = fixture.driver!.session();
    try { return await session.run(query, params); } finally { await session.close(); }
  }
  async function req(path: string, body: unknown, userId: string, method = 'POST', key?: string) {
    const auth = key ?? jwt.sign({ userId, email: 'fixture@example.test' }, secret);
    const response = await fetch(`${base}${path}`, {
      method, headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json' },
      body: method === 'GET' ? undefined : JSON.stringify(body),
    });
    return { code: response.status, body: response.status === 204 ? null : await response.json() };
  }

  beforeAll(async () => {
    vi.stubEnv('JWT_SECRET', secret);
    vi.stubEnv('OC_KEY_ENCRYPTION_SECRET', '52'.repeat(32));
    fixture.driver = neo4j.driver(process.env.NEO4J_TEST_URI!,
      neo4j.auth.basic(process.env.NEO4J_TEST_USER || 'neo4j', process.env.NEO4J_TEST_PASSWORD || 'test'));
    await run(`UNWIND $users AS u CREATE (:User {id: u.id, name: u.name})`, { users: [
      { id: owner, name: 'Jacob Cole' }, { id: friend, name: 'Riley' },
    ] });
    const app = express();
    app.use(express.json());
    app.use('/agent-keys', agentKeyRoutes);
    app.use(chatRoutes);
    await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
    const address = server.address();
    if (typeof address !== 'object' || !address) throw new Error('No test server');
    base = `http://127.0.0.1:${address.port}`;
    const conversation = await req('/conversations', { participantIds: [friend], type: 'direct' }, owner);
    expect([200, 201]).toContain(conversation.code);
    conversationId = conversation.body.id;
    const key = await req('/agent-keys', { name: 'Fixture assistant', agentName: 'Claude', scopes: ['read', 'write'] }, owner);
    expect(key.code).toBe(201);
    agentKey = key.body.key;
    agentKeyId = key.body.id;
  });
  afterAll(async () => {
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    if (!fixture.driver) return;
    await run(`MATCH (u:User)-[:PARTICIPATES_IN|SENT|OWNS_KEY]->(n) WHERE u.id STARTS WITH $prefix DETACH DELETE n`, { prefix });
    await run(`MATCH (a:AgentSendAudit) WHERE a.ownerId STARTS WITH $prefix DELETE a`, { prefix });
    await run(`MATCH (u:User) WHERE u.id STARTS WITH $prefix DETACH DELETE u`, { prefix });
    await fixture.driver.close();
    vi.unstubAllEnvs();
  });

  it('stamps agent-key sends, never human sends, and ignores body claims', async () => {
    const path = `/conversations/${conversationId}/messages`;
    // A person typing, even claiming to be an agent, is not stamped.
    const human = await req(path, { content: 'Hi Riley, it is me', sentByKind: 'agent', sentByAgentName: 'Fake' }, owner);
    expect(human.code).toBe(201);
    expect(human.body.sentByKind ?? null).toBeNull();
    expect(human.body.sentByAgentName ?? null).toBeNull();

    // The agent key's send is stamped from the credential; a body claim to be
    // human (or another agent) changes nothing.
    const agent = await req(path, { content: 'Jacob asked me to confirm Thursday.', sentByKind: null, sentByAgentName: 'Someone else', sentByVia: 'human' }, owner, 'POST', agentKey);
    expect(agent.code).toBe(201);
    expect(agent.body).toMatchObject({ senderId: owner, sentByKind: 'agent', sentByVia: 'agent_key', sentByAgentName: 'Claude' });

    // The recipient reads the same stamp.
    const seen = await req(`/conversations/${conversationId}/messages`, undefined, friend, 'GET');
    expect(seen.code).toBe(200);
    const byContent = new Map((seen.body.messages as Array<Record<string, unknown>>).map(m => [m.content, m]));
    expect(byContent.get('Jacob asked me to confirm Thursday.')).toMatchObject({ sentByKind: 'agent', sentByAgentName: 'Claude' });
    expect(byContent.get('Hi Riley, it is me')?.sentByKind ?? null).toBeNull();
    // Recipients never receive the owner's key, its id or its prefix.
    const visible = JSON.stringify(seen.body);
    for (const secret of [agentKey, agentKeyId]) expect(visible).not.toContain(secret);
    // The chat list preview says it was AI.
    const preview = await run(`MATCH (c:Conversation {id: $conversationId}) RETURN c.lastMessagePreview AS p`, { conversationId });
    expect(preview.records[0].get('p')).toBe('AI · Jacob asked me to confirm Thursday.');
  });

  it('an agent edit labels a person-written message; a person edit never clears the label', async () => {
    const path = `/conversations/${conversationId}/messages`;
    const human = await req(path, { content: 'Free Thursday' }, owner);
    const edited = await req(`/messages/${human.body.id}`, { content: 'Free Friday instead', sentByKind: null }, owner, 'PATCH', agentKey);
    expect(edited.code).toBe(200);
    expect(edited.body).toMatchObject({ content: 'Free Friday instead', sentByKind: 'agent', sentByAgentName: 'Claude' });

    const agentSent = await req(path, { content: 'Booked the table.' }, owner, 'POST', agentKey);
    const humanEdit = await req(`/messages/${agentSent.body.id}`, { content: 'Booked the table for 4.', sentByKind: null }, owner, 'PATCH');
    expect(humanEdit.code).toBe(200);
    expect(humanEdit.body).toMatchObject({ content: 'Booked the table for 4.', sentByKind: 'agent' });
  });

  it('retrying a message id with another credential neither adds nor removes the label', async () => {
    const path = `/conversations/${conversationId}/messages`;
    const agentId = randomUUID(), humanId = randomUUID();
    const byAgent = await req(path, { id: agentId, content: 'Agent original' }, owner, 'POST', agentKey);
    expect(byAgent.body.sentByKind).toBe('agent');
    const humanRetry = await req(path, { id: agentId, content: 'Agent original' }, owner);
    expect(humanRetry.body?.sentByKind ?? 'agent').toBe('agent');
    const byHuman = await req(path, { id: humanId, content: 'Human original' }, owner);
    expect(byHuman.body.sentByKind ?? null).toBeNull();
    const agentRetry = await req(path, { id: humanId, content: 'Human original' }, owner, 'POST', agentKey);
    expect(agentRetry.body?.sentByKind ?? null).toBeNull();
    const stored = await run(`MATCH (m:Message) WHERE m.id IN [$agentId, $humanId] RETURN m.id AS id, m.sentByKind AS kind`, { agentId, humanId });
    expect(Object.fromEntries(stored.records.map(r => [r.get('id'), r.get('kind')]))).toEqual({ [agentId]: 'agent', [humanId]: null });
  });

  describe('send as agent or as me (owner policy, premium)', () => {
    const path = () => `/conversations/${conversationId}/messages`;
    const setPolicy = (sendAsPolicy: unknown) => req(`/agent-keys/${agentKeyId}`, { sendAsPolicy }, owner, 'PATCH');

    it('defaults to always-as-agent: asking for "me" is refused, never silently downgraded', async () => {
      const refused = await req(path(), { content: 'Pretend I am Jacob', sendAs: 'me' }, owner, 'POST', agentKey);
      expect(refused).toMatchObject({ code: 403, body: { code: 'send_as_me_not_allowed' } });
      const invalid = await req(path(), { content: 'x', sendAs: 'human' }, owner, 'POST', agentKey);
      expect(invalid).toMatchObject({ code: 400, body: { code: 'invalid_send_as' } });
      const human = await req(path(), { content: 'x', sendAs: 'agent' }, owner);
      expect(human).toMatchObject({ code: 400, body: { code: 'send_as_human' } });
      const asAgent = await req(path(), { content: 'Explicitly as agent', sendAs: 'agent' }, owner, 'POST', agentKey);
      expect(asAgent.body).toMatchObject({ sentByKind: 'agent' });
      const stored = await run(`MATCH (m:Message) WHERE m.content IN ['Pretend I am Jacob', 'x'] AND m.conversationId = $conversationId RETURN count(m) AS n`, { conversationId });
      expect(stored.records[0].get('n').toNumber()).toBe(0);
    });

    it('premium policies need the entitlement', async () => {
      expect(await setPolicy('choose')).toMatchObject({ code: 402, body: { code: 'send_as_me_requires_premium' } });
      expect(await setPolicy('sometimes')).toMatchObject({ code: 400 });
      expect(await req('/agent-keys/send-as', { connectedAppPolicy: 'me' }, owner, 'PUT')).toMatchObject({ code: 402 });
      expect(await req('/agent-keys/send-as', undefined, owner, 'GET')).toMatchObject({ code: 200, body: { entitled: false, connectedAppPolicy: 'agent' } });
      // The deploy allowlist (Jacob's account) grants it.
      vi.stubEnv('OPENCHAT_SEND_AS_ME_USER_IDS', `someone-else, ${owner}`);
      expect(await req('/agent-keys/send-as', undefined, owner, 'GET')).toMatchObject({ body: { entitled: true } });
      vi.stubEnv('OPENCHAT_SEND_AS_ME_USER_IDS', '');
      // So does a stored entitlement.
      await run(`MATCH (u:User {id: $owner}) SET u.entitlements = ['agent_send_as_me']`, { owner });
      expect(await setPolicy('choose')).toMatchObject({ code: 200, body: { sendAsPolicy: 'choose' } });
      const listed = await req('/agent-keys', undefined, owner, 'GET');
      expect((listed.body as Array<{ id: string; sendAsPolicy: string }>).find(k => k.id === agentKeyId)?.sendAsPolicy).toBe('choose');
    });

    it('"choose": the agent picks; "me" looks human to recipients but the owner sees the truth', async () => {
      const asMe = await req(path(), { content: 'See you Thursday!', sendAs: 'me' }, owner, 'POST', agentKey);
      expect(asMe.code).toBe(201);
      expect(asMe.body.sentByKind ?? null).toBeNull();
      const preview = await run(`MATCH (c:Conversation {id: $conversationId}) RETURN c.lastMessagePreview AS p`, { conversationId });
      expect(preview.records[0].get('p')).toBe('See you Thursday!');
      const byDefault = await req(path(), { content: 'Default under choose' }, owner, 'POST', agentKey);
      expect(byDefault.body).toMatchObject({ sentByKind: 'agent' });

      // The recipient sees an ordinary message from Jacob and nothing about the agent.
      const seen = await req(path(), undefined, friend, 'GET');
      const mine = (seen.body.messages as Array<Record<string, unknown>>).find(m => m.id === asMe.body.id)!;
      expect(mine.sentByKind ?? null).toBeNull();
      expect(JSON.stringify(mine)).not.toMatch(/Claude|agent_key|AgentSendAudit|sendAs/);
      // Friend's own activity view never includes Jacob's agents.
      const friendView = await req('/agent-keys/activity', undefined, friend, 'GET');
      expect(friendView.body.activity).toEqual([]);

      // Jacob's private audit says his agent sent it as him.
      const audit = await req('/agent-keys/activity', undefined, owner, 'GET');
      expect(audit.code).toBe(200);
      const rows = audit.body.activity as Array<Record<string, unknown>>;
      expect(rows.find(r => r.messageId === asMe.body.id)).toMatchObject({ sendAs: 'me', agentName: 'Claude', via: 'agent_key', action: 'send', preview: 'See you Thursday!' });
      expect(rows.find(r => r.messageId === byDefault.body.id)).toMatchObject({ sendAs: 'agent' });
      expect(JSON.stringify(rows)).not.toContain(agentKey);
    });

    it('"always as me": asking for "agent" is refused; edits follow the policy and are audited', async () => {
      expect(await setPolicy('me')).toMatchObject({ code: 200 });
      expect(await req(path(), { content: 'As agent please', sendAs: 'agent' }, owner, 'POST', agentKey))
        .toMatchObject({ code: 403, body: { code: 'send_as_agent_not_allowed' } });
      const sent = await req(path(), { content: 'Lunch at noon' }, owner, 'POST', agentKey);
      expect(sent.body.sentByKind ?? null).toBeNull();
      const edited = await req(`/messages/${sent.body.id}`, { content: 'Lunch at 12:30' }, owner, 'PATCH', agentKey);
      expect(edited.code).toBe(200);
      expect(edited.body.sentByKind ?? null).toBeNull();
      expect(await req(`/messages/${sent.body.id}`, { content: 'x', sendAs: 'agent' }, owner, 'PATCH', agentKey))
        .toMatchObject({ code: 403, body: { code: 'send_as_agent_not_allowed' } });
      const actions = await run(`MATCH (a:AgentSendAudit {messageId: $id}) RETURN a.action AS action, a.sendAs AS sendAs ORDER BY a.at`, { id: sent.body.id });
      expect(actions.records.map(r => [r.get('action'), r.get('sendAs')])).toEqual([['send', 'me'], ['edit', 'me']]);
      // A labelled message cannot be edited 'as me': labels are never removed, and that is said, not hidden.
      const labelled = await run(`MATCH (m:Message {conversationId: $conversationId, sentByKind: 'agent'}) RETURN m.id AS id, m.content AS content LIMIT 1`, { conversationId });
      const labelledId = labelled.records[0].get('id');
      expect(await req(`/messages/${labelledId}`, { content: 'Quietly changed' }, owner, 'PATCH', agentKey))
        .toMatchObject({ code: 409, body: { code: 'send_as_conflict' } });
      const unchanged = await run(`MATCH (m:Message {id: $id}) RETURN m.content AS content`, { id: labelledId });
      expect(unchanged.records[0].get('content')).toBe(labelled.records[0].get('content'));
    });

    it('a Vision note sent as the owner keeps reply routing without showing provenance', async () => {
      const targetId = `${prefix}-vision-target`, replyId = `${prefix}-vision-reply`;
      await run(`CREATE (:Message {id: $targetId, conversationId: $conversationId, senderId: $owner, content: 'From my note', createdAt: datetime()})
        CREATE (:MessageProvenance {messageId: $targetId, service: 'vision', senderId: $owner, createdAt: datetime(),
          json: '{"service":"vision","noteId":"note-1","ownerSubject":"fixture-sub"}'})
        CREATE (:Message {id: $replyId, conversationId: $conversationId, senderId: $friend, content: 'Nice', replyToId: $targetId, createdAt: datetime()})`,
      { targetId, replyId, conversationId, owner, friend });
      const session = fixture.driver!.session();
      try { expect(await enqueueVisionReply(session, replyId)).toBe(true); } finally { await session.close(); }
      await run(`MATCH (n) WHERE (n:Message AND n.id IN [$targetId, $replyId]) OR (n:MessageProvenance AND n.messageId = $targetId)
        OR (n:VisionReplyDelivery AND n.messageId = $replyId) DETACH DELETE n`, { targetId, replyId });
    });

    it('losing the entitlement falls back to labelled agent sends', async () => {
      await run(`MATCH (u:User {id: $owner}) SET u.entitlements = []`, { owner });
      const sent = await req(path(), { content: 'After premium ended' }, owner, 'POST', agentKey);
      expect(sent.body).toMatchObject({ sentByKind: 'agent' });
      expect(await req(path(), { content: 'x', sendAs: 'me' }, owner, 'POST', agentKey)).toMatchObject({ code: 403 });
    });
  });
});
