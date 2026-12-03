/**
 * Agent API key detail screen (OpenChat-7c9).
 * Navigated to from AgentKeysScreen by tapping a key row.
 *
 * Shows metadata + [View full key] → decrypt & display plaintext.
 * [Copy curl snippet] · [Revoke key]
 */

import { useState, useCallback } from 'react';
import {
  Alert,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { buildAgentSetupBlob } from '../utils/agentSetupBlob';
import { useNavigation, useRoute, useFocusEffect } from '@react-navigation/native';
import { useTheme } from '../contexts/ThemeContext';
import { api, AgentKey, OPENCHAT_URL, type SendAsPolicy } from '../api/client';
import { getColors } from '../theme/colors';
import { McpSetupCard } from '../components/McpSetupCard';
import { SendAsPolicyPicker } from '../components/SendAsSettings';
import type { NavProp, RouteProps } from '../navigation/types';

function timeAgo(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  return `${d}d ago`;
}

export function AgentKeyDetailScreen() {
  const navigation = useNavigation<NavProp<'AgentKeyDetail'>>();
  const route = useRoute<RouteProps<'AgentKeyDetail'>>();
  const { keyId } = route.params;
  const { scheme } = useTheme();
  const c = getColors(scheme);

  const [key, setKey] = useState<AgentKey | null>(null);
  const [plainKey, setPlainKey] = useState<string | null>(null);
  const [copying, setCopying] = useState(false);
  const [copyStatus, setCopyStatus] = useState('');
  const [revoking, setRevoking] = useState(false);
  const [contextEnabled, setContextEnabled] = useState<boolean | null>(null);
  const [contextBusy, setContextBusy] = useState(false);
  const [contextError, setContextError] = useState('');
  const loadContextPreference = useCallback(async () => {
    setContextError('');
    try { setContextEnabled((await api.getContextAgentPreferences(keyId)).enabled); }
    catch { setContextError('Could not load Context request preference.'); }
  }, [keyId]);
  useFocusEffect(useCallback(() => { void loadContextPreference(); }, [loadContextPreference]));
  const toggleContext = async () => {
    if (contextBusy || contextEnabled === null) return;
    setContextBusy(true); setContextError('');
    try { setContextEnabled((await api.setContextAgentPreferences(keyId, !contextEnabled)).enabled); }
    catch (e) { setContextError(e instanceof Error ? e.message : 'Could not update preference.'); }
    finally { setContextBusy(false); }
  };

  const [sendAsEntitled, setSendAsEntitled] = useState<boolean | null>(null);
  const [sendAsBusy, setSendAsBusy] = useState(false);
  const [sendAsError, setSendAsError] = useState('');
  const loadSendAs = useCallback(() => {
    setSendAsError('');
    api.getSendAsSettings().then(s => setSendAsEntitled(s.entitled))
      .catch(() => setSendAsError('Could not load sending settings.'));
  }, []);
  useFocusEffect(loadSendAs);
  const changeSendAs = async (policy: SendAsPolicy) => {
    setSendAsBusy(true); setSendAsError('');
    try { const saved = await api.setAgentKeySendAs(keyId, policy); setKey(k => k ? { ...k, sendAsPolicy: saved.sendAsPolicy ?? policy } : k); }
    catch (e) { setSendAsError(e instanceof Error ? e.message : 'Could not save.'); }
    finally { setSendAsBusy(false); }
  };

  const load = useCallback(async () => {
    try {
      const keys = await api.listAgentKeys();
      const found = keys.find((k) => k.id === keyId);
      if (found) setKey(found);
    } catch {
      /* ignore */
    }
  }, [keyId]);

  useFocusEffect(useCallback(() => { void load(); }, [load]));

  const getPlainKey = async () => plainKey ?? (await api.revealAgentKey(keyId)).key;

  const handleReveal = async () => {
    try {
      setPlainKey(await getPlainKey());
    } catch (err) {
      Alert.alert('Could not reveal key', err instanceof Error ? err.message : 'Please try again.');
    }
  };

  const handleCopy = async (format: 'key' | 'curl' | 'setup') => {
    if (copying) return;
    setCopying(true);
    setCopyStatus('');
    try {
      const value = await getPlainKey();
      const text = format === 'setup' ? buildAgentSetupBlob(value, OPENCHAT_URL)
        : format === 'curl' ? `curl -H "Authorization: Bearer ${value}" ${OPENCHAT_URL}/api/chat/conversations`
        : value;
      const copied = await Clipboard.setStringAsync(text);
      if (!copied) throw new Error('Clipboard unavailable. Use View full key to select and copy it.');
      setCopyStatus(format === 'setup' ? 'Setup copied using this existing key.' : 'Copied. You can copy this key again anytime.');
    } catch (err) {
      Alert.alert('Could not copy', err instanceof Error ? err.message : 'Please try again.');
    } finally {
      setCopying(false);
    }
  };

  const handleRevoke = () => {
    Alert.alert(
      'Revoke key?',
      `"${key?.name ?? 'This key'}" will be permanently revoked. All requests using it will fail immediately.`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Revoke',
          style: 'destructive',
          onPress: async () => {
            setRevoking(true);
            try {
              await api.revokeAgentKey(keyId);
              navigation.goBack();
            } catch (err) {
              Alert.alert('Error', err instanceof Error ? err.message : 'Failed to revoke key');
            } finally {
              setRevoking(false);
            }
          },
        },
      ]
    );
  };

  if (!key) {
    return (
      <View style={[styles.root, { backgroundColor: c.background, alignItems: 'center', justifyContent: 'center' }]}>
        <Text style={{ color: c.textMetadata }}>Loading…</Text>
      </View>
    );
  }

  const revoked = !!key.revokedAt;

  return (
    <ScrollView style={[styles.root, { backgroundColor: c.background }]} contentContainerStyle={styles.content}>
      {/* Name + revoked badge */}
      <View style={styles.titleRow}>
        <Text style={[styles.keyName, { color: c.textPrimary }]}>{key.name}</Text>
        {revoked && (
          <View style={[styles.badge, { backgroundColor: c.dangerMuted }]}>
            <Text style={[styles.badgeText, { color: c.danger }]}>Revoked</Text>
          </View>
        )}
      </View>

      {/* Metadata */}
      <View style={[styles.metaCard, { backgroundColor: c.surface, borderColor: c.border }]}>
        <MetaRow label="Prefix" value={`${key.keyPrefix}…`} mono c={c} />
        <MetaRow label="Scopes" value={key.scopes?.join(', ') ?? '—'} c={c} />
        <MetaRow label="Created" value={timeAgo(key.createdAt)} c={c} />
        <MetaRow label="Last used" value={key.lastUsedAt ? timeAgo(key.lastUsedAt) : 'Never'} c={c} />
        {key.expiresAt && <MetaRow label="Expires" value={timeAgo(key.expiresAt)} c={c} />}
        {key.agentName && <MetaRow label="Agent" value={key.agentName} c={c} />}
      </View>

      {!revoked && <View style={[styles.metaCard, { backgroundColor: c.surface, borderColor: c.border }]}>
        <Text style={{ color: c.textPrimary, fontWeight: '600', marginBottom: 6 }}>Receive Context requests</Text>
        <Text style={{ color: c.textMetadata, fontSize: 13 }}>Lets this agent poll requests from your conversations. It does not automatically send messages or share private notes.</Text>
        <TouchableOpacity accessibilityRole="switch" accessibilityState={{ checked: contextEnabled === true, disabled: contextBusy || contextEnabled === null }} disabled={contextBusy || contextEnabled === null} onPress={() => void toggleContext()} style={{ minHeight: 44, justifyContent: 'center' }}>
          <Text style={{ color: c.primary }}>{contextBusy ? 'Saving…' : contextEnabled === null ? 'Loading…' : contextEnabled ? 'On · Turn off' : 'Off · Turn on'}</Text>
        </TouchableOpacity>
        {!!contextError && <><Text accessibilityRole="alert" style={{ color: c.danger }}>{contextError}</Text><TouchableOpacity accessibilityRole="button" onPress={() => void loadContextPreference()} style={{ minHeight: 44, justifyContent: 'center' }}><Text style={{ color: c.primary }}>Retry preference</Text></TouchableOpacity></>}
      </View>}

      {!revoked && <View style={[styles.metaCard, { backgroundColor: c.surface, borderColor: c.border }]}>
        <SendAsPolicyPicker title="This agent sends messages" policy={key.sendAsPolicy ?? 'agent'} entitled={sendAsEntitled}
          busy={sendAsBusy} error={sendAsError} onChange={p => void changeSendAs(p)} onRetry={loadSendAs} c={c} />
      </View>}

      {/* Revealed key */}
      {plainKey && (
        <View style={[styles.codeBox, { backgroundColor: c.surfaceElevated, borderColor: c.border }]}>
          <Text style={[styles.codeText, { color: c.textPrimary }]} selectable>
            {plainKey}
          </Text>
          <TouchableOpacity
            onPress={() => void handleCopy('key')}
            disabled={copying}
            accessibilityRole="button"
            style={{ marginTop: 8 }}
          >
            <Text style={{ color: c.primary, fontSize: 13, fontWeight: '600' }}>Copy</Text>
          </TouchableOpacity>
        </View>
      )}

      {/* Actions */}
      {!revoked && (
        <>
          <Text style={{ color: c.textMetadata }}>Copy this existing key anytime. Copying does not create or replace a key.</Text>
          <TouchableOpacity
            style={[styles.actionBtn, { backgroundColor: c.primary, borderColor: c.primary }]}
            onPress={() => void handleCopy('key')}
            disabled={copying}
            accessibilityRole="button"
          >
            <Text style={[styles.actionBtnText, { color: c.onPrimary }]}>{copying ? 'Copying…' : 'Copy API key'}</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.actionBtn, { backgroundColor: c.surface, borderColor: c.border }]}
            onPress={() => void handleCopy('setup')}
            disabled={copying}
            accessibilityRole="button"
          >
            <Text style={[styles.actionBtnText, { color: c.textPrimary }]}>Copy setup with this key</Text>
          </TouchableOpacity>
          {!!copyStatus && <Text accessibilityLiveRegion="polite" style={{ color: c.textMetadata }}>{copyStatus}</Text>}
          {!plainKey && (
            <TouchableOpacity
              style={[styles.actionBtn, { backgroundColor: c.surface, borderColor: c.border }]}
              onPress={handleReveal}
              accessibilityRole="button"
              activeOpacity={0.7}
            >
              <Text style={[styles.actionBtnText, { color: c.textPrimary }]}>View full key</Text>
            </TouchableOpacity>
          )}

          <TouchableOpacity
            style={[styles.actionBtn, { backgroundColor: c.surface, borderColor: c.border }]}
            onPress={() => void handleCopy('curl')}
            disabled={copying}
            accessibilityRole="button"
            activeOpacity={0.7}
          >
            <Text style={[styles.actionBtnText, { color: c.textPrimary }]}>Copy curl snippet</Text>
          </TouchableOpacity>

          {/* Bi-directional MCP setup snippets. Pre-fills with the real key
              once the user has tapped "View full key", otherwise placeholders. */}
          <McpSetupCard apiKey={plainKey} getApiKey={getPlainKey} showQuickSetup={false} />

          <TouchableOpacity
            style={[styles.actionBtn, { backgroundColor: c.dangerMuted, borderColor: c.danger }]}
            onPress={handleRevoke}
            disabled={revoking}
            activeOpacity={0.7}
          >
            <Text style={[styles.actionBtnText, { color: c.danger }]}>
              {revoking ? 'Revoking…' : 'Revoke key'}
            </Text>
          </TouchableOpacity>
        </>
      )}
    </ScrollView>
  );
}

function MetaRow({
  label,
  value,
  mono = false,
  c,
}: {
  label: string;
  value: string;
  mono?: boolean;
  c: ReturnType<typeof getColors>;
}) {
  return (
    <View style={[styles.metaRow, { borderBottomColor: c.divider }]}>
      <Text style={[styles.metaLabel, { color: c.textSecondary }]}>{label}</Text>
      <Text style={[styles.metaValue, { color: c.textPrimary, fontFamily: mono ? 'Courier' : undefined }]}>
        {value}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  content: { padding: 20, gap: 12 },
  titleRow: { flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 4 },
  keyName: { fontSize: 20, fontWeight: '700', flex: 1 },
  badge: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: 6 },
  badgeText: { fontSize: 11, fontWeight: '700' },
  metaCard: {
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  metaRow: {
    flexDirection: 'row',
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    gap: 12,
  },
  metaLabel: { fontSize: 13, width: 80 },
  metaValue: { fontSize: 14, flex: 1 },
  codeBox: {
    padding: 14,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  codeText: { fontSize: 13, fontFamily: 'Courier' },
  actionBtn: {
    paddingVertical: 14,
    paddingHorizontal: 16,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
  },
  actionBtnText: { fontSize: 16, fontWeight: '600' },
});
