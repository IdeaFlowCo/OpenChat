import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import express from 'express';
import jwt from 'jsonwebtoken';
import neo4j, { type Driver } from 'neo4j-driver';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({ driver: null as Driver | null, push: vi.fn(), event: vi.fn() }));
vi.mock('../src/db.js', () => ({ getDriver: () => fixture.driver }));
// Publishing and reading updates must never notify anyone: no push, no socket event.
vi.mock('../src/services/push.js', () => ({ sendPushToUser: fixture.push, sendPushToUsers: fixture.push }));
vi.mock('../src/services/conversationEvents.js', () => ({ publishConversationEvent: fixture.event }));

import { feedsRouter, updatesRouter } from '../src/routes/updates.js';
import authRoutes from '../src/routes/auth.js';

// Optional: read feeds with two independent RSS clients (feedparser + strict
// stdlib XML) when a Python with feedparser is provided.
const RSS_PYTHON = process.env.RSS_CLIENT_PYTHON;
const RSS_CLIENTS = fileURLToPath(new URL('./fixtures/rss_clients.py', import.meta.url));
// Async: the feed server runs in this process, so a blocking spawn would deadlock.
const execFileAsync = promisify(execFile);

const integration = process.env.NEO4J_TEST_URI ? describe.sequential : describe.skip;
integration('updates feed: public RSS, private readers, revocation', () => {
  const prefix = `updates-fixture-${randomUUID()}`;
  const author = `${prefix}-author`, alice = `${prefix}-alice`, bob = `${prefix}-bob`;
  const stranger = `${prefix}-stranger`, blocked = `${prefix}-blocked`;
  const secret = 'fixture-only-updates-jwt';
  let server: Server;
  let base: string;
  // Capabilities issued during the run, to prove none ever reaches an export.
  const issuedKeys: string[] = [];

  async function run(query: string, params = {}) {
    const session = fixture.driver!.session();
    try { return await session.run(query, params); } finally { await session.close(); }
  }
  function token(userId: string, extra: Record<string, unknown> = {}) {
    return jwt.sign({ userId, email: 'fixture@example.test', ...extra }, secret);
  }
  async function api(path: string, userId: string, method = 'GET', body?: unknown, extra = {}) {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${token(userId, extra)}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { code: response.status, body: text ? JSON.parse(text) : null };
  }
  async function rss(path: string) {
    const response = await fetch(`${base}${path}`);
    return { code: response.status, type: response.headers.get('content-type') ?? '', cache: response.headers.get('cache-control') ?? '', xml: await response.text() };
  }
  const titles = (xml: string) => [...xml.matchAll(/<item>\n<title>([^<]*)<\/title>/g)].map(m => m[1]).sort();
  async function clients(path: string) {
    if (!RSS_PYTHON) return null;
    const { stdout } = await execFileAsync(RSS_PYTHON, ['-I', RSS_CLIENTS, `${base}${path}`], { encoding: 'utf8' });
    const out = JSON.parse(stdout);
    expect(out.status).toBe(200);
    if (!out.feedparser) throw new Error(`feedparser is not importable by ${RSS_PYTHON}; install feedparser==6.0.11 for it`);
    const fromFeedparser = out.feedparser.map((i: { title: string }) => i.title).sort();
    const fromEtree = out.etree.map((i: { title: string }) => i.title).sort();
    expect(fromFeedparser).toEqual(fromEtree);
    return fromEtree as string[];
  }
  async function thought(id: string, text: string, tags: string[]) {
    await run(
      `MATCH (u:User {id: $author}) CREATE (u)-[:HAS_THOUGHT]->(:Thought {id: $id, userId: $author, text: $text, tags: $tags, kind: 'observation', status: 'none', createdAt: datetime()})`,
      { author, id: `${prefix}-${id}`, text, tags },
    );
    return `${prefix}-${id}`;
  }
  // Graph-wide, on the disposable database: no message of any kind may appear.
  async function messageCount() {
    const result = await run(`MATCH (m:Message) RETURN count(m) AS n`);
    return result.records[0].get('n').toNumber();
  }
  let messagesBefore = 0;

  beforeAll(async () => {
    vi.stubEnv('JWT_SECRET', secret);
    vi.stubEnv('OPENCHAT_PUBLIC_ORIGIN', 'https://chat.example.test');
    fixture.driver = neo4j.driver(process.env.NEO4J_TEST_URI!,
      neo4j.auth.basic(process.env.NEO4J_TEST_USER || 'neo4j', process.env.NEO4J_TEST_PASSWORD || 'test'));
    await run(`UNWIND $users AS u CREATE (:User {id: u.id, name: u.name})`, { users: [
      { id: author, name: 'Rowan' }, { id: alice, name: 'Alice' }, { id: bob, name: 'Bob' },
      { id: stranger, name: 'Stranger' }, { id: blocked, name: 'Blocked' },
    ] });
    await run(`MATCH (a:User {id: $author}), (b:User {id: $blocked}) CREATE (a)-[:BLOCKED]->(b)`, { author, blocked });
    messagesBefore = await messageCount();
    const app = express();
    app.use(express.json());
    app.use('/api/updates', updatesRouter);
    app.use('/api/feeds', feedsRouter);
    app.use('/api/auth', authRoutes);
    await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
    const address = server.address();
    if (typeof address !== 'object' || !address) throw new Error('No test server');
    base = `http://127.0.0.1:${address.port}`;
  });
  afterAll(async () => {
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    if (!fixture.driver) return;
    await run(`MATCH (t:Thought) WHERE t.id STARTS WITH $prefix DETACH DELETE t`, { prefix });
    await run(`MATCH (u:User) WHERE u.id STARTS WITH $prefix DETACH DELETE u`, { prefix });
    await fixture.driver.close();
    vi.unstubAllEnvs();
  });

  it('serves only explicitly shared public updates, filterable by topic, to any RSS reader', async () => {
    const launch = await thought('launch', 'Shipped the v2 launch', ['professional']);
    const coast = await thought('coast', 'Back from the coast', ['personal']);
    await thought('note', 'Private musing, never shared', ['professional']);
    expect((await api(`/api/updates/thoughts/${launch}`, author, 'PUT', { feed: 'public' })).code).toBe(200);
    expect((await api(`/api/updates/thoughts/${coast}`, author, 'PUT', { feed: 'public' })).code).toBe(200);
    // Nobody else can share someone's thought, and an embedded session cannot.
    expect((await api(`/api/updates/thoughts/${launch}`, alice, 'PUT', { feed: 'private' })).code).toBe(404);
    expect((await api(`/api/updates/thoughts/${launch}`, author, 'PUT', { feed: 'private' }, { embedded: 'unlinked' })).code).toBe(403);

    const all = await rss(`/api/feeds/${author}.xml`);
    expect(all.code).toBe(200);
    expect(all.type).toMatch(/application\/rss\+xml/);
    expect(all.cache).toContain('public');
    expect(titles(all.xml)).toEqual(['Back from the coast', 'Shipped the v2 launch']);
    expect(all.xml).not.toContain('Private musing');
    expect(all.xml).toContain('<category>professional</category>');
    const work = await rss(`/api/feeds/${author}.xml?topic=Professional`);
    expect(titles(work.xml)).toEqual(['Shipped the v2 launch']);
    const viaClients = await clients(`/api/feeds/${author}.xml`);
    if (viaClients) expect(viaClients).toEqual(['Back from the coast', 'Shipped the v2 launch']);
    if (RSS_PYTHON) expect(await clients(`/api/feeds/${author}.xml?topic=professional`)).toEqual(['Shipped the v2 launch']);
    // A real person with nothing public is indistinguishable from nobody.
    const nobody = await rss(`/api/feeds/${prefix}-nobody.xml`);
    const quiet = await rss(`/api/feeds/${stranger}.xml`);
    expect(nobody.code).toBe(404);
    expect(quiet).toEqual(nobody);
    expect((await rss(`/api/feeds/${author}.xml?topic=bad%20topic`)).code).toBe(404);
  });

  it('keeps private updates to invited readers, and revocation is independent', async () => {
    const offer = await thought('offer', 'Private: offer accepted', ['personal']);
    expect((await api(`/api/updates/thoughts/${offer}`, author, 'PUT', { feed: 'private' })).code).toBe(200);

    // Before any invitation, others see only public updates in OpenChat.
    const before = await api(`/api/updates/${author}`, stranger);
    expect(before.code).toBe(200);
    expect(before.body.updates.map((u: { text: string }) => u.text)).not.toContain('Private: offer accepted');
    expect((await api(`/api/updates/${author}`, blocked)).code).toBe(404);
    expect((await api(`/api/updates/${author}`, author)).body.updates.map((u: { text: string }) => u.text)).toContain('Private: offer accepted');

    const inviteA = await api('/api/updates/readers', author, 'POST', { readerId: alice });
    const inviteB = await api('/api/updates/readers', author, 'POST', { readerId: bob });
    expect(inviteA.code).toBe(201);
    const urlA = new URL(inviteA.body.privateFeedUrl);
    const urlB = new URL(inviteB.body.privateFeedUrl);
    expect(urlA.origin).toBe('https://chat.example.test');
    const keyA = urlA.searchParams.get('key')!, keyB = urlB.searchParams.get('key')!;
    issuedKeys.push(keyA, keyB);
    expect(keyA).toMatch(/^[0-9a-f]{64}$/);
    const privatePath = (reader: string, key?: string) =>
      `/api/feeds/${author}/private.xml?reader=${reader}${key === undefined ? '' : `&key=${key}`}`;

    expect((await api(`/api/updates/${author}`, alice)).body.updates.map((u: { text: string }) => u.text)).toContain('Private: offer accepted');
    const forA = await rss(privatePath(alice, keyA));
    expect(forA.code).toBe(200);
    expect(forA.cache).toContain('no-store');
    expect(titles(forA.xml)).toEqual(['Private: offer accepted']);
    expect(forA.xml).not.toContain(keyA);
    if (RSS_PYTHON) expect(await clients(privatePath(bob, keyB))).toEqual(['Private: offer accepted']);
    for (const path of [privatePath(alice, keyB), privatePath(alice), privatePath(bob, keyA), privatePath(stranger, keyA)]) {
      expect((await rss(path)).code).toBe(404);
    }
    // The readers list is the author's alone.
    expect((await api('/api/updates/readers', author)).body.readers.map((r: { readerId: string }) => r.readerId).sort()).toEqual([alice, bob].sort());
    expect((await api('/api/updates/readers', alice)).body.readers).toEqual([]);

    expect((await api(`/api/updates/readers/${alice}`, author, 'DELETE')).code).toBe(204);
    const moving = await thought('moving', 'Private: moving in March', ['personal']);
    await api(`/api/updates/thoughts/${moving}`, author, 'PUT', { feed: 'private' });

    expect((await rss(privatePath(alice, keyA))).code).toBe(404);
    expect((await api(`/api/updates/${author}`, alice)).body.updates.map((u: { text: string }) => u.text)).not.toContain('Private: moving in March');
    expect(titles((await rss(privatePath(bob, keyB))).xml)).toEqual(['Private: moving in March', 'Private: offer accepted']);

    const again = await api('/api/updates/readers', author, 'POST', { readerId: alice });
    const keyA2 = new URL(again.body.privateFeedUrl).searchParams.get('key')!;
    issuedKeys.push(keyA2);
    expect(keyA2).not.toBe(keyA);
    expect((await rss(privatePath(alice, keyA))).code).toBe(404);
    expect(titles((await rss(privatePath(alice, keyA2))).xml)).toEqual(['Private: moving in March', 'Private: offer accepted']);

    // An entry that was never shared appears on no read path: public RSS,
    // OpenChat for a stranger or an invited reader, or private RSS.
    const never = 'Private musing, never shared';
    for (const body of [
      (await rss(`/api/feeds/${author}.xml`)).xml,
      (await rss(privatePath(bob, keyB))).xml,
      (await rss(privatePath(alice, keyA2))).xml,
      JSON.stringify((await api(`/api/updates/${author}`, stranger)).body),
      JSON.stringify((await api(`/api/updates/${author}`, bob)).body),
    ]) {
      expect(body).not.toContain(never);
    }

    // Unsharing removes an update from every feed; nothing was ever messaged.
    await api(`/api/updates/thoughts/${moving}`, author, 'PUT', { feed: null });
    expect(titles((await rss(privatePath(bob, keyB))).xml)).toEqual(['Private: offer accepted']);
    expect(await messageCount()).toBe(messagesBefore);
    expect(fixture.push).not.toHaveBeenCalled();
    expect(fixture.event).not.toHaveBeenCalled();
  });

  it('the account export carries shared state, topics and readers, never reader keys', async () => {
    // Revoke bob so the export shows both states.
    expect((await api(`/api/updates/readers/${bob}`, author, 'DELETE')).code).toBe(204);
    const response = await fetch(`${base}/api/auth/export?range=all_time`, { headers: { authorization: `Bearer ${token(author)}` } });
    expect(response.status).toBe(200);
    const text = await response.text();
    const exported = JSON.parse(text);
    const launch = exported.thoughts.find((t: { text: string }) => t.text === 'Shipped the v2 launch');
    expect(launch).toMatchObject({ feed: 'public', tags: ['professional'] });
    expect(launch.feedSharedAt).toBeTruthy();
    const never = exported.thoughts.find((t: { text: string }) => t.text === 'Private musing, never shared');
    expect(never.feed ?? null).toBeNull();
    const readers = exported.updatesFeed.readers as Record<string, unknown>[];
    expect(readers.map(r => [r.readerId, r.status]).sort()).toEqual([[alice, 'active'], [bob, 'revoked']].sort());
    for (const reader of readers) {
      expect(Object.keys(reader).sort()).toEqual(['createdAt', 'readerId', 'readerName', 'status', 'updatedAt']);
    }
    // No capability issued in this run, nor its hash, appears anywhere in the export.
    expect(issuedKeys.length).toBe(3);
    for (const key of issuedKeys) {
      expect(text).not.toContain(key);
      expect(text).not.toContain(createHash('sha256').update(key).digest('hex'));
    }
    expect(text).not.toContain('keyHash');
  });
});
