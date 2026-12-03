import type { Request } from 'express';
import { getConnectorPrincipal } from '../lib/ideaflowConnector.js';

/**
 * Who actually sent a message on the owner's behalf.
 *
 * Derived ONLY from the authentication path of the request, never from the
 * request body, so a client cannot claim or hide it:
 *   - an OpenChat agent key (`oc_…`, resolveActor) → its owner-chosen label;
 *   - the Ideaflow connector (MCP via the Ideaflow hub) → its client name;
 *   - an `ocd_` connector delegation → its client id.
 * A direct human session (including embedded Unlinked/Vision sessions) is not
 * an agent and returns null.
 */
export type AgentSender = {
  kind: 'agent';
  via: 'agent_key' | 'connector' | 'delegation';
  agentName: string;
  /** Internal: the agent key, for the owner's policy and private audit only. Never stored on a message. */
  keyId?: string;
};

function cleanName(raw: unknown, fallback: string): string {
  const name = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim().slice(0, 80) : '';
  return name || fallback;
}

export function agentSenderFor(req: Request): AgentSender | null {
  if (req.agentKeyId) {
    return { kind: 'agent', via: 'agent_key', agentName: cleanName(req.agentKeyLabel, 'OpenChat agent key'), keyId: req.agentKeyId };
  }
  const principal = getConnectorPrincipal(req);
  if (principal) {
    return { kind: 'agent', via: 'connector', agentName: cleanName(principal.client, 'Ideaflow connector') };
  }
  if (req.connectorDelegation) {
    return { kind: 'agent', via: 'delegation', agentName: cleanName(req.connectorDelegation.clientId, 'Connected app') };
  }
  return null;
}
