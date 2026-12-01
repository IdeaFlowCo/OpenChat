import { useCallback, useState } from 'react';
import { Text, TouchableOpacity, View } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { api, type AgentActivity, type SendAsPolicy } from '../api/client';
import type { getColors } from '../theme/colors';
import { radius, type } from '../theme/tokens';
import { agentActivityLine, sendAsPolicyOptions } from '../utils/agentSendAs';

type Colors = ReturnType<typeof getColors>;

/** Owner setting: what this agent (or connected apps) may send as. */
export function SendAsPolicyPicker({ title, policy, entitled, busy, error, onChange, onRetry, c }: {
  title: string; policy: SendAsPolicy | null; entitled: boolean | null; busy: boolean; error: string;
  onChange: (policy: SendAsPolicy) => void; onRetry?: () => void; c: Colors;
}) {
  const options = sendAsPolicyOptions(entitled === true);
  return (
    <View accessibilityRole="radiogroup" accessibilityLabel={title} style={{ padding: 14, gap: 4 }}>
      <Text style={{ color: c.textPrimary, fontWeight: '600' }}>{title}</Text>
      {options.map(option => {
        const selected = policy === option.policy;
        const disabled = busy || policy === null || option.disabled;
        return (
          <TouchableOpacity
            key={option.policy}
            testID={`send-as-${option.policy}`}
            accessibilityRole="radio"
            accessibilityState={{ checked: selected, disabled }}
            accessibilityHint={option.disabled && entitled === false ? 'Premium feature, not included in your plan' : undefined}
            disabled={disabled}
            onPress={() => { if (!selected) onChange(option.policy); }}
            style={{ minHeight: 44, paddingVertical: 6, flexDirection: 'row', gap: 10, alignItems: 'flex-start', opacity: option.disabled ? 0.55 : 1 }}
          >
            <Text importantForAccessibility="no" accessibilityElementsHidden style={{ ...type.body, color: selected ? c.primary : c.textMetadata, width: 18 }}>{selected ? '●' : '○'}</Text>
            <View style={{ flex: 1 }}>
              <Text style={{ color: c.textPrimary, fontWeight: selected ? '600' : '400' }}>
                {option.title}{option.premium ? '  · Premium' : ''}
              </Text>
              <Text style={{ ...type.label, fontWeight: '400', color: c.textMetadata }}>{option.detail}</Text>
            </View>
          </TouchableOpacity>
        );
      })}
      {entitled === false && policy !== null && policy !== 'agent' && (
        <Text accessibilityLiveRegion="polite" style={{ color: c.danger }}>Premium has ended, so this sends as your agent until it is renewed.</Text>
      )}
      <Text accessibilityLiveRegion="polite" style={{ color: c.textMetadata }}>{busy ? 'Saving…' : ''}</Text>
      {!!error && <Text accessibilityRole="alert" style={{ color: c.danger }}>{error}</Text>}
      {!!error && onRetry && (
        <TouchableOpacity accessibilityRole="button" onPress={onRetry} style={{ minHeight: 44, justifyContent: 'center' }}>
          <Text style={{ color: c.primary }}>Reload settings</Text>
        </TouchableOpacity>
      )}
    </View>
  );
}

/**
 * The owner's own view: the connected-app setting and what agents sent,
 * including messages sent as the owner (which recipients cannot tell).
 */
export function AgentSendAsOverview({ c }: { c: Colors }) {
  const [entitled, setEntitled] = useState<boolean | null>(null);
  const [policy, setPolicy] = useState<SendAsPolicy | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [activity, setActivity] = useState<AgentActivity[] | null>(null);
  const [activityError, setActivityError] = useState(false);
  const load = useCallback(async () => {
    setError(''); setActivityError(false);
    await Promise.all([
      api.getSendAsSettings()
        .then(settings => { setEntitled(settings.entitled); setPolicy(settings.connectedAppPolicy); })
        .catch(() => setError('Could not load agent sending settings.')),
      api.listAgentActivity(20).then(recent => setActivity(recent.activity)).catch(() => setActivityError(true)),
    ]);
  }, []);
  useFocusEffect(useCallback(() => { void load(); }, [load]));
  const change = async (next: SendAsPolicy) => {
    setBusy(true); setError('');
    try { const saved = await api.setConnectedAppSendAs(next); setPolicy(saved.connectedAppPolicy); setEntitled(saved.entitled); }
    catch (e) { setError(e instanceof Error ? e.message : 'Could not save.'); }
    finally { setBusy(false); }
  };
  return (
    <View style={{ marginHorizontal: 16, marginTop: 8, borderRadius: radius.md, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface }}>
      <SendAsPolicyPicker title="Connected apps send messages" policy={policy} entitled={entitled} busy={busy} error={error} onChange={next => void change(next)} onRetry={() => void load()} c={c} />
      <View style={{ paddingHorizontal: 14, paddingBottom: 14, gap: 8 }}>
        <Text style={{ color: c.textPrimary, fontWeight: '600' }}>Sent by your agents</Text>
        <Text style={{ ...type.label, fontWeight: '400', color: c.textMetadata }}>Only you can see this list.</Text>
        {activityError ? <Text accessibilityRole="alert" style={{ color: c.danger }}>Could not load this list.</Text>
          : activity === null ? null : activity.length === 0
          ? <Text style={{ color: c.textMetadata }}>Nothing yet.</Text>
          : activity.map(item => (
            <View key={`${item.messageId}-${item.action}-${item.at}`} testID="agent-activity-row">
              <Text style={{ ...type.label, color: c.textPrimary, fontWeight: '600' }}>{agentActivityLine(item)}</Text>
              <Text numberOfLines={2} style={{ ...type.label, fontWeight: '400', color: c.textMetadata }}>
                {item.conversationTitle ? `${item.conversationTitle} · ` : ''}{item.preview || 'Message removed'}
              </Text>
            </View>
          ))}
      </View>
    </View>
  );
}
