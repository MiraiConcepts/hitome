import { useEffect, useState } from 'react';
import {
  Pressable,
  StyleSheet,
  View,
  type GestureResponderHandlers,
} from 'react-native';
import Animated, {
  Easing,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';

import {
  AddIcon,
  CalendarEventIcon,
  SearchIcon,
  SettingsIcon,
  TelescopeIcon,
} from '@/components/icons';
import {
  DiscoverGround,
  useDiscoverFade,
} from '@/components/calendar/discover-fade';
import { LoadingBar } from '@/components/loading-bar';
import { ThemedText } from '@/components/themed-text';
import { Motion } from '@/constants/motion';
import {
  AccentColor,
  FontFamilyBold,
  OnAccentColor,
  Spacing,
} from '@/constants/theme';
import { useIsWide } from '@/hooks/use-is-wide';
import { agoLabel, longDayLabel } from '@/utils/date';
import { IconButton } from '@/components/icon-button';
import { MovingIcon } from '@/components/moving-icon';
import { IconSize } from '@/constants/icon-size';
import { glow, type PressState } from '@/utils/feedback';

type Props = {
  /** e.g. "July 2026" — tracks the visible month while scrolling. */
  label: string;
  /** year*12 + month0 of the visible month — orders labels so the slide
   *  direction matches the scroll direction. */
  monthIndex: number;
  /** Sweep the loading bar along the top edge (initial fetch only). */
  loading: boolean;
  /** A refresh asked for (Try again) is in flight: the loading bar runs. */
  refreshing: boolean;
  /** Today's dateString — the header's second line when all is well. Passed
   *  in rather than read here so it cannot disagree with the grid's today. */
  today: string;
  /** The last fetch failed and the calendar is running on cached data. */
  offline: boolean;
  /** That failure was the server refusing the login — a different problem with
   *  a different fix, and one a timestamp says nothing useful about. */
  authFailed: boolean;
  /** When the server last answered; null until the first landed fetch. */
  fetchedAt: Date | null;
  /** A tap on the date line. */
  onToday: () => void;
  /** A tap on the month name: the month picker, for a far month. */
  onPickMonth: () => void;
  onAdd: () => void;
  onSettings: () => void;
  /** Search every calendar (the magnifier, first in the row). */
  onSearch: () => void;
  /** The discover button, shown when some calendar is a discover one, and
   *  whether discover mode is on (the bar then turns orange). */
  discover?: { open: boolean; onPress: () => void };
  /** The phone's pull to refresh, which the screen runs (it moves the whole
   *  screen); the bar is where the pull starts. */
  pullHandlers?: GestureResponderHandlers;
};

/**
 * The header bar's measurements. Deliberately the app's own: the widget draws
 * a bar that looks like this one but sizes its text for a home-screen tile, so
 * the two are kept apart on purpose — changing a number here must not move the
 * widget, and vice versa.
 */
const Bar = {
  paddingHorizontal: 16,
  paddingVertical: 28,
  titleSize: 32,
  /** A ratio, not a number, so it cannot fall behind the size above: a line
   *  box shorter than the font clips the glyphs. Satoshi's own box is 1.25em;
   *  this rounds up from it for descender room. */
  titleLineRatio: 1.3,
  /** Today's date under the title: read at a glance (14 read small). */
  subtitleSize: 18,
  labelGap: 4,
  iconGap: 6,
} as const;

/**
 * The header block's ground — this bar and the weekday row directly beneath
 * it, which read as one piece. Blacker than the screen behind the grid on
 * purpose, so the chrome sits back from the calendar instead of merging into
 * it. month-screen imports it for the weekday row.
 */
export const HEADER_GROUND = '#000000';

/** The month title's type ("Oct 2026"), for anything that should be set the
 *  same way — the setup screen's app name. */
export const HEADER_TITLE_TYPE = {
  fontSize: Bar.titleSize,
  lineHeight: Math.round(Bar.titleSize * Bar.titleLineRatio),
} as const;

/** Label slide-through when the visible month changes mid-scroll. */
const LABEL_FADE_OUT_MS = Motion.quick;
const LABEL_FADE_IN_MS = Motion.normal;
/** How far the label drifts while fading (px). */
const LABEL_SHIFT_PX = 10;

/** Room to press round the month and the date: the gap between them is
 *  shared, so neither takes the other's taps. */
const LABEL_SLOP = { top: 8, left: 8, right: 8, bottom: Bar.labelGap / 2 };
const DATE_SLOP = { top: Bar.labelGap / 2, left: 8, right: 8, bottom: 12 };

/** How far the month's highlighter reaches past its letters. */
const SWEEP_PADDING = 6;

/** The freshness line when the server cannot be reached. Softer than
 *  DangerColor on purpose: a warning that the calendar may be out of date,
 *  not a failure, and light enough to read on the header's black ground. */
const OFFLINE_COLOR = '#F09595';

/** Header bar above the month grid: the month (tap → the month picker), the
 *  date (tap → today) and the app's buttons. */
export function MonthHeader({
  label,
  monthIndex,
  loading,
  refreshing,
  today,
  offline,
  authFailed,
  fetchedAt,
  onToday,
  onPickMonth,
  onAdd,
  onSettings,
  onSearch,
  discover,
  pullHandlers,
}: Props) {
  // The displayed label trails the prop through a directional slide-fade:
  // scrolling to a later month carries the old label up and out and the new
  // one rises in from below (reversed for earlier months). A change landing
  // mid-animation retargets it, and the last-started exit's callback carries
  // the newest label (earlier ones are cancelled unfinished), so intermediate
  // months passed during a fast scroll are skipped, not queued.
  const [shown, setShown] = useState({ label, index: monthIndex });
  const labelOpacity = useSharedValue(1);
  const labelShift = useSharedValue(0);

  useEffect(() => {
    if (label !== shown.label) {
      const dir = monthIndex >= shown.index ? 1 : -1;
      labelShift.value = withTiming(-dir * LABEL_SHIFT_PX, {
        duration: LABEL_FADE_OUT_MS,
        easing: Easing.in(Easing.quad),
      });
      labelOpacity.value = withTiming(
        0,
        { duration: LABEL_FADE_OUT_MS, easing: Easing.in(Easing.quad) },
        (finished) => {
          if (!finished) return;
          // Reposition to the entry side while invisible; the fade-in
          // branch below then animates it back to rest.
          labelShift.value = dir * LABEL_SHIFT_PX;
          runOnJS(setShown)({ label, index: monthIndex });
        }
      );
    } else {
      // Mount no-op (already at rest); after a swap, the entry animation.
      labelOpacity.value = withTiming(1, {
        duration: LABEL_FADE_IN_MS,
        easing: Easing.out(Easing.quad),
      });
      labelShift.value = withTiming(0, {
        duration: LABEL_FADE_IN_MS,
        easing: Easing.out(Easing.quad),
      });
    }
  }, [label, monthIndex, shown, labelOpacity, labelShift]);

  const labelStyle = useAnimatedStyle(() => ({
    opacity: labelOpacity.value,
    transform: [{ translateY: labelShift.value }],
  }));

  const wide = useIsWide();
  // Discover mode turns the bar orange, its ink black: which side of the
  // calendar you are on, at a glance. Faded, not switched.
  const inDiscover = discover?.open ?? false;
  const { ground, inkOn } = useDiscoverFade(inDiscover);
  const ink = inkOn ? OnAccentColor : AccentColor;
  const dateLine = !offline
    ? longDayLabel(today)
    : authFailed
      ? 'Login rejected · open Settings'
      : fetchedAt
        ? `Offline · Updated ${agoLabel(fetchedAt, new Date())}`
        : // Nothing has ever landed, so there is no age to report.
          'Offline';
  return (
    <View
      style={[styles.header, wide && styles.headerWide]}
      // The phone: a pull down from here refreshes. The web refreshes by
      // itself (on a timer, and on coming back to the tab).
      {...pullHandlers}
    >
      <DiscoverGround style={ground} />
      {/* Progress along the very top of the screen: the first fetch, and a
          refresh asked for (Try again).
          A pull shows the spinner above instead. */}
      <LoadingBar visible={loading || refreshing} color={ink} />
      <View style={styles.labelColumn}>
        <View style={styles.labelWrap}>
          <Pressable
            testID="calendar-pick-month"
            onPress={onPickMonth}
            hitSlop={LABEL_SLOP}
            // A button, named with the month it shows: "Pick a month" alone
            // hid which month a screen reader was on.
            accessibilityRole="button"
            accessibilityLabel={`${shown.label}, pick a month`}
          >
            {(state: PressState) => (
              <Animated.View style={labelStyle}>
                <ThemedText
                  type="subtitle"
                  testID="calendar-header-label"
                  style={[styles.label, { color: ink }]}
                >
                  {shown.label}
                </ThemedText>
                <TitleSweep
                  label={shown.label}
                  ink={ink}
                  onInk={inkOn ? AccentColor : OnAccentColor}
                  {...state}
                />
              </Animated.View>
            )}
          </Pressable>
        </View>
        {/* Today's date, which is worth reading from any month — it is what
            the blue cell means once you have scrolled away from it. A
            timestamp is not: it only matters when the server is unreachable,
            so that is the only time it appears, and it appears in red with the
            reason attached. Fixed height in both states, so nothing here can
            push the grid down when it changes. */}
        <Pressable
          testID="calendar-today"
          onPress={onToday}
          hitSlop={DATE_SLOP}
          accessibilityRole="button"
          accessibilityLabel={`${dateLine}, go to today`}
          style={styles.updatedRow}
        >
          {(state: PressState) => (
            <>
              {!offline && (
                // Marks the line as today's date rather than the visible
                // month's.
                <MovingIcon
                  icon={CalendarEventIcon}
                  size={IconSize.text}
                  color={glow(ink, state)}
                  {...state}
                />
              )}
              <ThemedText
                testID="calendar-updated"
                style={[
                  styles.updated,
                  {
                    color: glow(offline && !inkOn ? OFFLINE_COLOR : ink, state),
                  },
                ]}
              >
                {dateLine}
              </ThemedText>
            </>
          )}
        </Pressable>
      </View>
      <View style={styles.controls}>
        <IconButton
          icon={SearchIcon}
          label="Search"
          onPress={onSearch}
          color={ink}
          testID="calendar-search"
        />
        {discover && (
          // No mark of its own when on: the bar turning orange is it.
          <IconButton
            icon={TelescopeIcon}
            label="Discover"
            onPress={discover.onPress}
            color={ink}
            aria-pressed={discover.open}
            testID="calendar-discover"
          />
        )}
        <IconButton
          icon={AddIcon}
          label="Add event"
          onPress={onAdd}
          color={ink}
          testID="calendar-add"
        />
        <IconButton
          icon={SettingsIcon}
          label="Settings"
          onPress={onSettings}
          color={ink}
          testID="calendar-settings"
        />
      </View>
    </View>
  );
}

/** The month's highlighter: under the mouse or the finger the ink colour
 *  sweeps across it from the left, and the letters it reaches turn to the
 *  ground's colour (a copy of the title, uncovered as it goes). */
function TitleSweep({
  label,
  ink,
  onInk,
  pressed,
  hovered,
}: PressState & { label: string; ink: string; onInk: string }) {
  const touched = pressed || Boolean(hovered);
  const [width, setWidth] = useState(0);
  const at = useSharedValue(0);
  useEffect(() => {
    at.value = withTiming(touched ? 1 : 0, {
      duration: Motion.slow,
      easing: Easing.out(Easing.quad),
    });
  }, [touched, at]);
  const swept = useAnimatedStyle(() => ({ width: at.value * width }));
  return (
    <View
      style={styles.sweepBox}
      onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
      aria-hidden
      importantForAccessibility="no-hide-descendants"
    >
      <Animated.View
        style={[
          styles.sweep,
          { backgroundColor: pressed ? glow(ink, { pressed }) : ink },
          swept,
        ]}
      >
        {/* As wide as the whole title, so it never wraps as it uncovers. */}
        <View style={[styles.sweepText, { width }]}>
          <ThemedText
            type="subtitle"
            numberOfLines={1}
            style={[styles.label, { color: onInk }]}
          >
            {label}
          </ThemedText>
        </View>
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  // Round the title, whose own place it must not move.
  sweepBox: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    left: -SWEEP_PADDING,
    right: -SWEEP_PADDING,
    pointerEvents: 'none',
  },
  sweep: {
    height: '100%',
    overflow: 'hidden',
  },
  sweepText: {
    paddingLeft: SWEEP_PADDING,
  },
  // The widget's header inverted: dark ground, accent ink. On a full screen
  // the orange reads better as the text than as the background.
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: Bar.paddingHorizontal,
    paddingVertical: Bar.paddingVertical,
    gap: Bar.paddingHorizontal,
    backgroundColor: HEADER_GROUND,
  },
  // A desktop window has the room: more air round the bar than a phone's.
  headerWide: {
    paddingHorizontal: Spacing.four,
    paddingVertical: Bar.paddingVertical + Spacing.one,
  },
  label: {
    fontFamily: FontFamilyBold,
    color: AccentColor,
    // Explicit, so the text preset's own size and line height do not leak in.
    // The box is derived from the size, so raising one cannot clip the other.
    fontSize: Bar.titleSize,
    lineHeight: Math.round(Bar.titleSize * Bar.titleLineRatio),
  },
  labelColumn: {
    flexDirection: 'column',
    gap: Bar.labelGap,
    flexShrink: 1,
  },
  labelWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two,
    flexShrink: 1,
  },
  updatedRow: {
    flexDirection: 'row',
    alignSelf: 'flex-start',
    alignItems: 'center',
    gap: Spacing.one + Spacing.half,
  },
  updated: {
    fontSize: Bar.subtitleSize,
    lineHeight: Bar.subtitleSize + 4,
    // Held open whatever the text says, so swapping the date for the offline
    // warning cannot move the grid beneath it.
    height: Bar.subtitleSize + 4,
  },
  controls: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Bar.iconGap,
  },
});
