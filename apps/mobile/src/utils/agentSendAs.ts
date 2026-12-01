import type { AgentActivity, SendAsPolicy } from '../api/client';

/** The three owner choices for what an agent may send as. 'agent' is free. */
export function sendAsPolicyOptions(entitled: boolean): Array<{
  policy: SendAsPolicy; title: string; detail: string; premium: boolean; disabled: boolean;
}> {
  return [
    { policy: 'agent', title: 'Always as your agent', premium: false, disabled: false,
      detail: 'People see “AI · sent by your agent” on every message it sends.' },
    { policy: 'choose', title: 'Agent chooses each time', premium: true, disabled: !entitled,
      detail: 'It may send as your agent or as you. You can always see which below.' },
    { policy: 'me', title: 'Always as you', premium: true, disabled: !entitled,
      detail: 'Its messages look like yours to everyone else. Only you can see they came from your agent.' },
  ];
}

/** One line in the owner's own activity list. Never shown to anyone else. */
export function agentActivityLine(item: Pick<AgentActivity, 'agentName' | 'sendAs' | 'action'>): string {
  const verb = item.action === 'edit' ? 'edited' : 'sent';
  return item.sendAs === 'me'
    ? `${item.agentName} ${verb} this as you`
    : `${item.agentName} ${verb} this as your agent`;
}
