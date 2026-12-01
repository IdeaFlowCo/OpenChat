import type { Request } from 'express';
import { describe, expect, it, vi } from 'vitest';

const principals = vi.hoisted(() => new WeakMap<object, { id: string; scopes: string[]; client?: string }>());
vi.mock('../src/lib/ideaflowConnector.js', () => ({ getConnectorPrincipal: (req: object) => principals.get(req) }));

import { agentSenderFor } from '../src/services/agentSender.js';
import { agentSentLabel } from '../../mobile/src/utils/messageProvenance.js';

const request = (fields: Record<string, unknown> = {}) => ({ body: { sentByKind: 'agent', sentByAgentName: 'Body claim' }, ...fields }) as unknown as Request;

describe('agentSenderFor derives the sender from the credential only', () => {
  it('a human session is never an agent, whatever the body says', () => {
    expect(agentSenderFor(request())).toBeNull();
    expect(agentSenderFor(request({ user: { userId: 'u', embedded: 'unlinked' } }))).toBeNull();
  });
  it('an agent key uses its label', () => {
    expect(agentSenderFor(request({ agentKeyId: 'k1', agentKeyLabel: '  Claude\n  Desktop ' }))).toEqual({ kind: 'agent', via: 'agent_key', agentName: 'Claude Desktop', keyId: 'k1' });
    expect(agentSenderFor(request({ agentKeyId: 'k1' }))).toMatchObject({ agentName: 'OpenChat agent key' });
  });
  it('the Ideaflow connector uses its client name', () => {
    const req = request();
    principals.set(req, { id: 'u', scopes: ['openchat:write'], client: 'claude.ai' });
    expect(agentSenderFor(req)).toEqual({ kind: 'agent', via: 'connector', agentName: 'claude.ai' });
    const unnamed = request();
    principals.set(unnamed, { id: 'u', scopes: [] });
    expect(agentSenderFor(unnamed)).toMatchObject({ agentName: 'Ideaflow connector' });
  });
  it('a connector delegation uses its client id', () => {
    expect(agentSenderFor(request({ connectorDelegation: { clientId: 'noos', connectorUserId: 'c', openChatUserId: 'u', connectorGrantId: 'g' } })))
      .toEqual({ kind: 'agent', via: 'delegation', agentName: 'noos' });
  });
});

describe('agentSentLabel tells recipients and the owner', () => {
  const agentMessage = { senderId: 'jacob', sentByKind: 'agent', sentByAgentName: 'Claude' };
  it('recipients see whose agent sent it and that the person may not have reviewed it', () => {
    expect(agentSentLabel(agentMessage, 'Jacob Cole', 'riley')).toEqual({
      chip: 'AI · sent by Jacob’s agent',
      explanation: 'Jacob’s agent (Claude) sent this on Jacob’s behalf using a connected AI tool. Jacob may not have written or reviewed it.',
    });
  });
  it('the owner sees that their agent sent it', () => {
    expect(agentSentLabel(agentMessage, 'Jacob Cole', 'jacob')?.chip).toBe('AI · sent by your agent');
  });
  it('ordinary messages carry no label', () => {
    expect(agentSentLabel({ senderId: 'jacob' }, 'Jacob Cole', 'riley')).toBeNull();
    expect(agentSentLabel({ senderId: 'jacob', sentByKind: null }, 'Jacob Cole', 'riley')).toBeNull();
  });
});
