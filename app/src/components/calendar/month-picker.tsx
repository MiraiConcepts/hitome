import { useEffect, useState, type ReactNode } from 'react';
import { Platform, Pressable, StyleSheet, View } from 'react-native';
import Animated, {
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withTiming,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { BlurBackdrop } from '@/components/blur-backdrop';
import { Overlay } from '@/components/calendar/day-popover';
import { ChevronLeftIcon, ChevronRightIcon } from '@/components/icons';
import {
  CardFrame,
  SettingsBlock,
  SettingsButton,
  SettingsButtonRow,
} from '@/components/settings/settings-parts';
import { ThemedText } from '@/components/themed-text';
import { BACKDROP_BLUR } from '@/constants/backdrop';
import { AccentColor, FontFamilyBold, Spacing } from '@/constants/theme';
import { useIsWide } from '@/hooks/use-is-wide';
import { useTheme } from '@/hooks/use-theme';
import { FIRST_YEAR, LAST_YEAR, type MonthAnchor } from '@/utils/calendar-grid';
import { TODAY_COLOR } from '@/components/calendar/today-mark';
import { IconSize } from '@/constants/icon-size';
import { chosenLook, glowEdge, type PressState } from '@/utils/feedback';
import { MovingIcon } from '@/components/moving-icon';

type Props = {
  /** The month the grid shows: the picker opens on its year, tinted. */
  shown: MonthAnchor;
  /** Today's month, in the grid's blue in whichever year it falls. */
  today: MonthAnchor;
  onPick: (month: MonthAnchor) => void;
  onToday: () => void;
  /** The shown month as a picture: copied on the web, shared on Android. */
  onShareMonth: () => void;
  onClose: () => void;
};

/** A month cell and the year arrows: thumb-sized targets. */
const CELL_HEIGHT = 48;
const ARROW_SIZE = 48;
const COLUMNS = 4;

/** A month's name in the phone's language: short ("Jan", "Sept") as the
 *  header writes it, or long for a screen reader. */
const monthName = (month0: number, style: 'short' | 'long') =>
  new Date(2000, month0, 1).toLocaleDateString(undefined, { month: style });

/**
 * The month picker, opened by the month name: a year with arrows
 * either side and its twelve months, the shown month as a picture, and Today. A far month is otherwise a
 * long swipe away. A card at the bottom of a phone, in thumb reach; centred
 * on a wide screen, as the day list is.
 */
export function MonthPicker({
  shown,
  today,
  onPick,
  onToday,
  onShareMonth,
  onClose,
}: Props) {
  const theme = useTheme();
  const wide = useIsWide();
  const insets = useSafeAreaInsets();
  const [year, setYear] = useState(shown.year);

  const rows: number[][] = [];
  for (let m = 0; m < 12; m += COLUMNS)
    rows.push(Array.from({ length: COLUMNS }, (_, i) => m + i));

  return (
    <Overlay label={`Months of ${year}`} onClose={onClose}>
      <View
        style={[
          styles.backdrop,
          wide
            ? styles.backdropWide
            : { paddingBottom: Spacing.three + insets.bottom },
          BACKDROP_BLUR,
        ]}
      >
        <BlurBackdrop />
        {/* A layer behind the card, not around it, as in the day list. */}
        {Platform.OS === 'web' ? (
          <View
            style={[StyleSheet.absoluteFill, styles.dismiss]}
            {...({ onClick: onClose } as object)}
          />
        ) : (
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={onClose}
            focusable={false}
            accessibilityLabel="Close"
          />
        )}
        <CardFrame
          style={[styles.card, { backgroundColor: theme.background }]}
          testID="month-picker"
        >
          <View style={styles.yearRow}>
            <YearArrow
              direction={-1}
              disabled={year <= FIRST_YEAR}
              onPress={() => setYear((y) => Math.max(FIRST_YEAR, y - 1))}
            />
            <ThemedText
              accessibilityRole="header"
              aria-level={2}
              style={styles.year}
              testID="month-picker-year"
            >
              {year}
            </ThemedText>
            <YearArrow
              direction={1}
              disabled={year >= LAST_YEAR}
              onPress={() => setYear((y) => Math.min(LAST_YEAR, y + 1))}
            />
          </View>
          <View style={styles.months}>
            {rows.map((row) => (
              <View key={row[0]} style={styles.monthRow}>
                {row.map((month0) => {
                  const selected =
                    year === shown.year && month0 === shown.month0;
                  const current =
                    year === today.year && month0 === today.month0;
                  return (
                    <Landing key={month0} order={month0}>
                      <Pressable
                        onPress={() => onPick({ year, month0 })}
                        accessibilityRole="button"
                        accessibilityLabel={`${monthName(month0, 'long')} ${year}`}
                        accessibilityState={{ selected }}
                        testID={`month-picker-${month0}`}
                        style={(state: PressState) => [
                          styles.month,
                          { borderColor: theme.rule },
                          glowEdge(state),
                          current && styles.monthToday,
                          selected && [
                            !current && chosenLook(AccentColor),
                            styles.monthShown,
                          ],
                        ]}
                      >
                        <ThemedText
                          type={selected || current ? 'smallBold' : 'small'}
                          style={selected && !current && styles.monthShownText}
                        >
                          {monthName(month0, 'short')}
                        </ThemedText>
                      </Pressable>
                    </Landing>
                  );
                })}
              </View>
            ))}
          </View>
          <SettingsBlock>
            <SettingsButtonRow>
              <SettingsButton
                label={Platform.OS === 'web' ? 'Copy agenda' : 'Share agenda'}
                onPress={onShareMonth}
                testID="calendar-share-month"
              />
              <SettingsButton
                label="Today"
                onPress={onToday}
                testID="month-picker-today"
              />
            </SettingsButtonRow>
          </SettingsBlock>
        </CardFrame>
      </View>
    </Overlay>
  );
}

/** How far behind the month before it each one lands, and how long it takes. */
const LANDING_STAGGER_MS = 28;
const LANDING_MS = 300;

/** A month landing in its place as the picker opens, one after another. */
function Landing({ order, children }: { order: number; children: ReactNode }) {
  const at = useSharedValue(0);
  useEffect(() => {
    at.value = withDelay(
      order * LANDING_STAGGER_MS,
      withTiming(1, {
        duration: LANDING_MS,
        easing: Easing.out(Easing.back(1.7)),
      })
    );
  }, [order, at]);
  const landing = useAnimatedStyle(() => ({
    opacity: Math.min(at.value, 1),
    transform: [
      { translateY: (1 - at.value) * 8 },
      { scale: 0.8 + at.value * 0.2 },
    ],
  }));
  return (
    <Animated.View style={[styles.landing, landing]}>{children}</Animated.View>
  );
}

function YearArrow({
  direction,
  disabled,
  onPress,
}: {
  direction: -1 | 1;
  disabled: boolean;
  onPress: () => void;
}) {
  const theme = useTheme();
  const Icon = direction < 0 ? ChevronLeftIcon : ChevronRightIcon;
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={direction < 0 ? 'Previous year' : 'Next year'}
      accessibilityState={{ disabled }}
      testID={direction < 0 ? 'month-picker-prev' : 'month-picker-next'}
      style={styles.arrow}
    >
      {(state: PressState) => (
        <MovingIcon
          icon={Icon}
          size={IconSize.header}
          color={disabled ? theme.rule : AccentColor}
          pressed={state.pressed}
          hovered={!disabled && state.hovered}
        />
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.5)',
    justifyContent: 'flex-end',
    alignItems: 'center',
    padding: Spacing.three,
  },
  backdropWide: {
    justifyContent: 'center',
  },
  // The Pressable this stands in for on the web showed the hand; so does this.
  dismiss: {
    cursor: 'pointer',
  },
  // The day list's outside shadow, for the same reason.
  card: {
    width: '100%',
    maxWidth: 400,
    boxShadow: '4px 4px 0px rgba(0, 0, 0, 0.75)',
  },
  yearRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: Spacing.two,
    paddingTop: Spacing.two,
  },
  year: {
    flex: 1,
    textAlign: 'center',
    fontFamily: FontFamilyBold,
    fontSize: 22,
    lineHeight: 30,
  },
  arrow: {
    width: ARROW_SIZE,
    height: ARROW_SIZE,
    alignItems: 'center',
    justifyContent: 'center',
  },
  months: {
    gap: Spacing.one,
    paddingHorizontal: Spacing.three,
    paddingVertical: Spacing.two,
  },
  monthRow: {
    flexDirection: 'row',
    gap: Spacing.one,
  },
  landing: {
    flex: 1,
  },
  month: {
    height: CELL_HEIGHT,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
  },
  monthToday: {
    backgroundColor: TODAY_COLOR,
  },
  monthShown: {
    borderColor: AccentColor,
  },
  monthShownText: {
    color: AccentColor,
  },
});
