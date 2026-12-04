import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import neo4j from 'neo4j-driver';
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';
import { signUnlinkedGroupAction } from '../src/services/unlinkedGroupActions.js';
const state = vi.hoisted(() => ({ driver: null as any }));
vi.mock('../src/db.js', () => ({ getDriver: () => state.driver }));
import router from '../src/routes/unlinkedGroups.js';
import chatRouter from '../src/routes/chat.js';

// The four managed-chat paths, over real HTTP and Neo4j, with Unlinked stood in by a fake
// that checks the signature exactly as Unlinked does. Nothing changes locally: the result
// arrives only through the sync, as Unlinked stays the source of truth.
const issuer = 'https://id.ideaflow.app/api/auth', prefix = 'actions-' + randomUUID(), secret = 'synthetic-only-'.repeat(4), actionsSecret = 'synthetic-actions-only-'.repeat(3), groups: string[] = [];
const app = express().use(express.json()).use('/api', router).use('/api/chat', chatRouter);
const q = async (query: string, params = {}) => { const s = state.driver.session(); try { return await s.run(query, params); } finally { await s.close(); } };
const member = (name: string) => ({ issuer, subject: prefix + name, name });
const userId = async (subject: string) => (await q('MATCH(u:User {ideaflowSub:$subject}) RETURN u.id AS id', { subject })).records[0].get('id');
const token = (id: string) => jwt.sign({ userId: id, email: 'fixture@example.test' }, secret);
const participants = async (id: string) => (await q('MATCH(u:User)-[:PARTICIPATES_IN]->(:Conversation {id:$id}) RETURN u.ideaflowSub AS s', { id })).records.map(r => r.get('s')).sort();
const suite = process.env.NEO4J_TEST_URI ? describe : describe.skip;
suite('managed chat changes are forwarded to Unlinked (flag on) or refused (flag off)', () => {
  let calls: Array<{ body: any; headers: Record<string, string> }> = [], reply: (body: any) => [number, any] = () => [200, { status: 'ok' }];
  beforeAll(async () => {
    state.driver = neo4j.driver(process.env.NEO4J_TEST_URI!, neo4j.auth.basic(process.env.NEO4J_TEST_USER ?? 'neo4j', process.env.NEO4J_TEST_PASSWORD!));
    vi.stubEnv('UNLINKED_MESSAGING_SECRET', secret); vi.stubEnv('JWT_SECRET', secret);
    for (const query of ['CREATE CONSTRAINT community_identity IF NOT EXISTS FOR(u:User) REQUIRE u.ideaflowIdentityKey IS UNIQUE', 'CREATE CONSTRAINT community_sync IF NOT EXISTS FOR(s:UnlinkedGroupSync) REQUIRE s.groupId IS UNIQUE', 'CREATE CONSTRAINT community_conversation IF NOT EXISTS FOR(c:Conversation) REQUIRE c.id IS UNIQUE']) await q(query);
    await q('CALL db.awaitIndexes()');
    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (url: any, init: any) => {
      if (!String(url).startsWith('https://www.unlinked.ai/api/messaging/v1/groups/actions')) return realFetch(url, init);
      const headers = init.headers as Record<string, string>;
      expect(headers.Authorization).toBeUndefined();
      expect(headers['X-Unlinked-Signature']).toBe(signUnlinkedGroupAction(actionsSecret, Number(headers['X-Unlinked-Timestamp']), headers['X-Unlinked-Nonce'], init.body));
      const body = JSON.parse(init.body); calls.push({ body, headers });
      const [status, out] = reply(body);
      return new Response(JSON.stringify(out), { status });
    });
  });
  afterEach(() => { calls = []; vi.unstubAllEnvs(); vi.stubEnv('UNLINKED_MESSAGING_SECRET', secret); vi.stubEnv('JWT_SECRET', secret); });
  afterAll(async () => {
    vi.unstubAllGlobals();
    await q('MATCH(c:Conversation) WHERE c.unlinkedGroupId IN $groups DETACH DELETE c', { groups });
    await q('MATCH(s:UnlinkedGroupSync) WHERE s.groupId IN $groups DELETE s', { groups });
    await q('MATCH(u:User) WHERE u.ideaflowSub STARTS WITH $prefix DETACH DELETE u', { prefix });
    await state.driver.close();
  });
  const setup = async () => {
    const groupId = randomUUID(); groups.push(groupId);
    const body = { groupId, revision: 1, name: 'Party', organizer: member('organizer'), members: [member('ann')], deleted: false };
    const r = await request(app).post('/api/unlinked/groups/sync').auth(secret, { type: 'bearer' }).send(body);
    expect(r.status, r.text).toBe(200);
    // bob is an OpenChat user with an Ideaflow identity who is not in the group.
    await request(app).post('/api/unlinked/groups/sync').auth(secret, { type: 'bearer' }).send({ ...body, groupId: (() => { const g = randomUUID(); groups.push(g); return g; })(), members: [member('bob')] });
    return { groupId, id: r.body.conversationId, owner: await userId(prefix + 'organizer'), ann: await userId(prefix + 'ann'), bob: await userId(prefix + 'bob') };
  };

  it('flag off: every path keeps the original 409 and nothing is sent', async () => {
    const s = await setup();
    expect((await request(app).post(`/api/chat/conversations/${s.id}/participants`).auth(token(s.owner), { type: 'bearer' }).send({ userId: s.bob })).status).toBe(409);
    expect((await request(app).delete(`/api/chat/conversations/${s.id}/participants/${s.ann}`).auth(token(s.ann), { type: 'bearer' })).status).toBe(409);
    expect((await request(app).patch(`/api/chat/conversations/${s.id}`).auth(token(s.owner), { type: 'bearer' }).send({ title: 'X' })).status).toBe(409);
    expect((await request(app).patch(`/api/chat/conversations/${s.id}`).auth(token(s.owner), { type: 'bearer' }).send({ title: 'X', quickEmoji: '🔥' })).status).toBe(409);
    expect((await request(app).post(`/api/chat/conversations/${s.id}/invites`).auth(token(s.owner), { type: 'bearer' }).send({})).status).toBe(409);
    expect(calls).toHaveLength(0);
  });

  it('flag on: add is an invitation, leave and remove go to Unlinked, rename and invite link too; the chat changes only via sync', async () => {
    vi.stubEnv('UNLINKED_GROUP_ACTIONS', 'on'); vi.stubEnv('UNLINKED_GROUP_ACTIONS_SECRET', actionsSecret);
    const s = await setup(), before = await participants(s.id);
    reply = b => b.action === 'join_link' ? [200, { status: 'join_link', joinLink: 'https://www.unlinked.ai/groups/g/join/j', approval: true, groupUrl: 'https://www.unlinked.ai/groups/g' }] : [200, { status: { invite: 'invited', leave: 'left', remove: 'removed', rename: 'renamed' }[b.action as string], groupUrl: 'g' }];
    const add = await request(app).post(`/api/chat/conversations/${s.id}/participants`).auth(token(s.owner), { type: 'bearer' }).send({ userId: s.bob });
    expect(add.status).toBe(202); expect(add.body.managedBy).toBe('unlinked'); expect(add.body.code).toBe('invited');
    expect(calls.at(-1)!.body).toMatchObject({ groupId: s.groupId, action: 'invite', actor: { issuer, subject: prefix + 'organizer' }, target: { issuer, subject: prefix + 'bob' } });
    const leave = await request(app).delete(`/api/chat/conversations/${s.id}/participants/${s.ann}`).auth(token(s.ann), { type: 'bearer' });
    expect(leave.status).toBe(200); expect(calls.at(-1)!.body).toMatchObject({ action: 'leave', actor: { subject: prefix + 'ann' } }); expect(calls.at(-1)!.body.target).toBeUndefined();
    const remove = await request(app).delete(`/api/chat/conversations/${s.id}/participants/${s.ann}`).auth(token(s.owner), { type: 'bearer' });
    expect(remove.status).toBe(200); expect(calls.at(-1)!.body).toMatchObject({ action: 'remove', target: { subject: prefix + 'ann' } });
    const rename = await request(app).patch(`/api/chat/conversations/${s.id}`).auth(token(s.owner), { type: 'bearer' }).send({ title: '  New name  ' });
    expect(rename.status).toBe(200); expect(calls.at(-1)!.body).toMatchObject({ action: 'rename', name: 'New name' });
    const link = await request(app).post(`/api/chat/conversations/${s.id}/invites`).auth(token(s.owner), { type: 'bearer' }).send({});
    expect(link.status).toBe(200); expect(link.body.url).toBe('https://www.unlinked.ai/groups/g/join/j');
    // Nothing changed locally: membership, title and invites wait for Unlinked's sync.
    expect(await participants(s.id)).toEqual(before);
    expect((await q('MATCH(c:Conversation {id:$id}) RETURN c.title AS t', { id: s.id })).records[0].get('t')).toBe('Party');
    expect((await q('MATCH(:Conversation {id:$id})-[:HAS_INVITE]->(i) RETURN count(i) AS n', { id: s.id })).records[0].get('n').toNumber()).toBe(0);
  });

  it('flag on: Unlinked refusals pass through; Unlinked down keeps the original 409; a non-participant still gets 404', async () => {
    vi.stubEnv('UNLINKED_GROUP_ACTIONS', 'on'); vi.stubEnv('UNLINKED_GROUP_ACTIONS_SECRET', actionsSecret);
    const s = await setup();
    reply = () => [403, { error: 'organizer_only', groupUrl: 'g' }];
    const r = await request(app).post(`/api/chat/conversations/${s.id}/participants`).auth(token(s.ann), { type: 'bearer' }).send({ userId: s.bob });
    expect(r.status).toBe(409); expect(r.body.code).toBe('organizer_only');
    reply = () => [503, { error: 'down' }];
    const down = await request(app).delete(`/api/chat/conversations/${s.id}/participants/${s.ann}`).auth(token(s.ann), { type: 'bearer' });
    expect(down.status).toBe(409); expect(down.body.error).toBe('Leave or manage membership in the Unlinked group');
    const n = calls.length;
    expect((await request(app).post(`/api/chat/conversations/${s.id}/participants`).auth(token(s.bob), { type: 'bearer' }).send({ userId: s.ann })).status).toBe(404);
    expect(calls).toHaveLength(n);
  });
});
