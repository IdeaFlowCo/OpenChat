import { afterEach, describe, expect, it, vi } from 'vitest';
import { answerManagedGroupChange, forwardUnlinkedGroupAction, signUnlinkedGroupAction, UNLINKED_GROUP_ACTIONS_PATH } from '../src/services/unlinkedGroupActions.js';

const ISSUER = 'https://id.ideaflow.app/api/auth';
const SECRET = 'synthetic-only-group-actions-'.repeat(2);
const MESSAGING = 'synthetic-only-messaging-bearer-'.repeat(2);
const GROUP = '22222222-2222-4222-8222-222222222222';
// Users as the database would return them: two with Ideaflow identities, one without.
const users: Record<string, { issuer?: string; subject?: string; name?: string }> = {
  owner: { issuer: ISSUER, subject: 'sub-owner', name: 'Owner' },
  member: { issuer: ISSUER, subject: 'sub-member', name: 'Member' },
  local: { name: 'Local only' },
};
const session = { run: async (_q: string, p: { userId: string }) => ({ records: users[p.userId] ? [{ get: (k: string) => (users[p.userId] as Record<string, unknown>)[k] }] : [] }) } as never;
function fakeRes() {
  const out: { status?: number; body?: Record<string, unknown> } = {};
  const res = { status(code: number) { out.status = code; return res; }, json(body: Record<string, unknown>) { out.body = body; return res; } };
  return { res: res as never, out };
}
function fakeUnlinked(status: number, body: Record<string, unknown>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (url: string, init: RequestInit) => { calls.push({ url, init }); return new Response(JSON.stringify(body), { status }); }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

afterEach(() => vi.unstubAllEnvs());

describe('Unlinked group actions: signing', () => {
  it('matches Unlinked’s own signer byte for byte (known answer from mcp-server/openchat-group-actions.mjs)', () => {
    const body = '{"requestId":"00000000-0000-4000-8000-000000000000","groupId":"11111111-1111-4111-8111-111111111111","action":"leave","actor":{"issuer":"https://id.ideaflow.app/api/auth","subject":"s"}}';
    expect(signUnlinkedGroupAction('known-answer-secret-'.repeat(3), 1764500000000, 'AAAAAAAAAAAAAAAAAAAAAAAA', body))
      .toBe('v1=fb61a031adade6283f72fbdf057fbbb8c506b7e2619129d4dec93c14c9de368c');
  });
  it('sends a signed, single-use request with no bearer and no redirects', async () => {
    vi.stubEnv('UNLINKED_GROUP_ACTIONS_SECRET', SECRET); vi.stubEnv('UNLINKED_MESSAGING_SECRET', MESSAGING);
    const u = fakeUnlinked(200, { status: 'left', groupUrl: 'https://www.unlinked.ai/groups/x' });
    await forwardUnlinkedGroupAction({ groupId: GROUP, action: 'leave', actor: { issuer: ISSUER, subject: 'sub-member' } }, u.fetchImpl);
    await forwardUnlinkedGroupAction({ groupId: GROUP, action: 'leave', actor: { issuer: ISSUER, subject: 'sub-member' } }, u.fetchImpl);
    const [a, b] = u.calls, ha = a.init.headers as Record<string, string>, hb = b.init.headers as Record<string, string>;
    expect(a.url).toBe('https://www.unlinked.ai' + UNLINKED_GROUP_ACTIONS_PATH);
    expect(a.init.redirect).toBe('error'); expect(ha.Authorization).toBeUndefined();
    expect(ha['X-Unlinked-Signature']).toBe(signUnlinkedGroupAction(SECRET, Number(ha['X-Unlinked-Timestamp']), ha['X-Unlinked-Nonce'], a.init.body as string));
    expect(ha['X-Unlinked-Nonce']).not.toBe(hb['X-Unlinked-Nonce']);
    expect(JSON.parse(a.init.body as string).requestId).not.toBe(JSON.parse(b.init.body as string).requestId);
  });
});

describe('Unlinked group actions: separation and relayed values', () => {
  it('stays off unless its own secret is set, and refuses a secret equal to the messaging bearer', async () => {
    vi.stubEnv('UNLINKED_GROUP_ACTIONS', 'on'); vi.stubEnv('UNLINKED_MESSAGING_SECRET', MESSAGING);
    for (const own of [undefined, MESSAGING, 'short']) {
      if (own === undefined) vi.stubEnv('UNLINKED_GROUP_ACTIONS_SECRET', ''); else vi.stubEnv('UNLINKED_GROUP_ACTIONS_SECRET', own);
      const u = fakeUnlinked(200, { status: 'left' }), { res, out } = fakeRes();
      await answerManagedGroupChange(session, res, { groupId: GROUP, action: 'leave', actorUserId: 'member' }, u.fetchImpl);
      expect(out.status).toBe(409); expect(out.body?.error).toBe('Manage membership in the Unlinked group'); expect(u.calls).toHaveLength(0);
    }
  });
  it('relays only Unlinked group links and known codes; a join link answer without a link is a refusal', async () => {
    vi.stubEnv('UNLINKED_GROUP_ACTIONS', 'on'); vi.stubEnv('UNLINKED_GROUP_ACTIONS_SECRET', SECRET); vi.stubEnv('UNLINKED_MESSAGING_SECRET', MESSAGING);
    for (const joinLink of ['javascript:alert(1)', 'https://evil.example/groups/x', 'https://www.unlinked.ai/elsewhere', undefined]) {
      const u = fakeUnlinked(200, { status: 'join_link', joinLink, groupUrl: 'https://evil.example/' }), { res, out } = fakeRes();
      await answerManagedGroupChange(session, res, { groupId: GROUP, action: 'join_link', actorUserId: 'owner' }, u.fetchImpl);
      expect(out.status, String(joinLink)).toBe(409); expect(JSON.stringify(out.body)).not.toMatch(/evil|javascript/);
    }
    const u = fakeUnlinked(409, { error: '<script>', groupUrl: 'https://evil.example/' }), { res, out } = fakeRes();
    await answerManagedGroupChange(session, res, { groupId: GROUP, action: 'leave', actorUserId: 'member' }, u.fetchImpl);
    expect(out.body?.code).toBe('unknown'); expect(out.body?.groupUrl).toBe(`https://www.unlinked.ai/groups/${GROUP}`);
  });
});

describe('Unlinked group actions: answering a managed chat change', () => {
  it('switch off: the original 409, nothing forwarded', async () => {
    vi.stubEnv('UNLINKED_GROUP_ACTIONS_SECRET', SECRET); vi.stubEnv('UNLINKED_MESSAGING_SECRET', MESSAGING);
    const u = fakeUnlinked(200, {}), { res, out } = fakeRes();
    await answerManagedGroupChange(session, res, { groupId: GROUP, action: 'invite', actorUserId: 'owner', targetUserId: 'member' }, u.fetchImpl);
    expect(out.status).toBe(409); expect(out.body?.error).toBe('Manage membership in the Unlinked group'); expect(u.calls).toHaveLength(0);
  });
  it('switch on: add becomes an invitation (202), leave and rename forward, join link returns Unlinked’s link', async () => {
    vi.stubEnv('UNLINKED_GROUP_ACTIONS_SECRET', SECRET); vi.stubEnv('UNLINKED_MESSAGING_SECRET', MESSAGING); vi.stubEnv('UNLINKED_GROUP_ACTIONS', 'on');
    const cases: Array<[Parameters<typeof answerManagedGroupChange>[2], number, Record<string, unknown>, number]> = [
      [{ groupId: GROUP, action: 'invite', actorUserId: 'owner', targetUserId: 'member' }, 200, { status: 'invited', groupUrl: 'g' }, 202],
      [{ groupId: GROUP, action: 'leave', actorUserId: 'member' }, 200, { status: 'left', groupUrl: 'g' }, 200],
      [{ groupId: GROUP, action: 'rename', actorUserId: 'owner', name: 'New' }, 200, { status: 'renamed', groupUrl: 'g' }, 200],
      [{ groupId: GROUP, action: 'join_link', actorUserId: 'owner' }, 200, { status: 'join_link', joinLink: 'https://www.unlinked.ai/groups/x/join/y', approval: true, groupUrl: 'https://www.unlinked.ai/groups/x' }, 200],
      [{ groupId: GROUP, action: 'invite', actorUserId: 'member', targetUserId: 'owner' }, 403, { error: 'organizer_only', groupUrl: 'g' }, 409],
      [{ groupId: GROUP, action: 'leave', actorUserId: 'owner' }, 409, { error: 'organizer_cannot_leave', groupUrl: 'g' }, 409],
    ];
    for (const [input, upstream, body, expected] of cases) {
      const u = fakeUnlinked(upstream, body), { res, out } = fakeRes();
      await answerManagedGroupChange(session, res, input, u.fetchImpl);
      expect(out.status, input.action).toBe(expected);
      const sent = JSON.parse(u.calls[0].init.body as string);
      expect(sent.action).toBe(input.action); expect(sent.actor).toEqual({ issuer: ISSUER, subject: users[input.actorUserId].subject, name: users[input.actorUserId].name });
      if (input.action === 'join_link') expect(out.body?.url).toBe(body.joinLink);
      expect(out.body?.managedBy).toBe('unlinked');
    }
  });
  it('fails closed: Unlinked down, refusing our signature or garbled keeps the original 409; identities never come from names', async () => {
    vi.stubEnv('UNLINKED_GROUP_ACTIONS_SECRET', SECRET); vi.stubEnv('UNLINKED_MESSAGING_SECRET', MESSAGING); vi.stubEnv('UNLINKED_GROUP_ACTIONS', 'on');
    for (const [status, body] of [[503, { error: 'x' }], [401, { error: 'unauthorized' }]] as const) {
      const u = fakeUnlinked(status, body), { res, out } = fakeRes();
      await answerManagedGroupChange(session, res, { groupId: GROUP, action: 'leave', actorUserId: 'member' }, u.fetchImpl);
      expect(out.status).toBe(409); expect(out.body?.error).toBe('Manage membership in the Unlinked group');
    }
    // A timeout or broken answer after sending may have applied on Unlinked: say so, distinctly.
    const thrower = (async () => { throw new Error('network'); }) as unknown as typeof fetch, r1 = fakeRes();
    await answerManagedGroupChange(session, r1.res, { groupId: GROUP, action: 'leave', actorUserId: 'member' }, thrower);
    expect(r1.out.status).toBe(409); expect(r1.out.body?.code).toBe('unconfirmed');
    // A person with no Ideaflow identity cannot be invited through Unlinked; the actor without one is refused as before.
    const u = fakeUnlinked(200, { status: 'invited' }), r2 = fakeRes(), r3 = fakeRes();
    await answerManagedGroupChange(session, r2.res, { groupId: GROUP, action: 'invite', actorUserId: 'owner', actorIsOwner: true, targetUserId: 'local' }, u.fetchImpl);
    expect(r2.out.status).toBe(409); expect(r2.out.body?.code).toBe('not_on_unlinked');
    // A non-owner cannot use this to learn who is reachable on Unlinked.
    const r4 = fakeRes();
    await answerManagedGroupChange(session, r4.res, { groupId: GROUP, action: 'invite', actorUserId: 'member', actorIsOwner: false, targetUserId: 'local' }, u.fetchImpl);
    expect(r4.out.body?.code).toBe('organizer_only');
    await answerManagedGroupChange(session, r3.res, { groupId: GROUP, action: 'leave', actorUserId: 'local' }, u.fetchImpl);
    expect(r3.out.status).toBe(409); expect(u.calls).toHaveLength(0);
  });
});
