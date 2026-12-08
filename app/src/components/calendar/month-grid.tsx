import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  FlatList,
  Platform,
  StyleSheet,
  type ListRenderItemInfo,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ViewStyle,
  type ViewToken,
  View,
} from 'react-native';

import type { CalEvent } from '@/caldav/types';
import type { EventLook } from '@/components/calendar/event-chip';
import {
  DragCopy,
  MoveScopeAsk,
  useEventDrag,
} from '@/components/calendar/event-drag';
import {
  COUNTER_FOOTPRINT,
  DAY_NUMBER_HEIGHT,
  EVENT_GAP,
  SLOT_HEIGHT,
  WeekRow,
} from '@/components/calendar/week-row';
import type { Gestures } from '@/config/gestures';
import type { EditScope } from '@/data/events';
import {
  addDays,
  buildMonthRange,
  buildWeekRange,
  landingIndex,
  monthIndexIn,
  monthStartWeekIndices,
  nearestSnapIndex,
  weekIndexOfDay,
  weekStartOf,
  type MonthAnchor,
} from '@/utils/calendar-grid';
import { parseDay, toDateString } from '@/utils/date';
import { dayAtPoint } from '@/utils/event-drag';

export type MonthGridHandle = {
  /** Jump to (year, month0)'s row. Animated only for an adjacent month — a
   *  long glide outruns row mounting and shows empty rows on the way. */
  scrollToMonth: (year: number, month0: number, animated: boolean) => void;
};

type Props = {
  /** Measured grid pane size — the grid must only mount once these are known
   *  (defines row height AND sidesteps Android's initialScrollIndex-at-zero-height bug). */
  width: number;
  height: number;
  events: CalEvent[];
  /** Today's dateString. */
  today: string;
  /** Month to land on at mount (deep-linked day's month or today's). */
  initialMonth: MonthAnchor;
  /** The settled month — days outside it render dimmed. Held for the whole
   *  drag so the grid never reshades under the finger; it flips once, on
   *  landing, which is why this is the settled month and not the live one. */
  focusedMonth: MonthAnchor;
  /** The month the scroll position currently reads as — drives the header
   *  label, live, with nothing to settle first. */
  onMonthChange: (anchor: MonthAnchor) => void;
  /** Fired once scrolling has stopped — drives the dimming and the fetch, so
   *  a fling across several months costs one fetch rather than one per month. */
  onMonthSettled: (anchor: MonthAnchor) => void;
  /** Fired once, when the initial month's row first becomes viewable — i.e.
   *  the grid is verifiably rendering at its landing position. */
  onAnchored: () => void;
  /** A day to flash, with a nonce so the same day can flash more than once —
   *  how a widget tap says which day it landed on (see month-screen). */
  pulse: { day: string; nonce: number } | null;
  onOpenDay: (day: string) => void;
  onPressEvent: (event: CalEvent) => void;
  onCreateOnDay: (day: string) => void;
  /** What taps and holds do (see WeekRow). */
  gestures?: Gestures;
  /** Discover mode's drawing and hold (see WeekRow). */
  eventLook?: (event: CalEvent) => EventLook;
  onHoldEvent?: (event: CalEvent) => boolean;
  /** Discover mode is on (today's fill turns orange). */
  discover?: boolean;
  /** Web: an event dragged to another day (see event-drag). Which events
   *  may be, which dates a repeating one asks about (more than one answer
   *  asks; one is taken as given), and the move itself, which the drag's
   *  marks wait for. Without `onMoveEvent` nothing drags. */
  canMoveEvent?: (event: CalEvent) => boolean;
  moveScopes?: (event: CalEvent) => EditScope[];
  onMoveEvent?: (
    event: CalEvent,
    fromDay: string,
    toDay: string,
    scope: EditScope
  ) => Promise<void>;
};

/**
 * Which of the six visible rows today's week lands on when the app opens.
 * Zero puts it flush against the header, where the month it belongs to is
 * invisible; a calendar is read forwards, so one row of history is worth more
 * than three are.
 *
 * A launch pose, not a resting place: the grid rests on months, so the first
 * swipe snaps to a month page and there is no way back to this offset. Today
 * goes to a clean month page by design. Native only — on web a mandatory CSS
 * snap pulls an off-month offset straight back to the month line, so the pose
 * would show for a frame and then vanish.
 */
const TODAY_LANDING_ROW = 1;

/** Rows the pane shows at once — the grid is six weeks tall by construction. */
const VISIBLE_ROWS = 6;

const NO_EVENTS: CalEvent[] = [];

/** Any sliver of the anchor row counts; fire without waiting for a gesture. */
const VIEWABILITY_CONFIG = {
  itemVisiblePercentThreshold: 1,
  waitForInteraction: false,
};

/** Quiet time before a scroll position counts as settled. Both platforms use
 *  it: Android's own drag-end lands the month, but nothing reports the end of
 *  the glide that follows, and web has no drag events at all. */
const SETTLE_MS = 150;

/**
 * How web pages by month. RNW forwards unknown camelCase styles straight to
 * CSS, and CSS creates a snap position only at an element that declares an
 * alignment — so aligning month-start rows ALONE quantizes scrolling to
 * months. (RNW's own `pagingEnabled` aligns every child, which on a ribbon of
 * weeks would snap per week; it is deliberately not used.) Handing this to the
 * browser also covers the scroll sources JS never saw — keyboard, scrollbar,
 * find-in-page — which used to leave the grid parked between months.
 */
const WEB_SNAP_TYPE = 'y mandatory';
/** What snapping is loosened to while a jump lands. Not 'none': Firefox, once
 *  snapping has been off, re-snaps to a row years away the moment it is turned
 *  back to mandatory. Proximity only pulls when a row is close, and the far
 *  destination has none until its rows mount. */
const WEB_SNAP_HELD = 'y proximity';
const WEB_SNAP_CONTAINER =
  Platform.OS === 'web'
    ? ({ scrollSnapType: WEB_SNAP_TYPE } as unknown as ViewStyle)
    : null;

/** The soonest snapping is handed back after a jump, and how often it asks
 *  again while the destination rows are still not on screen (see `jumpTo`),
 *  up to SNAP_RESTORE_TRIES times. */
const SNAP_RESTORE_MS = 300;
const SNAP_RETRY_MS = 50;
const SNAP_RESTORE_TRIES = 40;

/** How recently the grid must have moved for a jump to treat it as still
 *  moving: past the pause a browser leaves between the wheel stopping and its
 *  own glide to the nearest month. */
const UNSETTLED_MS = 700;
/** How long the mouse wheel must be still for a trackpad's coasting to count
 *  as over, and the longest a jump waits for that (see `restart`). */
const WHEEL_QUIET_MS = 120;
const HOLD_MAX_MS = 1500;

/** The scroller's DOM node on web (RNW), null on native. */
function scrollerNode(list: FlatList<string> | null): HTMLElement | null {
  if (Platform.OS !== 'web' || !list) return null;
  return (list.getScrollableNode() as HTMLElement | null) ?? null;
}

/** Is a day cell mounted in the visible part of the scroller? False while the
 *  rows of a far jump have not mounted yet and only empty space is there; the
 *  rows that are mounted then sit off screen, around where the grid was.
 *  Read from the cells' own boxes: a hit test answers differently from one
 *  browser to the next, and in Firefox never named a cell. */
function showsCell(node: HTMLElement): boolean {
  const box = node.getBoundingClientRect();
  for (const cell of node.querySelectorAll('[role="button"]')) {
    const { top, bottom } = cell.getBoundingClientRect();
    if (bottom > box.top && top < box.bottom) return true;
  }
  return false;
}

/** Defensive cap on the week walk for one event — a malformed far-future end
 *  must not spin. Two years of weeks is far past any real grid event. */
const MAX_EVENT_WEEKS = 104;

/** Bucket events by the week rows they touch, keyed by week-start dateString. */
function bucketByWeek(events: CalEvent[]): Map<string, CalEvent[]> {
  const map = new Map<string, CalEvent[]>();
  for (const event of events) {
    const lastMs = Math.max(event.start.getTime(), event.end.getTime() - 1);
    const last = weekStartOf(new Date(lastMs)).getTime();
    let cursor = weekStartOf(event.start);
    for (let i = 0; cursor.getTime() <= last && i < MAX_EVENT_WEEKS; i++) {
      const key = toDateString(cursor);
      const list = map.get(key);
      if (list) list.push(event);
      else map.set(key, [event]);
      cursor = addDays(cursor, 7);
    }
  }
  return map;
}

const keyExtractor = (week: string) => week;

/**
 * The month grid: one continuous ribbon of week rows spanning 1900 to 2100.
 * Weeks — not months — are the list unit, because a month's own six rows always
 * overrun into the next month's six by one or two, and two month-sized pages
 * would each have to draw that shared week. One row per week means no week can
 * be drawn twice, at any scroll position, including a drag held still.
 *
 * One swipe is still one month: the months a scroll can land on are rows
 * `monthStartWeekIndices` names, four or five rows apart. Android measures the
 * drag against those offsets on release (FLIP_FRACTION, in calendar-grid);
 * web declares them to the browser as CSS scroll-snap positions and lets it
 * page natively. The header follows the nearest of those offsets live, while
 * the dimming waits for the scroll to stop — see `focusedMonth`.
 */
export const MonthGrid = forwardRef<MonthGridHandle, Props>(function MonthGrid(
  {
    width,
    height,
    events,
    today,
    initialMonth,
    focusedMonth,
    onMonthChange,
    onMonthSettled,
    onAnchored,
    pulse,
    onOpenDay,
    onPressEvent,
    onCreateOnDay,
    eventLook,
    onHoldEvent,
    discover,
    gestures,
    canMoveEvent,
    moveScopes,
    onMoveEvent,
  },
  ref
) {
  const listRef = useRef<FlatList<string>>(null);

  const months = useMemo(() => buildMonthRange(), []);
  const { rangeStart, weeks } = useMemo(() => buildWeekRange(months), [months]);
  /** Row index per month, index-parallel to `months`. */
  const snapRows = useMemo(
    () => monthStartWeekIndices(months, rangeStart),
    [months, rangeStart]
  );
  /** The same rows as a lookup — what marks a row as web's snap target. */
  const monthStartRows = useMemo(() => new Set(snapRows), [snapRows]);

  // Whole pixels: a row of 82.333px is laid out by the browser at the nearest
  // 1/64px, 261 rows down that is more than a pixel off the offsets worked out
  // here, and the browser's snapping then settles on a month years away. The
  // few pixels left over at the bottom are the grid's own ground.
  const rowHeight = Math.floor(height / 6);
  const snapOffsets = useMemo(
    () => snapRows.map((row) => row * rowHeight),
    [snapRows, rowHeight]
  );
  // Slots divide what is left of a cell under its day number. The division
  // rarely comes out whole, and the remainder is real space: the last strip
  // also stops EVENT_GAP short of its slot's floor, so the room beneath it is
  // the remainder plus that gap. The "+N more" counter is drawn against the
  // cell's bottom edge rather than laid into a slot, so when that room holds
  // it there is no need to surrender a slot — which is the difference between
  // a cell showing two two-line events and only showing one.
  const eventsHeight = rowHeight - DAY_NUMBER_HEIGHT;
  const slotCount = Math.max(0, Math.floor(eventsHeight / SLOT_HEIGHT));
  const roomUnderLastStrip = eventsHeight - slotCount * SLOT_HEIGHT + EVENT_GAP;
  const counterNeedsSlot = roomUnderLastStrip < COUNTER_FOOTPRINT;

  const clampIndex = useCallback(
    (index: number) => Math.min(Math.max(index, 0), months.length - 1),
    [months.length]
  );

  const indexOfMonth = useCallback(
    (anchor: MonthAnchor) => clampIndex(monthIndexIn(months[0], anchor)),
    [clampIndex, months]
  );

  // Map identity changes per fetch, so mounted rows re-render exactly when
  // data does.
  const weekEvents = useMemo(() => bucketByWeek(events), [events]);

  // Dragging an event to another day (web; see event-drag). The day under
  // the mouse is worked out from the layout, not asked of the page.
  const [moveAsk, setMoveAsk] = useState<{
    at: { x: number; y: number };
    scopes: EditScope[];
    choose: (scope: EditScope | null) => void;
  } | null>(null);
  const paneBox = useCallback(() => {
    const node = scrollerNode(listRef.current);
    return node ? node.getBoundingClientRect() : null;
  }, []);
  const locate = useCallback(
    (x: number, y: number) => {
      const node = scrollerNode(listRef.current);
      if (!node) return null;
      const box = node.getBoundingClientRect();
      return dayAtPoint({
        x: x - box.left,
        y: y - box.top,
        width: box.width,
        height: box.height,
        scrollTop: node.scrollTop,
        rowHeight,
        weeks,
      });
    },
    [rowHeight, weeks]
  );
  const drag = useEventDrag({
    enabled: Platform.OS === 'web' && onMoveEvent !== undefined,
    canDrag: (event) => canMoveEvent?.(event) ?? true,
    locate,
    onDrop: async (event, fromDay, toDay, at) => {
      if (!onMoveEvent) return;
      const scopes = moveScopes?.(event) ?? ['all'];
      let scope: EditScope | null = scopes[0] ?? 'all';
      if (scopes.length > 1) {
        const box = paneBox();
        scope = await new Promise<EditScope | null>((choose) =>
          setMoveAsk({
            at: { x: at.x - (box?.left ?? 0), y: at.y - (box?.top ?? 0) },
            scopes,
            choose,
          })
        );
        setMoveAsk(null);
      }
      if (scope) await onMoveEvent(event, fromDay, toDay, scope);
    },
  });
  const dragId = drag.state?.event.id ?? null;
  const dropOver = drag.state?.over ?? null;
  const copyOrigin = useCallback(() => {
    const box = paneBox();
    return { left: box?.left ?? 0, top: box?.top ?? 0 };
  }, [paneBox]);

  const initialIndex = indexOfMonth(initialMonth);
  /** The row the grid opens on. Today's own month opens a row above today's
   *  week so it is not flush against the header, so what is coming up shows
   *  below it; anything else (a deep link) opens at the month's first row. */
  const launchRow = useMemo(() => {
    const month = months[initialIndex];
    const today0 = parseDay(today) ?? new Date();
    const isTodaysMonth =
      month.year === today0.getFullYear() && month.month0 === today0.getMonth();
    if (!isTodaysMonth) return snapRows[initialIndex];
    const row = weekIndexOfDay(today0, rangeStart) - TODAY_LANDING_ROW;
    return Math.min(Math.max(row, 0), weeks.length - VISIBLE_ROWS);
  }, [months, snapRows, initialIndex, today, rangeStart, weeks.length]);
  const currentIndex = useRef(initialIndex);
  /** Still resting in the launch pose (today's week a row from the top, not
   *  the month's first row) — until the first drag or jump. The offset there
   *  is no measure of the month: in a month's last week it sits nearer the
   *  next month's first row, so reading it opened 31 October as November,
   *  October all dimmed. */
  const inLaunchPose = useRef(launchRow !== snapRows[initialIndex]);
  /** Web only: the launch row, made a snap position of its own while the grid
   *  rests there. Only month-start rows are snap positions, so without it the
   *  browser pulled the launch pose straight back to the month's first row.
   *  Dropped once the scroll leaves it, so paging is by month again. */
  const [launchSnap, setLaunchSnap] = useState<number | null>(() =>
    Platform.OS === 'web' && inLaunchPose.current ? launchRow : null
  );
  const leaveLaunchPose = useCallback(() => {
    inLaunchPose.current = false;
    setLaunchSnap(null);
  }, []);
  /** The row the grid is actually on — the launch pose to begin with, then the
   *  month it settles on. Restored on a pane resize, where using the month's
   *  own row instead threw the pose away on every launch: the height settles a
   *  frame or two after mount, so that effect runs during startup. */
  const currentRow = useRef(launchRow);
  /** The month a gesture started from — what the flip is measured against. */
  const dragFrom = useRef(initialIndex);
  /** And the offset it started from, which is NOT that month's offset while the
   *  grid is sitting in the launch pose — see landingIndex. */
  const dragFromOffset = useRef(0);
  // Settle latch. The month is reported once the scroll has been quiet for
  // SETTLE_MS — after the drag, after the glide, and after a browser snap
  // alike. Read through a ref so a pending timer never fires a stale month.
  const settleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const settleContext = useRef({ months, onMonthSettled });
  settleContext.current = { months, onMonthSettled };
  const armSettle = useCallback(() => {
    if (settleTimer.current) clearTimeout(settleTimer.current);
    settleTimer.current = setTimeout(() => {
      settleTimer.current = null;
      const ctx = settleContext.current;
      ctx.onMonthSettled(ctx.months[currentIndex.current]);
    }, SETTLE_MS);
  }, []);
  useEffect(
    () => () => {
      if (settleTimer.current) clearTimeout(settleTimer.current);
    },
    []
  );

  // Every programmatic scroll goes through here.
  //
  // On web the browser owns snapping, and it re-snaps a programmatic jump the
  // moment it lands. Under virtualization the destination row is not mounted
  // yet, so mandatory snap has nothing to snap to there and pulls the scroll
  // back to the nearest row that IS mounted — a Today jump four months back
  // stopped two months short, on a month nobody asked for. Snapping is
  // therefore suspended for the jump and handed back once the destination has
  // had time to mount. Inert on native, where the JS settle does the landing.
  const snapRestore = useRef<ReturnType<typeof setTimeout> | null>(null);
  const jumpTo = useCallback((offset: number, animated: boolean) => {
    const node = scrollerNode(listRef.current);
    if (node) {
      node.style.scrollSnapType = WEB_SNAP_HELD;
      if (snapRestore.current) clearTimeout(snapRestore.current);
      // Snapping returns once the destination is on screen. A fixed delay
      // lost the race after a window resize, when the list is slow to mount
      // a far row: the browser snapped to the nearest row it had, years away.
      const restore = (tries: number) => {
        snapRestore.current = null;
        const restored = scrollerNode(listRef.current);
        if (!restored) return;
        if (tries < SNAP_RESTORE_TRIES && !showsCell(restored)) {
          snapRestore.current = setTimeout(
            () => restore(tries + 1),
            SNAP_RETRY_MS
          );
          return;
        }
        restored.style.scrollSnapType = WEB_SNAP_TYPE;
      };
      snapRestore.current = setTimeout(() => restore(0), SNAP_RESTORE_MS);
    }
    listRef.current?.scrollToOffset({ offset, animated });
  }, []);
  useEffect(
    () => () => {
      if (snapRestore.current) clearTimeout(snapRestore.current);
    },
    []
  );

  // Web: a jump asked for while the grid is still moving. A trackpad coasts on
  // after the fingers lift, then the browser glides to the nearest month, and
  // neither can be called off: both carried the grid away from a jump, so
  // Today had to be clicked twice. The list is replaced by a new one, opened
  // on the jump's row, and the movement goes with the old one.
  const [restart, setRestart] = useState<{ run: number; row: number }>();
  const lastMove = useRef(0);
  const lastWheel = useRef(0);
  const holdTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    const onWheel = () => {
      lastWheel.current = Date.now();
    };
    const options = { passive: true, capture: true };
    window.addEventListener('wheel', onWheel, options);
    return () => {
      window.removeEventListener('wheel', onWheel, options);
      if (holdTimer.current) clearTimeout(holdTimer.current);
    };
  }, []);

  /** The offset a pane resize just put the grid back on, until the scroll is
   *  seen there. Scroll events raised around the resize carry the old offset,
   *  which read against the new row height names a month far earlier (a
   *  window made twice as tall halves it: years back). Taken as the month, it
   *  replaced currentRow and the restore then went to it. */
  const resizeTarget = useRef<number | null>(null);
  const resizeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const handleScroll = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    armSettle();
    lastMove.current = Date.now();
    if (resizeTarget.current !== null) {
      if (Math.abs(e.nativeEvent.contentOffset.y - resizeTarget.current) >= 1)
        return;
      resizeTarget.current = null;
    }
    if (inLaunchPose.current) {
      // Web raises no drag to end the pose (beginGesture), so a scroll half a
      // row or more off the launch row does, once the grid has landed there.
      if (
        Platform.OS !== 'web' ||
        !anchoredFired.current ||
        Math.abs(e.nativeEvent.contentOffset.y - launchRow * rowHeight) <
          rowHeight / 2
      )
        return;
      leaveLaunchPose();
    }
    // The header follows the scroll live: the month is whichever one the
    // offset is nearest, with nothing to settle afterwards.
    const index = nearestSnapIndex(snapOffsets, e.nativeEvent.contentOffset.y);
    if (index === currentIndex.current) return;
    currentIndex.current = index;
    currentRow.current = snapRows[index];
    onMonthChange(months[index]);
  };

  /** Note where a gesture began; its landing is measured from there. Only a
   *  real drag reaches this — the platform raises it for nothing else. */
  const beginGesture = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    leaveLaunchPose();
    dragFrom.current = currentIndex.current;
    dragFromOffset.current = e.nativeEvent.contentOffset.y;
  };

  /** Land the drag on its month. Android only — web is snapped by the browser
   *  from WEB_SNAP_CONTAINER, and RNW raises no drag events to run this from. */
  const handleScrollEndDrag = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const target = clampIndex(
      landingIndex(
        dragFrom.current,
        dragFromOffset.current,
        e.nativeEvent.contentOffset.y,
        snapOffsets,
        e.nativeEvent.velocity?.y ?? 0
      )
    );
    currentIndex.current = target;
    jumpTo(snapOffsets[target], true);
    currentRow.current = snapRows[target];
    onMonthChange(months[target]);
  };

  // Anchored latch: report once, the first time the initial month's row is
  // viewable at the landing position — the parent keeps the grid area covered
  // until then. Viewability recomputes on cell layout and list updates, not
  // just user scrolls, so this fires shortly after mount. The callback must
  // keep a stable identity (the list rejects a changing onViewableItemsChanged),
  // so it reads the moving parts from a ref. Held in state rather than
  // useCallback: a dev Fast Refresh re-runs every useCallback, deps or not,
  // and the list threw on the new identity after any edit beneath it.
  const anchoredFired = useRef(false);
  const anchorContext = useRef<{ key: string; onAnchored: () => void } | null>(
    null
  );
  useEffect(() => {
    anchorContext.current = {
      key: weeks[launchRow],
      onAnchored,
    };
  });
  const [handleViewableItemsChanged] = useState(
    () =>
      ({ viewableItems }: { viewableItems: ViewToken[] }) => {
        const ctx = anchorContext.current;
        if (anchoredFired.current || !ctx) return;
        if (viewableItems.some((token) => token.key === ctx.key)) {
          anchoredFired.current = true;
          ctx.onAnchored();
        }
      }
  );

  // Android hardening: initialScrollIndex can land at 0 in edge cases; one
  // idempotent post-mount jump to the intended offset costs nothing when it
  // already worked.
  const corrected = useRef(false);
  const handleContentSizeChange = () => {
    if (corrected.current) return;
    corrected.current = true;
    jumpTo(launchRow * rowHeight, false);
  };

  // The new list of a restart: put on its row before it is painted, and deaf
  // to the wheel until what is left of the coasting has died down.
  useLayoutEffect(() => {
    const node = scrollerNode(listRef.current);
    if (!restart || !node) return;
    node.scrollTop = currentRow.current * rowHeight;
    node.style.overflowY = 'hidden';
    const from = Date.now();
    const release = () => {
      const now = Date.now();
      const left = Math.max(from, lastWheel.current) + WHEEL_QUIET_MS - now;
      if (left > 0 && now - from < HOLD_MAX_MS)
        holdTimer.current = setTimeout(release, left);
      else node.style.overflowY = '';
    };
    if (holdTimer.current) clearTimeout(holdTimer.current);
    release();
    // Only on a restart: a resize has its own effect, below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [restart]);

  // Pane resize (rotation / window resize): the row height changed, so put the
  // current month back under the viewport.
  // A layout effect, so the jump lands in the same frame as the new row
  // heights, before the browser raises a scroll for the stale offset.
  const prevHeight = useRef(height);
  useLayoutEffect(() => {
    if (prevHeight.current === height) return;
    prevHeight.current = height;
    const offset = currentRow.current * rowHeight;
    resizeTarget.current = offset;
    if (resizeTimer.current) clearTimeout(resizeTimer.current);
    // Let go even if the scroll never reports the target (already there).
    resizeTimer.current = setTimeout(() => {
      resizeTarget.current = null;
      resizeTimer.current = null;
    }, SNAP_RESTORE_MS);
    jumpTo(offset, false);
  }, [height, rowHeight, jumpTo]);
  useEffect(
    () => () => {
      if (resizeTimer.current) clearTimeout(resizeTimer.current);
    },
    []
  );

  useImperativeHandle(
    ref,
    () => ({
      scrollToMonth(year, month0, animated) {
        leaveLaunchPose();
        const index = indexOfMonth({ year, month0 });
        const adjacent = Math.abs(index - currentIndex.current) <= 1;
        currentIndex.current = index;
        currentRow.current = snapRows[index];
        const moved = Math.max(lastMove.current, lastWheel.current);
        if (Platform.OS === 'web' && Date.now() - moved < UNSETTLED_MS) {
          lastMove.current = 0;
          const row = snapRows[index];
          setRestart((prev) => ({ run: (prev?.run ?? 0) + 1, row }));
        } else jumpTo(snapOffsets[index], animated && adjacent);
        // An explicit jump knows its destination synchronously, so it reports
        // it rather than waiting to be told by the scroll. Leaving this to the
        // settle timer made Today a coin flip: the fetch and the dimming hang
        // off the settle, and a programmatic scroll does not reliably emit the
        // scroll events that arm it — Today landed on the right month with
        // every day dimmed and not one event fetched for it.
        onMonthChange(months[index]);
        onMonthSettled(months[index]);
      },
    }),
    [
      indexOfMonth,
      snapOffsets,
      snapRows,
      months,
      onMonthChange,
      onMonthSettled,
      jumpTo,
      leaveLaunchPose,
    ]
  );

  // FlatList treats its cells as pure: they re-render when `data` or
  // `extraData` changes and not otherwise. Both of the things a mounted row
  // draws from live outside `data` — which month is focused (dimming) and the
  // fetched events, and what a tap does (gestures) — so without this a row mounted before a jump keeps the
  // focus and the chips it first rendered with. Pressing Today four months
  // back landed on the right month with every day dimmed and no events on it.
  const extraData = useMemo(
    () => ({
      focusedMonth,
      weekEvents,
      pulse,
      eventLook,
      discover,
      gestures,
      dragId,
      dropOver,
      launchSnap,
    }),
    [
      focusedMonth,
      weekEvents,
      pulse,
      eventLook,
      discover,
      gestures,
      dragId,
      dropOver,
      launchSnap,
    ]
  );

  const renderItem = ({ item, index }: ListRenderItemInfo<string>) => (
    <WeekRow
      weekStart={item}
      rowHeight={rowHeight}
      cellWidth={width / 7}
      slotCount={slotCount}
      counterNeedsSlot={counterNeedsSlot}
      events={weekEvents.get(item) ?? NO_EVENTS}
      todayStr={today}
      focusedYear={focusedMonth.year}
      focusedMonth0={focusedMonth.month0}
      isMonthStart={monthStartRows.has(index) || index === launchSnap}
      pulse={pulse}
      onOpenDay={onOpenDay}
      onPressEvent={onPressEvent}
      onCreateOnDay={onCreateOnDay}
      eventLook={eventLook}
      onHoldEvent={onHoldEvent}
      discover={discover}
      gestures={gestures}
      dragId={dragId}
      // Only the row it falls in, so a move across the grid redraws two
      // rows rather than every one mounted.
      dropDay={dropOver?.week === item ? dropOver.day : null}
      onDragEvent={onMoveEvent ? drag.begin : undefined}
    />
  );

  return (
    <View style={styles.pane}>
      <FlatList
        key={restart?.run}
        ref={listRef}
        testID="month-grid"
        style={[styles.list, WEB_SNAP_CONTAINER]}
        data={weeks}
        renderItem={renderItem}
        keyExtractor={keyExtractor}
        extraData={extraData}
        getItemLayout={(_, index) => ({
          length: rowHeight,
          offset: rowHeight * index,
          index,
        })}
        initialScrollIndex={restart?.row ?? launchRow}
        initialNumToRender={8}
        windowSize={7}
        // No pagingEnabled: its threshold is half a page and is not tunable, so
        // handleScrollEndDrag decides instead. Zero deceleration means the
        // content stops dead under the finger on release, leaving that decision
        // — and the glide to the chosen month — entirely ours. Web has no
        // momentum to suppress and is snapped by the browser instead.
        decelerationRate={Platform.OS === 'web' ? undefined : 0}
        onScrollBeginDrag={Platform.OS === 'web' ? undefined : beginGesture}
        onScrollEndDrag={
          Platform.OS === 'web' ? undefined : handleScrollEndDrag
        }
        onViewableItemsChanged={handleViewableItemsChanged}
        viewabilityConfig={VIEWABILITY_CONFIG}
        scrollEventThrottle={16}
        onScroll={handleScroll}
        onContentSizeChange={handleContentSizeChange}
        onScrollToIndexFailed={({ index }) => jumpTo(index * rowHeight, false)}
        showsVerticalScrollIndicator={false}
      />
      <DragCopy lift={drag.lift} origin={copyOrigin} />
      {moveAsk && (
        <MoveScopeAsk
          at={moveAsk.at}
          pane={{ width, height }}
          scopes={moveAsk.scopes}
          onChoose={moveAsk.choose}
          onCancel={() => moveAsk.choose(null)}
        />
      )}
    </View>
  );
});

const styles = StyleSheet.create({
  pane: {
    flex: 1,
  },
  list: {
    flex: 1,
  },
});
