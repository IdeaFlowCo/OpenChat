import { TouchableOpacity, Text } from 'react-native';
import { useAppStamp } from '../hooks/useAppStamp';
import { useTheme } from '../contexts/ThemeContext';
import { getColors } from '../theme/colors';
import { type } from '../theme/tokens';

export function AppStamp({ showBuildTime = false }: { showBuildTime?: boolean }) {
  const { version, label, detail, buildDetail, exact, toggle } = useAppStamp();
  const { scheme } = useTheme();
  const buildLabel = showBuildTime && exact && buildDetail ? `Client built ${buildDetail}` : null;
  const accessibleLabel = [`v${version}${label ? ` · ${label}` : ''}`, buildLabel].filter(Boolean).join('\n');
  const content = <Text style={{ ...type.meta, color: getColors(scheme).textMetadata, fontVariant: ['tabular-nums'], textAlign: 'center' }}>{accessibleLabel}</Text>;
  if (!detail) return content;
  return <TouchableOpacity onPress={toggle} accessibilityRole="button" accessibilityLabel={accessibleLabel} accessibilityHint={`Show ${exact ? 'relative' : 'exact'} update time`} style={{ alignSelf: 'center', padding: 8 }}>
    {content}
  </TouchableOpacity>;
}
