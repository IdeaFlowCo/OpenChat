import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { Response } from 'express';
import type { Session } from 'neo4j-driver';

// Forward a change made in an Unlinked-managed group chat to Unlinked, which owns the
// group's membership (Unlinked docs/openchat-group-actions.md). Unlinked applies its own
// rules (an add becomes an invitation the person accepts) and the existing one-way sync
// brings the result back here. Off unless UNLINKED_GROUP_ACTIONS=on with its own
// UNLINKED_GROUP_ACTIONS_SECRET (never the messaging secret, which travels as a bearer);
// off, or when Unlinked cannot be reached, OpenChat keeps refusing with the original 409.
export const UNLINKED_GROUP_ACTIONS_AUDIENCE = 'unlinked-group-actions-v1';
export const UNLINKED_GROUP_ACTIONS_PATH = '/api/messaging/v1/groups/actions';
const ISSUER = 'https://id.ideaflow.app/api/auth';

export type GroupAction = 'invite' | 'remove' | 'leave' | 'rename' | 'join_link';
type Identity = { issuer: string; subject: string; name?: string };

const actionsSecret = (): string | null => {
  const secret = process.env.UNLINKED_GROUP_ACTIONS_SECRET;
  // A secret also sent as a bearer elsewhere would let anyone who saw that bearer sign actions.
  return secret && secret.length >= 32 && secret !== process.env.UNLINKED_MESSAGING_SECRET ? secret : null;
};
export const unlinkedGroupActionsEnabled = (): boolean => process.env.UNLINKED_GROUP_ACTIONS === 'on' && actionsSecret() !== null;
export const unlinkedOrigin = (): string => {
  const url = new URL(process.env.UNLINKED_ORIGIN ?? 'https://www.unlinked.ai');
  const loopback = url.protocol === 'http:' && url.hostname === '127.0.0.1' && process.env.NODE_ENV !== 'production';
  if (url.protocol !== 'https:' && !loopback) throw new Error('unlinked_origin_invalid');
  return url.origin;
};

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
export function signUnlinkedGroupAction(secret: string, timestamp: number, nonce: string, body: string): string {
  const key = createHmac('sha256', secret).update(UNLINKED_GROUP_ACTIONS_AUDIENCE).digest();
  const canonical = [UNLINKED_GROUP_ACTIONS_AUDIENCE, String(timestamp), nonce, 'POST', UNLINKED_GROUP_ACTIONS_PATH, sha(body)].join('\n');
  return 'v1=' + createHmac('sha256', key).update(canonical).digest('hex');
}

/** The OpenChat user's Ideaflow identity: the only key Unlinked accepts. Never a name or email. */
export async function ideaflowIdentityOf(session: Pick<Session, 'run'>, userId: string): Promise<Identity | null> {
  const result = await session.run('MATCH (u:User {id:$userId}) RETURN u.ideaflowIssuer AS issuer, u.ideaflowSub AS subject, u.name AS name', { userId });
  const row = result.records[0];
  const issuer = row?.get('issuer'), subject = row?.get('subject'), name = row?.get('name');
  // eslint-disable-next-line no-control-regex -- Identity subjects and names must exclude ASCII controls.
  if (issuer !== ISSUER || typeof subject !== 'string' || !subject || subject.length > 512 || /[\s\x00-\x1f\x7f]/.test(subject)) return null;
  // eslint-disable-next-line no-control-regex -- Identity subjects and names must exclude ASCII controls.
  return { issuer, subject, ...(typeof name === 'string' && name && !/[\x00-\x1f\x7f]/.test(name) ? { name: name.slice(0, 160) } : {}) };
}

export type ForwardResult = { status: number; body: Record<string, unknown> } | { unconfirmed: true };
export async function forwardUnlinkedGroupAction(
  input: { groupId: string; action: GroupAction; actor: Identity; target?: Identity; name?: string },
  fetchImpl: typeof fetch = fetch,
): Promise<ForwardResult | null> {
  const secret = actionsSecret();
  if (!secret) return null;
  const body = JSON.stringify({ requestId: randomUUID(), groupId: input.groupId, action: input.action, actor: input.actor,
    ...(input.target ? { target: input.target } : {}), ...(input.name !== undefined ? { name: input.name } : {}) });
  const timestamp = Date.now(), nonce = randomBytes(24).toString('base64url');
  try {
    const response = await fetchImpl(unlinkedOrigin() + UNLINKED_GROUP_ACTIONS_PATH, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { 'Content-Type': 'application/json', 'X-Unlinked-Timestamp': String(timestamp), 'X-Unlinked-Nonce': nonce, 'X-Unlinked-Signature': signUnlinkedGroupAction(secret, timestamp, nonce, body) },
      body,
    });
    // Unlinked being down, refusing our signature or failing is not the person's error: fail closed.
    if (response.status >= 500 || response.status === 401) return null;
    const length = Number(response.headers.get('content-length') ?? 0);
    if (length > 8192) return null;
    const text = await response.text();
    if (text.length > 8192) return null;
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return { status: response.status, body: parsed };
  } catch {
    // A timeout or broken answer after sending: Unlinked may have applied it; the sync will say.
    return { unconfirmed: true };
  }
}

const MESSAGES: Record<string, string> = {
  // Unlinked sends no notification for group invitations: say where the person finds it.
  invited: 'Invited on Unlinked. They can accept it under My groups on unlinked.ai, then they join this chat.',
  removed: 'Removed from the Unlinked group and this chat.',
  left: 'You left the Unlinked group and this chat.',
  renamed: 'Group renamed on Unlinked.',
  join_link: 'This is the Unlinked group’s join link.',
  not_on_unlinked: 'They are not on Unlinked yet. Share the group’s join link with them.',
  organizer_only: 'Only the group’s organizer can do that.',
  organizer_cannot_leave: 'The organizer cannot leave the group.',
  organizer_cannot_be_removed: 'The organizer cannot be removed.',
  already_member: 'They are already in the group.',
  already_invited: 'They already have an invitation.',
  group_full: 'The group is full.',
  rate_limited: 'Too many changes. Try again in a minute.',
  invalid_recipient: 'They cannot be invited to this group.',
  not_a_member: 'They are not in the Unlinked group.',
  not_found: 'This Unlinked group is not available to you.',
  actor_not_on_unlinked: 'Sign in to Unlinked with the same Ideaflow account to manage this group.',
  request_conflict: 'That change conflicts with another one. Try again.',
  request_in_progress: 'That change is already being made.',
  invalid_name: 'Use a group name of up to 100 characters.',
  invalid_capacity: 'The group is full.',
  cannot_remove_here: 'They cannot be removed from here. Manage the group on Unlinked.',
};
const CODES = new Set(['invited', 'removed', 'left', 'renamed', 'join_link', ...Object.keys(MESSAGES)]);
// Links shown to people must be Unlinked's own group pages, never whatever came back.
const unlinkedLink = (value: unknown): string | null => {
  if (typeof value !== 'string' || value.length > 500) return null;
  try { const url = new URL(value); return url.origin === unlinkedOrigin() && url.pathname.startsWith('/groups/') && !url.username && !url.password ? url.href : null; } catch { return null; }
};

/**
 * Answer a managed-chat change. Forwards when switched on; otherwise (or if Unlinked cannot
 * answer) sends the original 409 so nothing changes here. Returns once a response is sent.
 */
export async function answerManagedGroupChange(
  session: Pick<Session, 'run'>, res: Response,
  input: { groupId: string; action: GroupAction; actorUserId: string; actorIsOwner?: boolean; targetUserId?: string; name?: string; fallbackError?: string },
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const groupUrl = `${unlinkedOrigin()}/groups/${input.groupId}`;
  const refuse = () => { res.status(409).json({ error: input.fallbackError ?? 'Manage membership in the Unlinked group', groupUrl }); };
  if (!unlinkedGroupActionsEnabled()) { refuse(); return; }
  const actor = await ideaflowIdentityOf(session, input.actorUserId);
  const target = input.targetUserId ? await ideaflowIdentityOf(session, input.targetUserId) : undefined;
  if (!actor) { refuse(); return; }
  if (input.targetUserId && !target) {
    // Only the owner learns whether someone can be reached on Unlinked; anyone else gets the role answer.
    const code = !input.actorIsOwner ? 'organizer_only' : input.action === 'invite' ? 'not_on_unlinked' : 'cannot_remove_here';
    res.status(409).json({ error: MESSAGES[code], code, managedBy: 'unlinked', groupUrl }); return;
  }
  const result = await forwardUnlinkedGroupAction({ groupId: input.groupId, action: input.action, actor, ...(target ? { target } : {}), ...(input.name !== undefined ? { name: input.name } : {}) }, fetchImpl);
  if (!result) { refuse(); return; }
  if ('unconfirmed' in result) { res.status(409).json({ error: 'Unlinked did not confirm in time. If the change went through, this chat updates shortly.', code: 'unconfirmed', managedBy: 'unlinked', groupUrl }); return; }
  const raw = String(result.body.status ?? result.body.error ?? '');
  const code = CODES.has(raw) ? raw : 'unknown';
  const joinLink = unlinkedLink(result.body.joinLink);
  const extra = { managedBy: 'unlinked', code, groupUrl: unlinkedLink(result.body.groupUrl) ?? groupUrl, ...(joinLink ? { joinLink } : {}) };
  if (result.status >= 200 && result.status < 300) {
    if (input.action === 'join_link') {
      if (!joinLink) { refuse(); return; }
      // Shaped like an OpenChat invite so existing screens work; it has no token, expiry or use count to revoke.
      res.status(200).json({ token: null, url: joinLink, expiresAt: null, usesLeft: null, approval: result.body.approval === true, message: MESSAGES.join_link, ...extra }); return;
    }
    res.status(input.action === 'invite' ? 202 : 200).json({ message: MESSAGES[code] ?? 'Done on Unlinked.', ...extra }); return;
  }
  // Refusals are 409 (429 kept): a 403 would read as an expired session to the mobile app.
  res.status(result.status === 429 ? 429 : result.status === 404 ? 404 : 409).json({ error: MESSAGES[code] ?? 'Unlinked did not make that change.', ...extra });
}
