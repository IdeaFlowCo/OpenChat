import React from 'react';
import { act, create } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const announce = vi.hoisted(() => vi.fn());
vi.mock('react-native', () => ({
  Text: 'Text', View: 'View', TouchableOpacity: 'TouchableOpacity',
  AccessibilityInfo: { announceForAccessibility: announce },
}));
import { AgentSentChip } from '../../mobile/src/components/AgentSentChip.js';

let root: ReturnType<typeof create> | undefined;
const texts = () => root!.root.findAllByType('Text').map(n => [n.props.children].flat(Infinity).filter(c => typeof c === 'string').join(''));
const render = (message: Record<string, unknown>, me = 'riley') => act(async () => {
  root = create(React.createElement(AgentSentChip, { message, senderName: 'Jacob Cole', currentUserId: me, color: '#555', textStyle: {} }));
});

beforeEach(() => { vi.clearAllMocks(); (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true; });
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT; });

const agentMessage = { senderId: 'jacob', sentByKind: 'agent', sentByAgentName: 'Claude' };

it('shows the AI chip and opens and closes the explanation on tap', async () => {
  await render(agentMessage);
  expect(texts()).toEqual(['AI · sent by Jacob’s agent']);
  const chip = root!.root.findByProps({ testID: 'agent-sent-chip' });
  expect(chip.props.accessibilityState).toEqual({ expanded: false });
  await act(async () => chip.props.onPress());
  expect(texts()[1]).toContain('Jacob may not have written or reviewed it.');
  expect(announce).toHaveBeenCalledWith(expect.stringContaining('Jacob’s agent (Claude)'));
  await act(async () => root!.root.findByProps({ testID: 'agent-sent-chip' }).props.onPress());
  expect(texts()).toHaveLength(1);
});

it('shows nothing for ordinary or deleted messages', async () => {
  await render({ senderId: 'jacob' });
  expect(texts()).toEqual([]);
  await act(async () => root?.unmount());
  await render({ ...agentMessage, deletedAt: '2026-12-01T00:00:00Z' });
  expect(texts()).toEqual([]);
});

it('the owner sees that their own agent sent it', async () => {
  await render(agentMessage, 'jacob');
  expect(texts()).toEqual(['AI · sent by your agent']);
});
