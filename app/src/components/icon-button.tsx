import type { ComponentType } from 'react';
import {
  Pressable,
  StyleSheet,
  type PressableProps,
  type StyleProp,
  type ViewStyle,
} from 'react-native';

import type { IconProps } from '@/components/icons';
import { MovingIcon } from '@/components/moving-icon';
import { IconSize } from '@/constants/icon-size';
import { AccentColor } from '@/constants/theme';
import type { PressState } from '@/utils/feedback';

/** Padding round the icon: more to press. */
export const ICON_BUTTON_PADDING = 6;

type Props = Omit<PressableProps, 'style' | 'children'> & {
  icon: ComponentType<IconProps>;
  /** What it does, for screen readers. */
  label: string;
  size?: number;
  color?: string;
  style?: StyleProp<ViewStyle>;
};

/** A button that is only an icon: the header's, Back, Clear. */
export function IconButton({
  icon,
  label,
  size = IconSize.header,
  color = AccentColor,
  style,
  ...rest
}: Props) {
  return (
    <Pressable
      hitSlop={8}
      accessibilityRole="button"
      accessibilityLabel={label}
      {...rest}
      style={[styles.button, style]}
    >
      {(state: PressState) => (
        <MovingIcon icon={icon} size={size} color={color} {...state} />
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: {
    padding: ICON_BUTTON_PADDING,
  },
});
