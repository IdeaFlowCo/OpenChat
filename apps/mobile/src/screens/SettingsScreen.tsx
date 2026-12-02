import { radius, type } from '../theme/tokens';
import { TranslationControls } from '../components/TranslationControls';
import { ConnectAgentLink } from '../components/ConnectAgentLink';
/**
 * Settings screen — theme toggle (OpenChat-bji), expo-secure-store status
 * (OpenChat-ghr), notifications permission UI (OpenChat-jzc), and the
 * Account card (Edit profile / email / Sign out). Reached via Profile ›
 * Settings (the avatar is the "Me" door on every width) and ⌘, on desktop.
 *
 * Designed so the surface is easy to extend: add a new row, the screen
 * just grows downward. Sign out stays in the top Account card, not at the
 * bottom of the scroll, so it is found without scrolling (OpenChat-3ar0).
 */

import { useCallback, useState } from 'react';
import { ActivityIndicator, Alert, Clipboard, Linking, Modal, Platform, ScrollView, Share, StyleSheet, Switch, Text, TextInput, TouchableOpacity, View } from 'react-native';
import QRCode from 'react-native-qrcode-svg';
import * as Notifications from 'expo-notifications';
import * as Updates from 'expo-updates';
import Constants from 'expo-constants';
import * as Device from 'expo-device';
import { useFocusEffect } from '@react-navigation/native';
import { useNavigation } from '@react-navigation/native';
import { useTheme, ThemePref } from '../contexts/ThemeContext';
import { useLinksAsTyped } from '../services/linkDisplay';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useChat } from '../contexts/ChatContext';
import { useSocialExperience, type LayoutPreference } from '../contexts/SocialExperienceContext';
import { api, clearSession, ExportRangeKey, OPENCHAT_URL } from '../api/client';
import { buildAgentSetupBlob } from '../utils/agentSetupBlob';
import { getColors } from '../theme/colors';
import type { NavProp } from '../navigation/types';
import { registerForPushNotificationsAsync } from '../services/notifications';
import { getDeliveryReportsEnabled, setDeliveryReportsEnabled } from '../services/deliveryReportPreference';
import { ExportSheet } from '../components/ExportSheet';
import { FeedbackModal } from '../components/FeedbackModal';
import { openWitFeedback } from '../services/witWidget';
import { submitNativeFeedback, type FeedbackScreenshot } from '../services/witNativeFeedback';
import { saveJsonDownload } from '../services/exportDownload';
import { describeDesktopUpdate, useDesktopShell } from '../services/desktopShell';
import { AppStamp } from '../components/AppStamp';
import { AppIcon } from '../components/AppIcon';
import { isPlaceholderEmail } from '../utils/email';

const OPTIONS: { value: ThemePref; label: string; hint: string }[] = [
  { value: 'system', label: 'System', hint: 'Follow your device' },
  { value: 'light', label: 'Light', hint: '' },
  { value: 'dark', label: 'Dark', hint: '' },
];

type NotifStatus = 'granted' | 'denied' | 'undetermined' | 'unknown';

export function SettingsScreen() {
  const navigation = useNavigation<NavProp<'Settings'>>();
  const { preference, setPreference, scheme } = useTheme();
  const [linksAsTyped, setLinksAsTyped] = useLinksAsTyped();
  const { currentUser, isConnected, signOut } = useChat();
  const {
    preferences: socialPreferences,
    layoutPreference,
    storiesCollapsed,
    setExperienceMode,
    setNetworkPaused,
    setLayoutPreference,
    setStoriesCollapsed,
  } = useSocialExperience();
  const c = getColors(scheme);
  const [savingExperience, setSavingExperience] = useState(false);

  const switchExperience = useCallback(async (mode: 'enhanced' | 'simple', pauseNetwork = false) => {
    if (savingExperience || socialPreferences.experienceMode === mode) return;
    setSavingExperience(true);
    try {
      await setExperienceMode(mode, pauseNetwork);
    } catch (err) {
      Alert.alert('Could not change experience', err instanceof Error ? err.message : 'Please try again.');
    } finally {
      setSavingExperience(false);
    }
  }, [savingExperience, setExperienceMode, socialPreferences.experienceMode]);

  const chooseSimpleExperience = useCallback(() => {
    Alert.alert(
      'Switch to Simple chat?',
      'Stories and coordination controls will be hidden. Human-visible Stories stay active until they expire. Your data is preserved. What should happen to quiet searches?',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Keep searches active', onPress: () => void switchExperience('simple', false) },
        { text: 'Pause searches and switch', style: 'destructive', onPress: () => void switchExperience('simple', true) },
      ],
    );
  }, [switchExperience]);

  const toggleNetworkPause = useCallback(async () => {
    setSavingExperience(true);
    try {
      await setNetworkPaused(!socialPreferences.networkPaused);
    } catch (err) {
      Alert.alert('Could not update quiet searches', err instanceof Error ? err.message : 'Please try again.');
    } finally {
      setSavingExperience(false);
    }
  }, [setNetworkPaused, socialPreferences.networkPaused]);

  // Account deletion (OpenChat-nhy)
  const [showMore, setShowMore] = useState(false);
  const [deleteModalVisible, setDeleteModalVisible] = useState(false);
  const [deleteConfirmText, setDeleteConfirmText] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [exportSheetVisible, setExportSheetVisible] = useState(false);
  const [exportBusyRange, setExportBusyRange] = useState<ExportRangeKey | null>(null);

  // One-click "Copy agent setup" (openchat-bbr): mints a key + copies the
  // tool-less paste-anywhere REST blob. No navigation, no reveal step.
  const [mintingSetup, setMintingSetup] = useState(false);
  const handleCopyAgentSetup = useCallback(async () => {
    if (mintingSetup) return;
    setMintingSetup(true);
    try {
      const result = await api.createAgentKey({
        name: `Quick setup ${new Date().toISOString().slice(0, 10)}`,
        scopes: ['read', 'write'],
      });
      const blob = buildAgentSetupBlob(result.key, OPENCHAT_URL);
      Clipboard.setString(blob);
      Alert.alert(
        'Agent setup copied',
        'A fresh API key and setup instructions are copied. Paste into an agent with HTTP tools. It can read and post messages or context on your behalf.'
      );
    } catch (err) {
      Alert.alert(
        'Could not create setup',
        err instanceof Error ? err.message : 'Failed to mint an agent key. Please try again.'
      );
    } finally {
      setMintingSetup(false);
    }
  }, [mintingSetup]);

  // Send feedback -> server creates a WorldIssueTracker issue (oc8.3).
  // A cross-platform modal (FeedbackModal) replaces Alert.prompt, which only
  // iOS implements — Android and web previously had no in-app path at all
  // (OpenChat-k9hj).
  const [sendingFeedback, setSendingFeedback] = useState(false);
  const [feedbackModalVisible, setFeedbackModalVisible] = useState(false);
  const handleSendFeedback = useCallback(() => {
    if (process.env.EXPO_PUBLIC_WIT_PRODUCT_FEEDBACK === 'on') {
      Linking.openURL('https://worldissuetracker.com/feedback/send/openchat').catch(() => Alert.alert('Couldn’t open feedback', 'Try again in a moment.'));
      return;
    }
    // Web (/app): the WIT panel opens in place with a verified sender.
    if (openWitFeedback()) return;
    setFeedbackModalVisible(true);
  }, []);
  // Native: files straight to WIT's openchat-feedback board with a verified
  // `wfb1.` sender token (julr.11); falls back to anonymous if none.
  const handleSubmitFeedback = useCallback(async (text: string, anonymous: boolean, screenshot: FeedbackScreenshot | null) => {
    setSendingFeedback(true);
    try {
      const build = Platform.OS === 'ios'
        ? Constants.platform?.ios?.buildNumber ?? Constants.expoConfig?.ios?.buildNumber
        : Constants.expoConfig?.android?.versionCode;
      const { issueUrl, verified, attachmentError } = await submitNativeFeedback({
        message: text,
        anonymous,
        screenshot,
        context: {
          app: 'OpenChat',
          version: Constants.expoConfig?.version ?? '?',
          build: build != null ? String(build) : null,
          source: 'Settings',
          device: `${Device.modelName ?? 'Unknown device'}, ${Device.osName ?? Platform.OS} ${Device.osVersion ?? String(Platform.Version)}`,
          platform: Platform.OS,
        },
      });
      setFeedbackModalVisible(false);
      const name = currentUser?.name?.trim();
      const as = verified ? (name ? ` as ${name}` : '') : ' anonymously';
      const shotNote = attachmentError ? '\n\nThe screenshot couldn’t be attached.' : '';
      Alert.alert('Sent', `Thanks — your feedback was sent${as}.${shotNote}${issueUrl ? `\n\n${issueUrl}` : ''}`);
    } catch (err) {
      Alert.alert(
        'Couldn’t send feedback',
        err instanceof Error ? err.message : 'Please try again later.'
      );
    } finally {
      setSendingFeedback(false);
    }
  }, [currentUser?.name]);

  const handleDeleteAccount = useCallback(() => {
    // First confirmation alert
    Alert.alert(
      'Delete your account?',
      'This deletes your profile and replaces your sent messages with \'Message deleted\'. This cannot be undone.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: () => {
            // Second confirmation: iOS uses Alert.prompt; Android uses modal
            if (Platform.OS === 'ios') {
              Alert.prompt(
                'Type DELETE to confirm',
                'Enter DELETE to permanently delete your account.',
                async (input) => {
                  if (input !== 'DELETE') return;
                  setDeleting(true);
                  try {
                    await api.deleteAccount();
                    await signOut();
                  } catch (err) {
                    Alert.alert('Error', err instanceof Error ? err.message : 'Failed to delete account.');
                  } finally {
                    setDeleting(false);
                  }
                },
                'plain-text'
              );
            } else {
              // Android fallback: modal with TextInput
              setDeleteConfirmText('');
              setDeleteModalVisible(true);
            }
          },
        },
      ]
    );
  }, [signOut]);

  const handleDeleteConfirmAndroid = useCallback(async () => {
    if (deleteConfirmText !== 'DELETE') {
      Alert.alert('Incorrect', 'You must type DELETE exactly.');
      return;
    }
    setDeleteModalVisible(false);
    setDeleting(true);
    try {
      await api.deleteAccount();
      await signOut();
    } catch (err) {
      Alert.alert('Error', err instanceof Error ? err.message : 'Failed to delete account.');
    } finally {
      setDeleting(false);
    }
  }, [deleteConfirmText, signOut]);

  // Notification permission status — re-polled whenever this screen gains
  // focus, so if the user toggles iOS Settings → OpenChat → Notifications
  // and returns to the app, we reflect the new state without a restart.
  const [notifStatus, setNotifStatus] = useState<NotifStatus>('unknown');
  const refreshNotif = useCallback(async () => {
    if (Platform.OS === 'web') return;
    try {
      const s = await Notifications.getPermissionsAsync();
      // expo-notifications PermissionStatus is one of granted/denied/undetermined.
      setNotifStatus(s.status as NotifStatus);
    } catch {
      setNotifStatus('unknown');
    }
  }, []);
  useFocusEffect(useCallback(() => { void refreshNotif(); }, [refreshNotif]));

  const deliveryAccount = currentUser?.userId;
  const [deliveryPreference, setDeliveryPreference] = useState<{ userId: string; enabled: boolean }>();
  const [savingDeliveryPreference, setSavingDeliveryPreference] = useState(false);
  const deliveryReportsEnabled = deliveryPreference?.userId === deliveryAccount && deliveryPreference?.enabled === true;
  useFocusEffect(useCallback(() => {
    if (Platform.OS === 'web' || !deliveryAccount) return;
    let active = true;
    void getDeliveryReportsEnabled(deliveryAccount).then(
      enabled => { if (active) setDeliveryPreference({ userId: deliveryAccount, enabled }); },
      () => { if (active) setDeliveryPreference(undefined); },
    );
    return () => { active = false; };
  }, [deliveryAccount]));

  const changeDeliveryReports = async (enabled: boolean) => {
    if (!deliveryAccount || savingDeliveryPreference) return;
    setSavingDeliveryPreference(true);
    try {
      await setDeliveryReportsEnabled(deliveryAccount, enabled);
      setDeliveryPreference({ userId: deliveryAccount, enabled });
    } catch {
      Alert.alert('Could not save delivery reports preference');
    } finally {
      setSavingDeliveryPreference(false);
    }
  };

  const handleEnableNotifications = useCallback(async () => {
    // First-time path (undetermined): triggers the iOS prompt via
    // registerForPushNotificationsAsync, which also POSTs the resulting
    // Expo token to the server. Refresh the displayed status after.
    await registerForPushNotificationsAsync();
    await refreshNotif();
  }, [refreshNotif]);

  const handleOpenSystemSettings = useCallback(() => {
    // iOS won't re-prompt after denial — user has to flip the toggle in
    // iOS Settings → OpenChat → Notifications. Deep-link them there.
    void Linking.openSettings();
  }, []);

  const handleAccountExport = useCallback(async (range: ExportRangeKey) => {
    if (!isConnected || exportBusyRange) return;
    setExportBusyRange(range);
    try {
      const download = await api.exportAccount(range);
      const filename = await saveJsonDownload(download.filename, download.text);
      setExportSheetVisible(false);
      Alert.alert('Export ready', `${filename} has been prepared.`);
    } catch (err) {
      Alert.alert(
        'Export failed',
        !isConnected
          ? 'OpenChat is offline. Reconnect, then try the export again.'
          : err instanceof Error
            ? err.message
            : 'Could not export your account data.'
      );
    } finally {
      setExportBusyRange(null);
    }
  }, [exportBusyRange, isConnected]);

  // ── App / update provenance (openchat-3jq.3) ──────────────────────────────
  // Surface version + build number + OTA update channel so support can ask
  // "what version are you on?" and get a precise answer. expo-updates exposes
  // the running channel/runtimeVersion/updateId; expo-constants the native
  // version + build number. All read-only.
  const appVersion = Constants.expoConfig?.version ?? '?';
  const buildNumber =
    Constants.expoConfig?.ios?.buildNumber ??
    (Constants.expoConfig?.android?.versionCode != null
      ? String(Constants.expoConfig.android.versionCode)
      : undefined) ??
    '?';
  // expo-updates: channel (production/preview/development), runtimeVersion, and
  // the active update id. isEmbeddedLaunch => running the bundled JS (no OTA
  // applied yet); otherwise an OTA bundle is live.
  const updateChannel = Updates.channel ?? (Updates.isEnabled ? 'default' : 'none (dev)');
  const runtimeVersion = Updates.runtimeVersion ?? appVersion;
  const otaState = !Updates.isEnabled
    ? 'OTA disabled (dev build)'
    : Updates.isEmbeddedLaunch
      ? 'Bundled JS (no OTA applied)'
      : `OTA bundle ${Updates.updateId ? Updates.updateId.slice(0, 8) : 'active'}`;
  // OpenChat for Mac: the native shell's own version + auto-update state.
  const desktopShell = useDesktopShell();
  const desktopSummary = desktopShell
    ? `Mac app v${desktopShell.version} · ${describeDesktopUpdate(desktopShell)}`
    : null;
  const provenanceSummary =
    Platform.OS === 'web'
      ? `${desktopSummary ? `${desktopSummary} · ` : ''}Web · v${appVersion}`
      : `v${appVersion} (build ${buildNumber}) · channel ${updateChannel}`;

  const handleClearLocalData = () => {
    Alert.alert(
      'Clear Local Data',
      'This will clear cached messages, local settings, and credentials from this device, and return you to the login screen. Your account and messages on the server are safe.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Clear & Sign Out',
          style: 'destructive',
          onPress: async () => {
            try {
              await AsyncStorage.clear();
              await clearSession();
              signOut();
            } catch (err) {
              console.warn('Failed to clear storage:', err);
              signOut();
            }
          },
        },
      ]
    );
  };

  return (
    <ScrollView
      style={[styles.root, { backgroundColor: c.background }]}
      contentContainerStyle={styles.content}
    >
      <View style={styles.section}>
        <Text style={[styles.sectionLabel, { color: c.textSecondary }]}>ACCOUNT</Text>
        <View style={[styles.card, { backgroundColor: c.surface, borderColor: c.border }]}>
          {currentUser && (
            <>
              {/* Edit profile (OpenChat-tml) */}
              <TouchableOpacity
                style={[styles.optionRow, { borderBottomColor: c.divider, borderBottomWidth: StyleSheet.hairlineWidth }]}
                onPress={() => navigation.navigate('ProfileEdit')}
                activeOpacity={0.7}
              >
                <View style={{ flex: 1 }}>
                  <Text style={[styles.optionLabel, { color: c.textPrimary }]}>Edit profile</Text>
                  <Text style={[styles.optionHint, { color: c.textSecondary }]}>
                    {currentUser.name ? currentUser.name : 'Set your display name'}
                  </Text>
                </View>
                <AppIcon name="chevron-right" color={c.textMuted} size={18} />
              </TouchableOpacity>
              {!isPlaceholderEmail(currentUser.email) && (
                <View style={[styles.optionRow, { borderBottomColor: c.divider, borderBottomWidth: StyleSheet.hairlineWidth }]}>
                  <Text style={[styles.optionLabel, { color: c.textPrimary, flex: 1 }]}>{currentUser.email}</Text>
                </View>
              )}
            </>
          )}
          {/* Sign out (OpenChat-3ar0). Lives in the Account card at the top of
              Settings — the conventional spot — rather than at the bottom of
              a long scroll below Delete account. Not gated on currentUser so
              a half-bootstrapped session can still be cleared. */}
          <TouchableOpacity
            style={styles.optionRow}
            onPress={() => { void signOut(); }}
            accessibilityRole="button"
            accessibilityLabel="Sign out"
            activeOpacity={0.7}
          >
            <View style={{ flex: 1 }}>
              <Text style={[styles.optionLabel, { color: c.danger }]}>Sign out</Text>
              <Text style={[styles.optionHint, { color: c.textSecondary }]}>
                Return to the sign-in screen on this device
              </Text>
            </View>
          </TouchableOpacity>
        </View>
      </View>

      <Text style={[styles.sectionLabel, { color: c.textSecondary }]}>AGENTS</Text>
      <View style={[styles.card, { backgroundColor: c.surface, borderColor: c.border, marginBottom: 20 }]}>
        <ConnectAgentLink detail />
        <TouchableOpacity accessibilityRole="button" onPress={() => navigation.navigate('AgentKeys')} style={{ minHeight: 44, justifyContent: 'center', paddingHorizontal: 16 }}>
          <Text style={{ color: c.textPrimary, fontWeight: '500' }}>API keys</Text>
          <Text style={{ color: c.textMetadata, fontSize: type.label.fontSize, marginTop: 3 }}>View, copy, create, or revoke existing OpenChat keys</Text>
        </TouchableOpacity>
        <TouchableOpacity accessibilityRole="button" onPress={handleCopyAgentSetup} disabled={mintingSetup} style={{ minHeight: 44, justifyContent: 'center', padding: 16 }}>
          {mintingSetup ? <ActivityIndicator color={c.primary} /> : <Text style={{ color: c.primary }}>Copy agent setup with a new API key</Text>}
        </TouchableOpacity>
      </View>

      <View style={styles.section}>
        <Text style={[styles.sectionLabel, { color: c.textSecondary }]}>EXPERIENCE</Text>
        <View style={[styles.card, { backgroundColor: c.surface, borderColor: c.border }]}>
          <TouchableOpacity
            style={[styles.optionRow, { borderBottomColor: c.divider, borderBottomWidth: StyleSheet.hairlineWidth }]}
            onPress={() => void switchExperience('enhanced')}
            disabled={savingExperience}
            accessibilityRole="radio"
            accessibilityState={{ checked: socialPreferences.experienceMode === 'enhanced' }}
          >
            <View style={[styles.radio, { borderColor: socialPreferences.experienceMode === 'enhanced' ? c.primary : c.border }]}>{socialPreferences.experienceMode === 'enhanced' && <View style={[styles.radioDot, { backgroundColor: c.primary }]} />}</View>
            <View style={{ flex: 1 }}>
              <Text style={[styles.optionLabel, { color: c.textPrimary }]}>Chat + coordination</Text>
              <Text style={[styles.optionHint, { color: c.textSecondary }]}>Stories, OpenChat Agent review, asks, and quiet matching</Text>
            </View>
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.optionRow, { borderBottomColor: c.divider, borderBottomWidth: StyleSheet.hairlineWidth }]}
            onPress={chooseSimpleExperience}
            disabled={savingExperience}
            accessibilityRole="radio"
            accessibilityState={{ checked: socialPreferences.experienceMode === 'simple' }}
          >
            <View style={[styles.radio, { borderColor: socialPreferences.experienceMode === 'simple' ? c.primary : c.border }]}>{socialPreferences.experienceMode === 'simple' && <View style={[styles.radioDot, { backgroundColor: c.primary }]} />}</View>
            <View style={{ flex: 1 }}>
              <Text style={[styles.optionLabel, { color: c.textPrimary }]}>Simple chat</Text>
              <Text style={[styles.optionHint, { color: c.textSecondary }]}>Chats and Stream without the coordination layer</Text>
            </View>
          </TouchableOpacity>
          {socialPreferences.experienceMode === 'enhanced' && (
            <View
              style={[styles.optionRow, { borderBottomColor: c.divider, borderBottomWidth: StyleSheet.hairlineWidth }]}
            >
              <View style={{ flex: 1 }}>
                <Text style={[styles.optionLabel, { color: c.textPrimary }]}>Show Stories rail</Text>
                <Text style={[styles.optionHint, { color: c.textSecondary }]}>OpenChat Agent still filters matching opportunities into Review when it is collapsed</Text>
              </View>
              <Switch accessibilityLabel="Show Stories rail" value={!storiesCollapsed} onValueChange={value => void setStoriesCollapsed(!value)} trackColor={{ true: c.primary }} />
            </View>
          )}
          <View
            style={styles.optionRow}
          >
            <View style={{ flex: 1 }}>
              <Text style={[styles.optionLabel, { color: c.textPrimary }]}>Pause quiet searches</Text>
              <Text style={[styles.optionHint, { color: c.textSecondary }]}>Paused searches do not reactivate automatically</Text>
            </View>
            <Switch accessibilityLabel="Pause quiet searches" value={socialPreferences.networkPaused} disabled={savingExperience} onValueChange={() => void toggleNetworkPause()} trackColor={{ true: c.primary }} />
          </View>
        </View>

        <Text style={[styles.subsectionLabel, { color: c.textMetadata }]}>LAYOUT ON THIS DEVICE</Text>
        <View style={styles.layoutChoices}>
          {([
            ['auto', 'Automatic'],
            ['compact', 'Compact'],
            ['split', 'Split view'],
          ] as Array<[LayoutPreference, string]>).map(([value, label]) => {
            const selected = layoutPreference === value;
            return (
              <TouchableOpacity
                key={value}
                onPress={() => void setLayoutPreference(value)}
                accessibilityRole="radio"
                accessibilityState={{ selected }}
                style={[
                  styles.layoutChoice,
                  {
                    backgroundColor: selected ? c.primaryMuted : c.surface,
                    borderColor: selected ? c.primary : c.border,
                  },
                ]}
              >
                <Text style={{ color: selected ? c.primary : c.textSecondary, fontWeight: '700' }}>{label}</Text>
              </TouchableOpacity>
            );
          })}
        </View>
      </View>

      <View style={styles.section}>
        <Text style={[styles.sectionLabel, { color: c.textSecondary }]}>AUTOMATION</Text>
        <View style={[styles.card, { backgroundColor: c.surface, borderColor: c.border }]}>
          <TouchableOpacity
            style={styles.optionRow}
            onPress={() => navigation.navigate('Secretary')}
            activeOpacity={0.7}
          >
            <View style={{ flex: 1 }}>
              <Text style={[styles.optionLabel, { color: c.textPrimary }]}>Auto replies</Text>
              <Text style={[styles.optionHint, { color: c.textSecondary }]}>Auto-answer repetitive questions using replies you approve</Text>
            </View>
            <AppIcon name="chevron-right" color={c.textMuted} size={18} />
          </TouchableOpacity>
        </View>
      </View>





      <View style={styles.section}>
        <Text style={[styles.sectionLabel, { color: c.textSecondary }]}>APPEARANCE</Text>
        <View style={[styles.card, { backgroundColor: c.surface, borderColor: c.border }]}>
          {OPTIONS.map((opt, i) => {
            const selected = preference === opt.value;
            return (
              <TouchableOpacity
                key={opt.value}
                style={[
                  styles.optionRow,
                  i < OPTIONS.length - 1 && { borderBottomColor: c.divider, borderBottomWidth: StyleSheet.hairlineWidth },
                ]}
                onPress={() => setPreference(opt.value)}
                activeOpacity={0.7}
              >
                <View style={{ flex: 1 }}>
                  <Text style={[styles.optionLabel, { color: c.textPrimary }]}>{opt.label}</Text>
                  {opt.hint ? (
                    <Text style={[styles.optionHint, { color: c.textSecondary }]}>{opt.hint}</Text>
                  ) : null}
                </View>
                <View style={[styles.radio, { borderColor: selected ? c.primary : c.border }]}>
                  {selected && <View style={[styles.radioDot, { backgroundColor: c.primary }]} />}
                </View>
              </TouchableOpacity>
            );
          })}
          <View style={[styles.optionRow, { borderTopColor: c.divider, borderTopWidth: StyleSheet.hairlineWidth }]}>
            <View style={{ flex: 1 }}>
              <Text style={[styles.optionLabel, { color: c.textPrimary }]}>Show links as text</Text>
              <Text style={[styles.optionHint, { color: c.textSecondary }]}>Shows message and Stream text exactly as written, with nothing turned into a link</Text>
            </View>
            <Switch accessibilityLabel="Show links as text" value={linksAsTyped} onValueChange={setLinksAsTyped} trackColor={{ true: c.primary }} />
          </View>
        </View>
      </View>

      {Platform.OS !== 'web' && (
        <View style={styles.section}>
          <Text style={[styles.sectionLabel, { color: c.textSecondary }]}>NOTIFICATIONS</Text>
          <View style={[styles.card, { backgroundColor: c.surface, borderColor: c.border }]}>
            {notifStatus === 'granted' && (
              <View style={[styles.optionRow, styles.notifRow]}>
                <Text style={[styles.optionLabel, { color: c.textPrimary, flex: 1 }]}>Notifications are on</Text>
                <Text style={{ color: c.primary, fontSize: type.title.fontSize }}>✓</Text>
              </View>
            )}
            {notifStatus === 'undetermined' && (
              <TouchableOpacity
                style={[styles.optionRow, styles.notifRow]}
                onPress={handleEnableNotifications}
                activeOpacity={0.7}
              >
                <View style={{ flex: 1 }}>
                  <Text style={[styles.optionLabel, { color: c.primary }]}>Enable notifications</Text>
                  <Text style={[styles.optionHint, { color: c.textSecondary }]}>Get pinged when you receive a message</Text>
                </View>
              </TouchableOpacity>
            )}
            {notifStatus === 'denied' && (
              <TouchableOpacity
                style={[styles.optionRow, styles.notifRow]}
                onPress={handleOpenSystemSettings}
                activeOpacity={0.7}
              >
                <View style={{ flex: 1 }}>
                  <Text style={[styles.optionLabel, { color: c.textPrimary }]}>Notifications are off</Text>
                  <Text style={[styles.optionHint, { color: c.textSecondary }]}>
                    Tap to open {Platform.OS === 'ios' ? 'iOS' : 'system'} Settings and enable
                  </Text>
                </View>
                <AppIcon name="chevron-right" color={c.textMuted} size={18} />
              </TouchableOpacity>
            )}
            {(notifStatus === 'unknown' || notifStatus === undefined) && (
              <View style={[styles.optionRow, styles.notifRow]}>
                <Text style={[styles.optionLabel, { color: c.textMetadata, flex: 1 }]}>Checking…</Text>
              </View>
            )}
            <View style={[styles.optionRow, { borderTopColor: c.divider, borderTopWidth: StyleSheet.hairlineWidth }]}>
              <View style={{ flex: 1 }}>
                <Text style={[styles.optionLabel, { color: c.textPrimary }]}>Send delivery reports</Text>
                <Text style={[styles.optionHint, { color: c.textSecondary }]}>
                  Lets you check whether this device received or opened a notification. Reports expire within 24 hours.
                </Text>
              </View>
              <Switch
                accessibilityLabel="Send delivery reports"
                value={deliveryReportsEnabled}
                disabled={savingDeliveryPreference || !deliveryAccount || deliveryPreference?.userId !== deliveryAccount}
                onValueChange={changeDeliveryReports}
                trackColor={{ true: c.primary }}
              />
            </View>
            {/* Unified permissions panel: notifications + mic + camera + photos
                with re-request affordances. Surfaces here so users who arrive
                looking for "where do I re-enable that thing I denied?" find it. */}
            <TouchableOpacity
              style={[styles.optionRow, { borderTopColor: c.divider, borderTopWidth: StyleSheet.hairlineWidth }]}
              onPress={() => navigation.navigate('Permissions')}
              activeOpacity={0.7}
            >
              <View style={{ flex: 1 }}>
                <Text style={[styles.optionLabel, { color: c.textPrimary }]}>All permissions</Text>
                <Text style={[styles.optionHint, { color: c.textSecondary }]}>
                  Camera, microphone, photos, notifications — manage each
                </Text>
              </View>
              <AppIcon name="chevron-right" color={c.textMuted} size={18} />
            </TouchableOpacity>
          </View>
        </View>
      )}

      <View style={styles.section}>
        <Text style={[styles.sectionLabel, { color: c.textSecondary }]}>CONTACTS</Text>
        <View style={[styles.card, { backgroundColor: c.surface, borderColor: c.border }]}>
          <TouchableOpacity
            style={[
              styles.optionRow,
              { borderBottomColor: c.divider, borderBottomWidth: StyleSheet.hairlineWidth },
            ]}
            onPress={() => navigation.navigate('MyCard')}
            activeOpacity={0.7}
          >
            <View style={{ flex: 1 }}>
              <Text style={[styles.optionLabel, { color: c.textPrimary }]}>My card</Text>
              <Text style={[styles.optionHint, { color: c.textSecondary }]}>
                Show your QR so people can add you
              </Text>
            </View>
            <AppIcon name="chevron-right" color={c.textMuted} size={18} />
          </TouchableOpacity>
          <TouchableOpacity
            style={[
              styles.optionRow,
              { borderTopColor: c.divider, borderTopWidth: StyleSheet.hairlineWidth },
            ]}
            onPress={() => navigation.navigate('ScanQr')}
            activeOpacity={0.7}
          >
            <View style={{ flex: 1 }}>
              <Text style={[styles.optionLabel, { color: c.textPrimary }]}>Scan QR</Text>
              <Text style={[styles.optionHint, { color: c.textSecondary }]}>
                Add someone by scanning their code
              </Text>
            </View>
            <AppIcon name="chevron-right" color={c.textMuted} size={18} />
          </TouchableOpacity>
          {/* Blocked users — OpenChat-46p */}
          <TouchableOpacity
            style={[
              styles.optionRow,
              { borderTopColor: c.divider, borderTopWidth: StyleSheet.hairlineWidth },
            ]}
            onPress={() => navigation.navigate('BlockedUsers')}
            activeOpacity={0.7}
          >
            <View style={{ flex: 1 }}>
              <Text style={[styles.optionLabel, { color: c.textPrimary }]}>Blocked users</Text>
              <Text style={[styles.optionHint, { color: c.textSecondary }]}>
                Manage who you've blocked
              </Text>
            </View>
            <AppIcon name="chevron-right" color={c.textMuted} size={18} />
          </TouchableOpacity>
        </View>
      </View>

      <TranslationControls />

      {/* Invite people (openchat-37z). Shareable QR/link points to the landing
          page (chat.ideaflow.app) which branches to iOS App Store, web, and
          Android — so one QR works for whoever scans it. */}


      {/* About / web version (OpenChat-e4n) */}


      {/* Agent keys (OpenChat-7c9) — promoted to the top of Settings as a
          hero card (OpenChat-i9h). The hero is at the very top of this
          screen; there is no longer a buried DEVELOPER row. */}

      {/* Legal & Account section (OpenChat-nhy + OpenChat-wfz) */}


      <TouchableOpacity accessibilityRole="button" accessibilityLabel="More settings" accessibilityState={{ expanded: showMore }} onPress={() => setShowMore(value => !value)} style={styles.optionRow}><Text style={[styles.optionLabel, { color: c.textPrimary }]}>More</Text><AppIcon name={showMore ? 'chevron-down' : 'chevron-right'} color={c.textMetadata} size={18} /></TouchableOpacity>
      {showMore && <View><View style={styles.section}>
        <Text style={[styles.sectionLabel, { color: c.textSecondary }]}>FEEDBACK</Text>
        <View style={[styles.card, { backgroundColor: c.surface, borderColor: c.border }]}>
          <TouchableOpacity
            style={[styles.optionRow]}
            onPress={handleSendFeedback}
            disabled={sendingFeedback}
            activeOpacity={0.7}
          >
            <View style={{ flex: 1 }}>
              <Text style={[styles.optionLabel, { color: c.textPrimary }]}>
                {sendingFeedback ? 'Sending…' : 'Send feedback'}
              </Text>
              <Text style={[styles.optionHint, { color: c.textSecondary }]}>
                Report a bug or request a feature
              </Text>
            </View>
            <AppIcon name="chevron-right" color={c.textMuted} size={18} />
          </TouchableOpacity>
        </View>
      </View><View style={styles.section}>
        <Text style={[styles.sectionLabel, { color: c.textSecondary }]}>DATA</Text>
        <View style={[styles.card, { backgroundColor: c.surface, borderColor: c.border }]}>
          <TouchableOpacity
            style={styles.optionRow}
            onPress={() => setExportSheetVisible(true)}
            activeOpacity={0.7}
          >
            <View style={{ flex: 1 }}>
              <Text style={[styles.optionLabel, { color: c.textPrimary }]}>Export my data</Text>
              <Text style={[styles.optionHint, { color: c.textSecondary }]}>
                Download messages, Stream entries, settings, and account metadata
              </Text>
            </View>
            <AppIcon name="download" color={c.primary} size={18} />
          </TouchableOpacity>
        </View>
      </View><View style={styles.section}>
        <Text style={[styles.sectionLabel, { color: c.textSecondary }]}>INVITE PEOPLE</Text>
        <View style={[styles.card, { backgroundColor: c.surface, borderColor: c.border }]}>
          <View style={{ alignItems: 'center', paddingVertical: 18 }}>
            <View style={{ backgroundColor: '#fff', padding: 12, borderRadius: radius.md }}>
              <QRCode value="https://chat.ideaflow.app" size={168} />
            </View>
            <Text style={[styles.optionHint, { color: c.textSecondary, marginTop: 10, textAlign: 'center', paddingHorizontal: 16 }]}>
              Scan to open the OpenChat download page — iOS App Store, web, or Android
            </Text>
          </View>
          <TouchableOpacity
            style={[styles.optionRow, { borderBottomColor: c.divider, borderBottomWidth: StyleSheet.hairlineWidth }]}
            onPress={async () => {
              const url = 'https://chat.ideaflow.app';
              const message = `Try OpenChat — chat with a built-in AI assistant: ${url}`;
              if (Platform.OS === 'web') {
                const nav = (globalThis as unknown as { navigator?: { share?: (d: unknown) => Promise<void> } }).navigator;
                if (nav?.share) { try { await nav.share({ title: 'OpenChat', text: message, url }); } catch { /* cancelled */ } return; }
                Clipboard.setString(url); Alert.alert('Copied', 'Invite link copied to clipboard.'); return;
              }
              try { await Share.share({ message, url }); } catch { /* cancelled */ }
            }}
            activeOpacity={0.7}
          >
            <View style={{ flex: 1 }}>
              <Text style={[styles.optionLabel, { color: c.textPrimary }]}>📤  Share invite link</Text>
              <Text style={[styles.optionHint, { color: c.textSecondary }]}>chat.ideaflow.app · works on any device</Text>
            </View>
            <AppIcon name="chevron-right" color={c.textMuted} size={18} />
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.optionRow, { borderBottomColor: c.divider, borderBottomWidth: StyleSheet.hairlineWidth }]}
            onPress={() => Linking.openURL('https://apps.apple.com/us/app/openchat-agentic-chat/id6774991932')}
            activeOpacity={0.7}
          >
            <View style={{ flex: 1 }}>
              <Text style={[styles.optionLabel, { color: c.textPrimary }]}>Get the iOS app · App Store</Text>
              <Text style={[styles.optionHint, { color: c.textSecondary }]}>Install the native app on iPhone or iPad</Text>
            </View>
            <AppIcon name="chevron-right" color={c.textMuted} size={18} />
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.optionRow}
            onPress={() => Linking.openURL('https://chat.ideaflow.app/about')}
            activeOpacity={0.7}
          >
            <View style={{ flex: 1 }}>
              <Text style={[styles.optionLabel, { color: c.textPrimary }]}>View the download page</Text>
              <Text style={[styles.optionHint, { color: c.textSecondary }]}>The landing page with every platform</Text>
            </View>
            <AppIcon name="chevron-right" color={c.textMuted} size={18} />
          </TouchableOpacity>
        </View>
      </View><View style={styles.section}>
        <Text style={[styles.sectionLabel, { color: c.textSecondary }]}>ABOUT</Text>
        <View style={[styles.card, { backgroundColor: c.surface, borderColor: c.border }]}>
          <TouchableOpacity
            style={[styles.optionRow, { borderBottomColor: c.divider, borderBottomWidth: StyleSheet.hairlineWidth }]}
            onPress={() => Linking.openURL('https://github.com/IdeaFlowCo/OpenChat')}
            activeOpacity={0.7}
          >
            <View style={{ flex: 1 }}>
              <Text style={[styles.optionLabel, { color: c.textPrimary }]}>Source code · GitHub</Text>
              <Text style={[styles.optionHint, { color: c.textSecondary }]}>github.com/IdeaFlowCo/OpenChat — open source</Text>
            </View>
            <AppIcon name="chevron-right" color={c.textMuted} size={18} />
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.optionRow, { borderBottomColor: c.divider, borderBottomWidth: StyleSheet.hairlineWidth }]}
            onPress={() => Linking.openURL('https://chat.ideaflow.app/')}
            activeOpacity={0.7}
          >
            <View style={{ flex: 1 }}>
              <Text style={[styles.optionLabel, { color: c.textPrimary }]}>OpenChat home page</Text>
              <Text style={[styles.optionHint, { color: c.textSecondary }]}>
                chat.ideaflow.app · platform docs, agent setup, source
              </Text>
            </View>
            <AppIcon name="chevron-right" color={c.textMuted} size={18} />
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.optionRow, { borderBottomColor: c.divider, borderBottomWidth: StyleSheet.hairlineWidth }]}
            onPress={() => Linking.openURL('https://chat.ideaflow.app/app/')}
            activeOpacity={0.7}
          >
            <View style={{ flex: 1 }}>
              <Text style={[styles.optionLabel, { color: c.textPrimary }]}>Open web app</Text>
              <Text style={[styles.optionHint, { color: c.textSecondary }]}>
                Use OpenChat in any browser
              </Text>
            </View>
            <AppIcon name="chevron-right" color={c.textMuted} size={18} />
          </TouchableOpacity>

          {/* App / update provenance (openchat-3jq.3). Tap to copy the full
              version string for support / bug reports. */}
          <TouchableOpacity
            style={styles.optionRow}
            onPress={() => {
              Clipboard.setString(provenanceSummary);
              Alert.alert('Copied', provenanceSummary);
            }}
            activeOpacity={0.7}
          >
            <View style={{ flex: 1 }}>
              <Text style={[styles.optionLabel, { color: c.textPrimary }]}>App version &amp; updates</Text>
              {Platform.OS === 'web' ? (
                <>
                  {desktopSummary ? (
                    <Text style={[styles.optionHint, { color: c.textSecondary }]}>{desktopSummary}</Text>
                  ) : null}
                  <Text style={[styles.optionHint, { color: c.textSecondary }]}>Web · v{appVersion}</Text>
                </>
              ) : (
                <>
                  <Text style={[styles.optionHint, { color: c.textSecondary }]}>
                    v{appVersion} (build {buildNumber}) · runtime {runtimeVersion}
                  </Text>
                  <Text style={[styles.optionHint, { color: c.textSecondary }]}>
                    Update channel: {updateChannel} · {otaState}
                  </Text>
                </>
              )}
            </View>
            <AppIcon name="copy" color={c.textMuted} size={16} />
          </TouchableOpacity>
        </View>
      </View><View style={styles.section}>
        <Text style={[styles.sectionLabel, { color: c.textSecondary }]}>LEGAL & ACCOUNT</Text>
        <View style={[styles.card, { backgroundColor: c.surface, borderColor: c.border }]}>
          {/* Privacy Policy (OpenChat-wfz) */}
          <TouchableOpacity
            style={[styles.optionRow, { borderBottomColor: c.divider, borderBottomWidth: StyleSheet.hairlineWidth }]}
            onPress={() => Linking.openURL('https://chat.ideaflow.app/legal/privacy')}
            activeOpacity={0.7}
          >
            <Text style={[styles.optionLabel, { color: c.textPrimary, flex: 1 }]}>Privacy Policy</Text>
            <AppIcon name="chevron-right" color={c.textMuted} size={18} />
          </TouchableOpacity>

          {/* Terms of Service (OpenChat-wfz) */}
          <TouchableOpacity
            style={[styles.optionRow, { borderBottomColor: c.divider, borderBottomWidth: StyleSheet.hairlineWidth }]}
            onPress={() => Linking.openURL('https://chat.ideaflow.app/legal/terms')}
            activeOpacity={0.7}
          >
            <Text style={[styles.optionLabel, { color: c.textPrimary, flex: 1 }]}>Terms of Service</Text>
            <AppIcon name="chevron-right" color={c.textMuted} size={18} />
          </TouchableOpacity>

          {/* Clear local data & cache */}
          <TouchableOpacity
            style={[styles.optionRow, { borderBottomColor: c.divider, borderBottomWidth: StyleSheet.hairlineWidth }]}
            onPress={handleClearLocalData}
            activeOpacity={0.7}
          >
            <View style={{ flex: 1 }}>
              <Text style={[styles.optionLabel, { color: c.textPrimary }]}>Clear local data &amp; cache</Text>
              <Text style={[styles.optionHint, { color: c.textSecondary }]}>
                Clears device sandbox storage and cached session without deleting your server account
              </Text>
            </View>
            <AppIcon name="chevron-right" color={c.textMuted} size={18} />
          </TouchableOpacity>

          {/* Delete account (OpenChat-nhy) */}
          <TouchableOpacity
            style={styles.optionRow}
            onPress={handleDeleteAccount}
            disabled={deleting}
            activeOpacity={0.7}
          >
            <Text style={[styles.optionLabel, { color: c.danger, flex: 1 }]}>
              {deleting ? 'Deleting…' : 'Delete my account'}
            </Text>
          </TouchableOpacity>
        </View>
      </View></View>}
      <AppStamp showBuildTime />

      <ExportSheet
        visible={exportSheetVisible}
        title="Export my data"
        subtitle="Download a JSON bundle of your OpenChat account. Pick a recent window or all available history."
        disabledReason={!isConnected ? 'OpenChat is offline. Downloads need a live connection.' : null}
        busyRange={exportBusyRange}
        onClose={() => !exportBusyRange && setExportSheetVisible(false)}
        onExport={handleAccountExport}
      />

      <FeedbackModal
        visible={feedbackModalVisible}
        sending={sendingFeedback}
        filerName={currentUser?.name}
        onSubmit={handleSubmitFeedback}
        onCancel={() => setFeedbackModalVisible(false)}
      />

      {/* Android delete-account confirmation modal (fallback for platforms without Alert.prompt) */}
      <Modal
        visible={deleteModalVisible}
        transparent
        animationType="fade"
        onRequestClose={() => setDeleteModalVisible(false)}
      >
        <View style={styles.modalBackdrop}>
          <View style={[styles.modalCard, { backgroundColor: c.surface, borderColor: c.border }]}>
            <Text style={[styles.modalTitle, { color: c.textPrimary }]}>Confirm account deletion</Text>
            <Text style={[styles.modalBody, { color: c.textSecondary }]}>
              Type DELETE (all caps) to permanently delete your account.
            </Text>
            <TextInput
              style={[styles.modalInput, { backgroundColor: c.surfaceElevated, borderColor: c.border, color: c.textPrimary }]}
              value={deleteConfirmText}
              onChangeText={setDeleteConfirmText}
              placeholder="DELETE"
              placeholderTextColor={c.textMuted}
              autoCapitalize="characters"
              autoCorrect={false}
            />
            <View style={styles.modalButtons}>
              <TouchableOpacity
                style={[styles.modalBtn, { borderColor: c.border, borderWidth: 1 }]}
                onPress={() => setDeleteModalVisible(false)}
              >
                <Text style={{ color: c.textPrimary, fontWeight: '600' }}>Cancel</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.modalBtn, { backgroundColor: c.danger }]}
                onPress={handleDeleteConfirmAndroid}
              >
                <Text style={{ color: '#fff', fontWeight: '600' }}>Delete</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  content: { width: '100%', maxWidth: 720, alignSelf: 'center', paddingHorizontal: 16, paddingTop: 16, paddingBottom: 32 },

  // One-click "Copy agent setup" primary action (openchat-bbr)
  copySetupBtn: {
    borderRadius: radius.lg,
    paddingVertical: 16,
    paddingHorizontal: 18,
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 64,
    marginBottom: 12,
    shadowColor: '#000',
    shadowOpacity: 0.18,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 4 },
    elevation: 3,
  },
  copySetupTitle: { fontSize: type.bubble.fontSize, fontWeight: '700' },
  copySetupSub: {
    fontSize: type.meta.fontSize,
    marginTop: 3,
    textAlign: 'center',
    lineHeight: 16,
  },

  // Top-of-settings hero promoting Agent Keys (OpenChat-i9h)
  agentHero: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 18,
    paddingVertical: 18,
    borderRadius: radius.lg,
    marginBottom: 28,
    gap: 12,
    shadowColor: '#000',
    shadowOpacity: 0.18,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 4 },
    elevation: 3,
  },
  agentHeroEyebrow: {
    fontSize: type.caption.fontSize,
    fontWeight: '700',
    letterSpacing: 1.2,
    marginBottom: 4,
  },
  agentHeroTitle: {
    fontSize: type.title.fontSize,
    fontWeight: '700',
    marginBottom: 3,
  },
  agentHeroSubtitle: {
    fontSize: type.meta.fontSize,
    lineHeight: 17,
  },
  agentHeroArrow: { fontSize: type.heading.fontSize, fontWeight: '300' },

  section: { marginBottom: 24 },
  sectionLabel: { fontSize: type.caption.fontSize, fontWeight: '700', letterSpacing: 1, marginBottom: 8 },
  row: {
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
  },
  rowText: { fontSize: type.body.fontSize },
  card: {
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  optionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    paddingVertical: 14,
  },
  notifRow: { minHeight: 56 },
  optionLabel: { fontSize: type.bubble.fontSize, fontWeight: '500' },
  optionHint: { fontSize: type.meta.fontSize, marginTop: 2 },
  radioMark: { width: 28, fontSize: type.heading.fontSize, lineHeight: 24 },
  subsectionLabel: {
    fontSize: type.caption.fontSize,
    fontWeight: '700',
    letterSpacing: 0.9,
    marginTop: 14,
    marginBottom: 8,
  },
  layoutChoices: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  layoutChoice: {
    minHeight: 44,
    paddingHorizontal: 14,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  radio: {
    width: 22,
    height: 22,
    borderRadius: radius.md,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  radioDot: { width: 10, height: 10, borderRadius: radius.sm },
  // Android delete-account confirmation modal styles
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.5)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  modalCard: {
    width: '100%',
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 20,
    gap: 12,
  },
  modalTitle: { fontSize: type.title.fontSize, fontWeight: '700' },
  modalBody: { fontSize: type.label.fontSize, lineHeight: 20 },
  modalInput: {
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    fontSize: type.bubble.fontSize,
  },
  modalButtons: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 4,
  },
  modalBtn: {
    flex: 1,
    paddingVertical: 12,
    borderRadius: radius.md,
    alignItems: 'center',
  },
});
