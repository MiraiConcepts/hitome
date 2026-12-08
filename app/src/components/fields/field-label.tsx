import { StyleSheet } from 'react-native';

import { ThemedText, type ThemedTextProps } from '@/components/themed-text';
import { AccentColor } from '@/constants/theme';

/**
 * The caption beside or above a field ("Starts", "Repeat", …). One
 * component so every caption, in the editor and in Settings, is the same:
 * small, bold and in the accent.
 */
export function FieldLabel({ style, ...rest }: ThemedTextProps) {
  return (
    <ThemedText type="smallBold" style={[styles.label, style]} {...rest} />
  );
}

const styles = StyleSheet.create({
  label: {
    fontSize: 12,
    lineHeight: 16,
    color: AccentColor,
  },
});
