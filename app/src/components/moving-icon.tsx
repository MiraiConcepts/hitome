import { useEffect, type ComponentType } from 'react';
import { StyleSheet, View } from 'react-native';
import Animated, {
  Easing,
  interpolate,
  useAnimatedProps,
  useAnimatedStyle,
  useSharedValue,
  withSequence,
  withSpring,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import Svg, { Path } from 'react-native-svg';

import {
  AddBoxIcon,
  AddIcon,
  AddPlusIcon,
  CalendarEventIcon,
  CalendarPageIcon,
  CalendarRingsIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  SearchIcon,
  SettingsIcon,
  ShareArrowIcon,
  ShareIcon,
  ShareTrayIcon,
  TelescopeIcon,
  TelescopeLegsIcon,
  TelescopeTubeIcon,
  TrashIcon,
  UndoIcon,
  type IconProps,
} from '@/components/icons';
import type { PressState } from '@/utils/feedback';

type Pose = {
  translateX?: number;
  translateY?: number;
  rotate?: number;
  scaleY?: number;
};

type Move = {
  /** Plays through once when touched; otherwise it goes to its last pose and
   *  stays there until let go. */
  once: boolean;
  ms: number;
  /** Evenly spaced from start to end. Lengths are in the icon's own 24ths. */
  poses: Pose[];
  /** The point it turns on, in 24ths. */
  origin?: readonly [number, number];
  /** The part that moves and the part that stays, when not all of it does. */
  parts?: {
    still: ComponentType<IconProps>;
    moving: ComponentType<IconProps>;
  };
};

/** What each icon does under the mouse or the finger. An icon that is not
 *  here only answers the click. */
const MOVES = new Map<ComponentType<IconProps>, Move>([
  [
    // Looks around.
    SearchIcon,
    {
      once: true,
      ms: 600,
      poses: [
        {},
        { translateX: 2, translateY: -2 },
        { translateX: 3, translateY: 1 },
        { translateX: -1, translateY: 2 },
        {},
      ],
    },
  ],
  [
    // Scans the sky.
    TelescopeIcon,
    {
      once: true,
      ms: 800,
      poses: [{}, { rotate: -18 }, { rotate: 10 }, {}],
      origin: [12, 13],
      parts: { still: TelescopeLegsIcon, moving: TelescopeTubeIcon },
    },
  ],
  [
    // The plus makes a quarter turn.
    AddIcon,
    {
      once: false,
      ms: 280,
      poses: [{}, { rotate: 90 }],
      parts: { still: AddBoxIcon, moving: AddPlusIcon },
    },
  ],
  [
    // Rocks.
    SettingsIcon,
    { once: true, ms: 500, poses: [{}, { rotate: -22 }, { rotate: 22 }, {}] },
  ],
  [
    // The arrow rises out of the tray.
    ShareIcon,
    {
      once: true,
      ms: 500,
      poses: [{}, { translateY: -5 }, { translateY: 1 }, {}],
      parts: { still: ShareTrayIcon, moving: ShareArrowIcon },
    },
  ],
  [
    // The page folds up over its rings and drops back.
    CalendarEventIcon,
    {
      once: true,
      ms: 600,
      poses: [{}, { scaleY: 0.05 }, {}],
      origin: [12, 5],
      parts: { still: CalendarRingsIcon, moving: CalendarPageIcon },
    },
  ],
  [
    // Shakes on its base.
    TrashIcon,
    {
      once: true,
      ms: 400,
      poses: [{}, { rotate: -9 }, { rotate: 9 }, { rotate: -9 }, {}],
      origin: [12, 20],
    },
  ],
  // Slide the way they point.
  [ChevronLeftIcon, { once: false, ms: 280, poses: [{}, { translateX: -3 }] }],
  [ChevronRightIcon, { once: false, ms: 280, poses: [{}, { translateX: 3 }] }],
  // Draws itself again (RedrawnUndo).
  [UndoIcon, { once: true, ms: 450, poses: [{}, {}] }],
]);

/** How far an icon shrinks under a click, and the spring it comes back on. */
const SQUASH = 0.72;
const SPRING = { damping: 9, stiffness: 320 };

/**
 * An icon that moves when its button is touched: its own move under the mouse
 * (on a phone, under the finger), and a squash and spring on the click. Give
 * it what the Pressable around it hands its children. All of it stands still
 * when the device asks for reduced motion (Reanimated's default).
 */
export function MovingIcon({
  icon: Icon,
  size = 24,
  color,
  pressed,
  hovered,
}: IconProps & PressState & { icon: ComponentType<IconProps> }) {
  const move = MOVES.get(Icon);
  const touched = pressed || Boolean(hovered);
  const at = useSharedValue(move?.once ? 1 : 0);
  const scale = useSharedValue(1);

  useEffect(() => {
    if (!move) return;
    if (!move.once)
      at.value = withTiming(touched ? 1 : 0, {
        duration: move.ms,
        easing: Easing.out(Easing.back(1.7)),
      });
    else if (touched)
      at.value = withSequence(
        withTiming(0, { duration: 0 }),
        withTiming(1, { duration: move.ms, easing: Easing.inOut(Easing.quad) })
      );
  }, [touched, move, at]);

  useEffect(() => {
    scale.value = pressed
      ? withTiming(SQUASH, { duration: 60 })
      : withSpring(1, SPRING);
  }, [pressed, scale]);

  const squash = useAnimatedStyle(() => ({
    transform: [{ scale: scale.value }],
  }));

  const unit = size / 24;
  const stops = move
    ? move.poses.map((_, i) => i / (move.poses.length - 1))
    : [];
  const xs = move?.poses.map((p) => (p.translateX ?? 0) * unit) ?? [];
  const ys = move?.poses.map((p) => (p.translateY ?? 0) * unit) ?? [];
  const turns = move?.poses.map((p) => p.rotate ?? 0) ?? [];
  const folds = move?.poses.map((p) => p.scaleY ?? 1) ?? [];
  const posed = useAnimatedStyle(() =>
    stops.length < 2
      ? {}
      : {
          transform: [
            { translateX: interpolate(at.value, stops, xs) },
            { translateY: interpolate(at.value, stops, ys) },
            { rotate: `${interpolate(at.value, stops, turns)}deg` },
            { scaleY: interpolate(at.value, stops, folds) },
          ],
        }
  );
  const origin = move?.origin && {
    transformOrigin: [move.origin[0] * unit, move.origin[1] * unit, 0],
  };

  const Still = move?.parts?.still;
  const Moving = move?.parts?.moving ?? Icon;
  return (
    <Animated.View style={[{ width: size, height: size }, styles.box, squash]}>
      {Still && (
        <View style={StyleSheet.absoluteFill}>
          <Still size={size} color={color} />
        </View>
      )}
      <Animated.View style={[origin, posed]}>
        {Icon === UndoIcon ? (
          <RedrawnUndo size={size} color={color} at={at} />
        ) : (
          <Moving size={size} color={color} />
        )}
      </Animated.View>
    </Animated.View>
  );
}

const AnimatedPath = Animated.createAnimatedComponent(Path);

/** The undo arrow's two lines and their lengths: the shaft is drawn first,
 *  from its tail, then the head. */
const SHAFT = { d: 'M15 18h1a4 4 0 1 0 0-8H5', length: 25 };
const HEAD = { d: 'M9 14l-4-4l4-4', length: 12 };
const HEAD_FROM = 0.65;

function RedrawnUndo({
  size,
  color,
  at,
}: {
  size: number;
  color: string;
  at: SharedValue<number>;
}) {
  const shaft = useAnimatedProps(() => ({
    strokeDashoffset: interpolate(
      at.value,
      [0, HEAD_FROM, 1],
      [SHAFT.length, 0, 0]
    ),
  }));
  const head = useAnimatedProps(() => ({
    strokeDashoffset: interpolate(
      at.value,
      [0, HEAD_FROM, 1],
      [HEAD.length, HEAD.length, 0]
    ),
  }));
  const line = {
    stroke: color,
    strokeWidth: 2,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    fill: 'none',
  } as const;
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24">
      <AnimatedPath
        {...line}
        d={SHAFT.d}
        strokeDasharray={[SHAFT.length, SHAFT.length]}
        animatedProps={shaft}
      />
      <AnimatedPath
        {...line}
        d={HEAD.d}
        strokeDasharray={[HEAD.length, HEAD.length]}
        animatedProps={head}
      />
    </Svg>
  );
}

const styles = StyleSheet.create({
  // The button around it takes the touch.
  box: {
    pointerEvents: 'none',
  },
});
