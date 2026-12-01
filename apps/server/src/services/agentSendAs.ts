/**
 * Send as agent, or as me (Jacob, 2026-12-01).
 *
 * Every message an agent credential sends is recorded truthfully and
 * owner-only (an AgentSendAudit node, never in message projections). What
 * recipients see depends on the mode:
 *   - 'agent': the message carries the public sentBy* stamp, so everyone sees
 *     "AI · sent by Jacob's agent";
 *   - 'me': the message looks like the owner's own.
 *
 * The owner chooses, per agent key (and once for connected apps such as the
 * Ideaflow connector), what an agent may do:
 *   'agent'  always as agent (default, free)
 *   'choose' the agent picks per message with `sendAs` (premium)
 *   'me'     always as the owner (premium)
 * The agent asks with an explicit `sendAs`; it is honoured only within that
 * policy, and anything else is an error, never a silent downgrade.
 */
import type { ManagedTransaction } from 'neo4j-driver';
import { nanoid } from 'nanoid';
import neo4j from 'neo4j-driver';
import { getDriver } from '../db.js';
import type { AgentSender } from './agentSender.js';

export type SendAsPolicy = 'agent' | 'choose' | 'me';
export type SendAsMode = 'agent' | 'me';
export const SEND_AS_POLICIES: readonly SendAsPolicy[] = ['agent', 'choose', 'me'];
export const SEND_AS_ENTITLEMENT = 'agent_send_as_me';

export class SendAsError extends Error {
  constructor(readonly status: number, message: string, readonly code: string) { super(message); }
}

export function isSendAsPolicy(value: unknown): value is SendAsPolicy {
  return typeof value === 'string' && (SEND_AS_POLICIES as readonly string[]).includes(value);
}

/** Premium modes need the entitlement; 'agent' is always allowed. */
export function policyNeedsEntitlement(policy: SendAsPolicy): boolean {
  return policy !== 'agent';
}

/** Bootstrap allowlist until billing exists (set Jacob's user id at deploy). */
function entitledByEnv(userId: string): boolean {
  return (process.env.OPENCHAT_SEND_AS_ME_USER_IDS ?? '')
    .split(',').map(id => id.trim()).filter(Boolean).includes(userId);
}

type Runner = Pick<ManagedTransaction, 'run'>;

export async function hasSendAsEntitlement(run: Runner, userId: string): Promise<boolean> {
  if (entitledByEnv(userId)) return true;
  const result = await run.run(
    `MATCH (u:User {id: $userId}) RETURN $entitlement IN coalesce(u.entitlements, []) AS entitled`,
    { userId, entitlement: SEND_AS_ENTITLEMENT },
  );
  return result.records[0]?.get('entitled') === true;
}

/** The owner's policy for this credential, downgraded to 'agent' without the entitlement. */
export async function effectivePolicy(run: Runner, ownerId: string, sender: AgentSender): Promise<SendAsPolicy> {
  const result = sender.via === 'agent_key' && sender.keyId
    ? await run.run(
      `MATCH (:User {id: $ownerId})-[:OWNS_KEY]->(k:AgentKey {id: $keyId}) RETURN k.sendAsPolicy AS policy`,
      { ownerId, keyId: sender.keyId })
    : await run.run(`MATCH (u:User {id: $ownerId}) RETURN u.connectedAppSendAsPolicy AS policy`, { ownerId });
  const stored = result.records[0]?.get('policy');
  const policy: SendAsPolicy = isSendAsPolicy(stored) ? stored : 'agent';
  if (policyNeedsEntitlement(policy) && !await hasSendAsEntitlement(run, ownerId)) return 'agent';
  return policy;
}

/**
 * The mode for this send. `requested` comes from the body's `sendAs` and is
 * honoured only within the policy; a human session may not send it at all.
 */
export function resolveSendAs(policy: SendAsPolicy, requested: unknown): SendAsMode {
  if (requested !== undefined && requested !== 'agent' && requested !== 'me') {
    throw new SendAsError(400, "sendAs must be 'agent' or 'me'", 'invalid_send_as');
  }
  if (policy === 'agent') {
    if (requested === 'me') throw new SendAsError(403, 'This agent may only send as an agent. Its owner can change that in agent settings.', 'send_as_me_not_allowed');
    return 'agent';
  }
  if (policy === 'me') {
    if (requested === 'agent') throw new SendAsError(403, "This agent may only send as its owner. Its owner can change that in agent settings.", 'send_as_agent_not_allowed');
    return 'me';
  }
  return requested === 'me' ? 'me' : 'agent';
}

/** Owner-only truth for every agent send or edit. Never projected to recipients. */
export async function recordAgentSend(run: Runner, input: {
  ownerId: string; messageId: string; conversationId: string; sender: AgentSender; mode: SendAsMode; action: 'send' | 'edit';
}): Promise<void> {
  await run.run(
    `CREATE (:AgentSendAudit {id: $id, ownerId: $ownerId, messageId: $messageId, conversationId: $conversationId,
       via: $via, agentName: $agentName, keyId: $keyId, sendAs: $mode, action: $action, at: datetime($now)})`,
    {
      id: nanoid(), ownerId: input.ownerId, messageId: input.messageId, conversationId: input.conversationId,
      via: input.sender.via, agentName: input.sender.agentName, keyId: input.sender.keyId ?? null,
      mode: input.mode, action: input.action, now: new Date().toISOString(),
    },
  );
}

export type AgentActivity = {
  messageId: string; conversationId: string; conversationTitle: string | null; preview: string;
  via: string; agentName: string; sendAs: SendAsMode; action: 'send' | 'edit'; at: string;
};

/** The owner's own record of what their agents sent, newest first. */
export async function listAgentActivity(ownerId: string, limit = 50): Promise<AgentActivity[]> {
  const session = getDriver().session();
  try {
    const result = await session.run(
      `MATCH (a:AgentSendAudit {ownerId: $ownerId})
       OPTIONAL MATCH (m:Message {id: a.messageId})
       OPTIONAL MATCH (c:Conversation {id: a.conversationId})
       RETURN a.messageId AS messageId, a.conversationId AS conversationId, c.title AS conversationTitle,
              left(coalesce(m.content, ''), 120) AS preview, a.via AS via, a.agentName AS agentName,
              a.sendAs AS sendAs, a.action AS action, toString(a.at) AS at
       ORDER BY a.at DESC LIMIT $limit`,
      { ownerId, limit: neo4j.int(Math.min(Math.max(limit, 1), 200)) },
    );
    return result.records.map(r => ({
      messageId: r.get('messageId'), conversationId: r.get('conversationId'),
      conversationTitle: r.get('conversationTitle') ?? null, preview: r.get('preview') ?? '',
      via: r.get('via'), agentName: r.get('agentName'), sendAs: r.get('sendAs') === 'me' ? 'me' : 'agent',
      action: r.get('action') === 'edit' ? 'edit' : 'send', at: r.get('at'),
    }));
  } finally {
    await session.close();
  }
}
