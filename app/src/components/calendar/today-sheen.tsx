import { useEffect } from 'react';
import { StyleSheet, View } from 'react-native';
import Animated, {
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withDelay,
  withTiming,
} from 'react-native-reanimated';
import Svg, { Defs, LinearGradient, Rect, Stop } from 'react-native-svg';

import { weekStartOf } from '@/utils/calendar-grid';

const COLS = 7;
const ROWS = 6;
const DAY_MS = 24 * 60 * 60 * 1000;
/** The jump's own glide comes first. */
const JUMP_MS = 250;
const CROSS_MS = 750;
/** When the light has left the cell. */
export const SHEEN_DONE_MS = JUMP_MS + CROSS_MS + 40;
const SLANT = 20;

/**
 * Going to today: a slanted band of light crosses today's cell, as off glass.
 * Drawn over the grid, which a jump to today leaves on the first week of
 * today's month. Mounted for one run (keyed by the screen), and only while it
 * runs. With reduced motion it draws nothing.
 */
export function TodaySheen({
  width,
  height,
  day,
}: {
  width: number;
  height: number;
  day: Date;
}) {
  const reduced = useReducedMotion();
  const at = useSharedValue(0);
  useEffect(() => {
    at.value = withDelay(
      JUMP_MS,
      withTiming(1, { duration: CROSS_MS, easing: Easing.inOut(Easing.quad) })
    );
  }, [at]);

  const cellW = width / COLS;
  // As the grid's rows are: whole pixels.
  const cellH = Math.floor(height / ROWS);
  // Wide enough to read as a glint, and its slant's overhang each side, so it
  // starts and ends wholly outside the cell.
  const band = cellW * 0.7;
  const overhang = Math.tan((SLANT * Math.PI) / 180) * (cellH / 2);
  const from = -band - overhang;
  const to = cellW + overhang;
  const crossing = useAnimatedStyle(() => ({
    transform: [
      { translateX: from + (to - from) * at.value },
      { skewX: `-${SLANT}deg` },
    ],
  }));
  if (reduced) return null;

  // Rounded, as a clock change makes a day an hour longer or shorter.
  const daysBetween = (a: Date, b: Date) =>
    Math.round((b.getTime() - a.getTime()) / DAY_MS);
  const midnight = new Date(day.getFullYear(), day.getMonth(), day.getDate());
  const week = weekStartOf(midnight);
  const first = weekStartOf(new Date(day.getFullYear(), day.getMonth(), 1));
  return (
    <View
      style={[
        styles.cell,
        {
          left: daysBetween(week, midnight) * cellW,
          top: (daysBetween(first, week) / 7) * cellH,
          width: cellW,
          height: cellH,
        },
      ]}
      testID="today-sheen"
    >
      <Animated.View style={[{ width: band, height: cellH }, crossing]}>
        <Svg width={band} height={cellH}>
          <Defs>
            <LinearGradient id="today-sheen" x1="0" y1="0" x2="1" y2="0">
              <Stop offset="0" stopColor="#FFFFFF" stopOpacity={0} />
              <Stop offset="0.5" stopColor="#FFFFFF" stopOpacity={0.6} />
              <Stop offset="1" stopColor="#FFFFFF" stopOpacity={0} />
            </LinearGradient>
          </Defs>
          <Rect width={band} height={cellH} fill="url(#today-sheen)" />
        </Svg>
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  cell: {
    position: 'absolute',
    overflow: 'hidden',
    pointerEvents: 'none',
  },
});
