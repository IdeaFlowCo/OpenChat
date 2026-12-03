import { describe, expect, it } from 'vitest';
import { resolveSendAs, SendAsError, sentAsOwnerMessageId } from '../src/services/agentSendAs.js';
import { parseClientMessageId } from '../src/services/messageId.js';
import { agentActivityLine, sendAsPolicyOptions } from '../../mobile/src/utils/agentSendAs.js';

const code = (fn: () => unknown) => { try { fn(); return null; } catch (e) { return e instanceof SendAsError ? [e.status, e.code] : e; } };

describe('resolveSendAs honours sendAs only within the owner policy', () => {
  it('always as agent (default, free)', () => {
    expect(resolveSendAs('agent', undefined)).toBe('agent');
    expect(resolveSendAs('agent', 'agent')).toBe('agent');
    expect(code(() => resolveSendAs('agent', 'me'))).toEqual([403, 'send_as_me_not_allowed']);
  });
  it('agent chooses', () => {
    expect(resolveSendAs('choose', undefined)).toBe('agent');
    expect(resolveSendAs('choose', 'agent')).toBe('agent');
    expect(resolveSendAs('choose', 'me')).toBe('me');
  });
  it('always as me', () => {
    expect(resolveSendAs('me', undefined)).toBe('me');
    expect(resolveSendAs('me', 'me')).toBe('me');
    expect(code(() => resolveSendAs('me', 'agent'))).toEqual([403, 'send_as_agent_not_allowed']);
  });
  it('rejects anything else', () => {
    for (const bad of [null, '', 'ME', 'human', 1, true, {}]) {
      for (const policy of ['agent', 'choose', 'me'] as const) {
        expect(code(() => resolveSendAs(policy, bad))).toEqual([400, 'invalid_send_as']);
      }
    }
  });
});

describe('sentAsOwnerMessageId', () => {
  it('is stable, ordinary-looking and distinct per retry key', () => {
    const a = sentAsOwnerMessageId('ocd_' + 'a'.repeat(64));
    expect(a).toBe(sentAsOwnerMessageId('ocd_' + 'a'.repeat(64)));
    expect(a).toMatch(/^[A-Za-z0-9_-]{21}$/);
    expect(parseClientMessageId(a).ok).toBe(true);
    expect(sentAsOwnerMessageId('ocu_' + 'a'.repeat(64))).not.toBe(a);
  });
});

describe('owner settings copy', () => {
  it('premium options are disabled without the entitlement; as-agent stays free', () => {
    expect(sendAsPolicyOptions(false).map(o => [o.policy, o.premium, o.disabled])).toEqual([
      ['agent', false, false], ['choose', true, true], ['me', true, true]]);
    expect(sendAsPolicyOptions(true).every(o => !o.disabled)).toBe(true);
  });
  it('the owner activity line says when an agent sent as them', () => {
    expect(agentActivityLine({ agentName: 'Claude', sendAs: 'me', action: 'send' })).toBe('Claude sent this as you');
    expect(agentActivityLine({ agentName: 'Claude', sendAs: 'agent', action: 'edit' })).toBe('Claude edited this as your agent');
  });
});
