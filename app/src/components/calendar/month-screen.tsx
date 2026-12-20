import { router, usePathname } from 'expo-router';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
} from 'react';
import {
  AppState,
  BackHandler,
  Linking,
  PanResponder,
  Platform,
  StyleSheet,
  View,
} from 'react-native';
import Animated, {
  runOnJS,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import {
  SafeAreaView,
  useSafeAreaInsets,
} from 'react-native-safe-area-context';

import { runAlarmReconcile } from '@/alarms/runner';
import {
  commitDeletes,
  ConflictError,
  deleteEvent,
  undoDelete as undoDeleteOnServer,
  type EditScope,
  type GoingScope,
  requestSync,
  setGoing,
  listCalendars,
  type CalendarChoice,
} from '@/data/events';
import { moveToDay } from '@/data/event-move';
import { readRecurrence } from '@/caldav/rrule';
import type { CalEvent } from '@/caldav/types';
import { BlurTarget } from '@/components/blur-backdrop';
import { LARGE_SPINNER } from '@/components/boot-screen';
import { markCalendarReady } from '@/components/calendar/calendar-ready';
import { ConnectionProblem } from '@/components/calendar/connection-problem';
import { DayPopover } from '@/components/calendar/day-popover';
import { SearchScreen } from '@/components/calendar/search-screen';
import {
  DiscoverGround,
  useDiscoverFade,
} from '@/components/calendar/discover-fade';
import {
  CASCADE_DONE_MS,
  CascadeCover,
} from '@/components/calendar/cascade-cover';
import type { EventLook } from '@/components/calendar/event-chip';
import {
  EventEditor,
  type EditorResult,
} from '@/components/calendar/event-editor';
import {
  MonthGrid,
  type MonthGridHandle,
} from '@/components/calendar/month-grid';
import { HEADER_GROUND, MonthHeader } from '@/components/calendar/month-header';
import { SHEEN_DONE_MS, TodaySheen } from '@/components/calendar/today-sheen';
import { MonthPicker } from '@/components/calendar/month-picker';
import { MonthPicture } from '@/components/calendar/month-picture';
import { SNACK_SPOT, SnackBar, snackMs } from '@/components/snack-bar';
import {
  AlertCircleIcon,
  CalendarPlusIcon,
  InfoCircleIcon,
  CheckIcon,
  type IconProps,
  RefreshIcon,
  TelescopeIcon,
  TrashIcon,
  WifiOffIcon,
  UndoIcon,
} from '@/components/icons';
import { Spinner } from '@/components/spinner';
import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { AccentColor, OnAccentColor, Spacing } from '@/constants/theme';
import { Messages } from '@/constants/messages';
import { useTheme } from '@/hooks/use-theme';
import {
  classifyConnectError,
  webConnectionProblem,
  writeFailureMessage,
} from '@/config/dav-config';
import { recheckSource } from '@/config/source';
import { ensureDefaultAlert } from '@/config/alert-pref';
import {
  DEFAULT_GESTURES,
  useGestures,
  type Gestures,
} from '@/config/gestures';
import { useCalendarKeys } from '@/hooks/use-calendar-keys';
import { useEscapeKey } from '@/hooks/use-escape-key';
import { useDeepLink } from '@/hooks/use-deep-link';
import { useMonthEvents } from '@/hooks/use-month-events';
import {
  onCalendar,
  roleOf,
  useCalendarRoles,
} from '@/config/calendar-visibility';
import { getFirstDayOfWeek, type MonthAnchor } from '@/utils/calendar-grid';
import { eventDays, parseDay, toDateString } from '@/utils/date';
import {
  applyMoves,
  dayDelta,
  shiftByDays,
  type MovePreview,
} from '@/utils/event-drag';
import { trayLink } from '@/utils/discover';
import { shareEvent } from '@/utils/share-event';
import {
  captureMonth,
  deliverMonth,
  type MonthPicture as Picture,
} from '@/utils/share-month';
import { refreshAgendaWidget } from '@/widget/app-refresh';

type EditorState =
  | { mode: 'closed' }
  | { mode: 'create'; day: string }
  | { mode: 'edit'; event: CalEvent; askDelete?: boolean };

type Snack = {
  message: string;
  /** What happened, as a glyph on the toast's accent block. */
  icon: ComponentType<IconProps>;
  undo?: { event: CalEvent; scope: EditScope };
  /** Undo for anything but a delete: puts the change back (going ↔ not). */
  revert?: () => void;
} | null;

/** A widget row tapped and not yet resolved: the id to look for, the day to
 *  fall back to, and the freshness stamp that was current when the tap landed.
 *  A miss only means "gone" once that stamp has moved — i.e. the server has
 *  answered since. Comparing stamps rather than clocks keeps this pure and is
 *  the more precise question anyway. */
type PendingEvent = { id: string; day: string; since: Date | null } | null;

/** Deep links already acted on, kept across rebuilds of the screen. */
const actedOn = new Set<string>();

/** How long to wait for a fetch before treating a widget-tapped event as gone.
 *  Off the tailnet nothing will ever land, and hanging on an unresolved tap is
 *  worse than showing the day. */
const RESOLVE_TIMEOUT_MS = 6_000;

function monthOfDay(day: string | null, fallback: Date): MonthAnchor {
  const date = (day ? parseDay(day) : null) ?? fallback;
  return { year: date.getFullYear(), month0: date.getMonth() };
}

function sameMonth(a: MonthAnchor, b: MonthAnchor): boolean {
  return a.year === b.year && a.month0 === b.month0;
}

export function MonthScreen() {
  const insets = useSafeAreaInsets();
  const today = toDateString(new Date());

  // Widget deep links: `?day=YYYY-MM-DD` lands the grid on that day's month;
  // `?event=<id>` additionally opens that event once a fetch has landed;
  // `?new=` (a nonce so repeat taps re-fire) opens the new-event editor.
  const link = useDeepLink();
  const dayParam = link.day && parseDay(link.day) ? link.day : null;
  // A link opens its event (or the new-event editor) once. The screen is
  // rebuilt without the app relaunching (a new week start keys it), and a
  // rebuild that re-read the last link reopened a widget-tapped event behind
  // Settings, where the next Back closed it instead of leaving Settings.
  //
  // "Once" is once per arrival (link.serial), not once per link text: tapping
  // the same widget row again is a new arrival and must open it again, and the
  // widget cannot put anything that differs between taps into its link.
  const eventKey = link.event && `event:${link.serial}:${link.event}`;
  const newKey = link.new && `new:${link.serial}:${link.new}`;
  const eventParam =
    link.event && eventKey && !actedOn.has(eventKey) ? link.event : null;
  const newParam = link.new && newKey && !actedOn.has(newKey) ? link.new : null;
  useEffect(() => {
    if (eventKey) actedOn.add(eventKey);
    if (newKey) actedOn.add(newKey);
  }, [eventKey, newKey]);

  const bottomInset = Platform.select({
    web: Spacing.four,
    default: insets.bottom + Spacing.three,
  });

  // Cold start lands on the deep-linked day's month via initialScrollIndex.
  const [initialMonth] = useState<MonthAnchor>(() =>
    monthOfDay(dayParam, new Date())
  );
  // Two months, deliberately. `month` tracks the scroll live and drives the
  // header label; `settledMonth` only moves once scrolling has stopped, and
  // drives the day dimming and the fetch — so the grid does not reshade under
  // a finger mid-drag, and a fling across several months costs one fetch.
  const [month, setMonth] = useState<MonthAnchor>(initialMonth);
  const [settledMonth, setSettledMonth] = useState<MonthAnchor>(initialMonth);
  const [editor, setEditor] = useState<EditorState>(
    newParam ? { mode: 'create', day: today } : { mode: 'closed' }
  );
  const [snack, setSnack] = useState<Snack>(null);
  const [popoverDay, setPopoverDay] = useState<string | null>(null);
  const [pickingMonth, setPickingMonth] = useState(false);
  const [searching, setSearching] = useState(false);
  /** Bumped by a save made from a search result: search reads again. */
  const [searchReload, setSearchReload] = useState(0);
  const gestures = useGestures();
  // Spins the header's refresh icon — only for button-pressed refreshes, not
  // the fetches that follow scrolling or the foreground poll.
  const [manualRefreshing, setManualRefreshing] = useState(false);
  const [gridSize, setGridSize] = useState<{
    width: number;
    height: number;
  } | null>(null);
  // The grid can take a few frames (occasionally longer) after mount to be
  // truly rendering at its landing position — until it reports anchored, a
  // cover with a spinner sits over the grid area so no half-anchored state
  // ever paints. Latched: resizes re-anchor instantly and stay uncovered.
  const [gridAnchored, setGridAnchored] = useState(false);
  const onGridAnchored = useCallback(() => {
    setGridAnchored(true);
    markCalendarReady();
  }, []);
  // A spinner over the cover only once anchoring has taken a noticeable
  // while: a quick anchor (the usual case) shows a still background that
  // fades away, not a spinner flashing for a frame or two.
  const [coverSpinner, setCoverSpinner] = useState(false);
  useEffect(() => {
    if (gridAnchored) return;
    const timer = setTimeout(
      () => setCoverSpinner(true),
      COVER_SPINNER_DELAY_MS
    );
    return () => clearTimeout(timer);
  }, [gridAnchored]);
  // Safety valve for environments where viewability callbacks never fire
  // (e.g. a hidden tab suspending rAF): show the grid regardless after 4s.
  useEffect(() => {
    if (gridAnchored) return;
    const timer = setTimeout(() => setGridAnchored(true), 4000);
    return () => clearTimeout(timer);
  }, [gridAnchored]);

  const gridRef = useRef<MonthGridHandle>(null);

  // The widget's `+` deep-links `?new=<nonce>`; open the new-event editor (dated
  // today). Cold start seeds it above; a fresh nonce (warm start) re-opens here.
  const [handledNewKey, setHandledNewKey] = useState(newParam && newKey);
  if (newParam && newKey !== handledNewKey) {
    setHandledNewKey(newKey);
    setEditor({ mode: 'create', day: today });
  }

  // A deep link that changes `?day=` while mounted (warm start) is reconciled
  // here — the React-recommended "adjust state during render" alternative to a
  // setState effect. The scroll itself runs in the effect below once the grid
  // is mounted (it only needs layout, not events — the grid is pure date math);
  // a ref marks the consumed value so the effect fires once per deep link.
  const dayKey = dayParam && `${link.serial}:${dayParam}`;
  const [handledDayKey, setHandledDayKey] = useState(dayKey);
  const [pendingScroll, setPendingScroll] = useState<{
    key: string;
    day: string;
  } | null>(null);
  if (dayParam && dayKey && dayKey !== handledDayKey) {
    setHandledDayKey(dayKey);
    setPendingScroll({ key: dayKey, day: dayParam });
  }
  const scrolledForKey = useRef<string | null>(null);
  useEffect(() => {
    if (!pendingScroll || !gridSize) return;
    if (scrolledForKey.current === pendingScroll.key) return;
    scrolledForKey.current = pendingScroll.key;
    const target = monthOfDay(pendingScroll.day, new Date());
    gridRef.current?.scrollToMonth(target.year, target.month0, false);
  }, [pendingScroll, gridSize]);

  // A tapped widget row carries the event's id alongside its day. The widget's
  // snapshot can be half an hour old, so the id is not trusted on sight: it is
  // matched against the month's events, and only declared gone once the server
  // has answered since the tap (or has clearly stopped answering). Gone means
  // the day's list — "here is what is actually on that day" is the honest reply
  // to a tap on something that no longer exists.
  const [pendingEvent, setPendingEvent] = useState<PendingEvent>(() =>
    eventParam && dayParam
      ? { id: eventParam, day: dayParam, since: null }
      : null
  );
  /** The day a widget tap landed on, waiting for the grid to be visible before
   *  it is flashed. */
  const [arrivedDay, setArrivedDay] = useState<string | null>(null);
  /** What the grid should flash, and a nonce so the same day can flash twice. */
  const [pulse, setPulse] = useState<{ day: string; nonce: number } | null>(
    null
  );

  /** Light crossing today, after a jump there. */
  const [sheen, setSheen] = useState<{
    run: number;
    day: Date;
    on: boolean;
  } | null>(null);
  useEffect(() => {
    if (!sheen?.on) return;
    const done = setTimeout(
      () => setSheen({ ...sheen, on: false }),
      SHEEN_DONE_MS
    );
    return () => clearTimeout(done);
  }, [sheen]);

  const monthDate = useMemo(
    () => new Date(month.year, month.month0, 1),
    [month]
  );
  const settledDate = useMemo(
    () => new Date(settledMonth.year, settledMonth.month0, 1),
    [settledMonth]
  );
  const {
    events: fetchedEvents,
    loading,
    error,
    authFailed,
    refresh,
    fetchedAt,
  } = useMonthEvents(settledDate);
  // Moves dropped on the grid that the server has yet to confirm: shown at
  // once, as Google Calendar does, and taken back if the save fails. A
  // saved one holds only until the next fetch lands, which has the move in
  // it: dropped in that same render, so the event never shows moved twice.
  const [movePreviews, setMovePreviews] = useState<ShownMove[]>([]);
  const allEvents = useMemo(
    () =>
      applyMoves(
        fetchedEvents,
        movePreviews.filter((p) => !p.savedOn || p.savedOn === fetchedEvents)
      ),
    [fetchedEvents, movePreviews]
  );
  // Calendars hidden in settings, or discover ones, stay fetched and
  // cached: only drawn less.
  const calendarRoles = useCalendarRoles();
  // The calendars' names, for messages ("Deleted from Personal").
  const [calendarList, setCalendarList] = useState<CalendarChoice[]>([]);
  useEffect(() => {
    listCalendars()
      .then(setCalendarList)
      .catch(() => {});
  }, [calendarRoles]);
  const calendarNameOf = (event: CalEvent) =>
    calendarList.find((c) => event.url.startsWith(c.url))?.name;
  // For the callbacks made once (onDeleteEvent): the names as they are now.
  const calendarNameRef = useRef(calendarNameOf);
  calendarNameRef.current = calendarNameOf;
  // For the callbacks made once (onPressEvent): the roles as they are now.
  const rolesRef = useRef(calendarRoles);
  rolesRef.current = calendarRoles;
  const hasDiscover = calendarRoles.tray.length > 0;

  // Discover mode: the grid shows only the discover calendars' events,
  // filled in their colour until you are going (then inverted, see
  // event-chip's discoverFace), and changes over to it under the
  // cascade (CascadeCover). `discover` is what the grid shows.
  const [discover, setDiscover] = useState(false);
  // The header and weekday row answer the tap at once; the grid follows
  // when the cascade has its picture (a beat later).
  const [headerDiscover, setHeaderDiscover] = useState(false);
  // The weekday row fades with the header bar above it, in step.
  const weekdayFade = useDiscoverFade(headerDiscover);
  const [cascade, setCascade] = useState<{ run: number; to: boolean } | null>(
    null
  );
  const discoverRef = useRef(discover);
  discoverRef.current = discover;
  // What a tap has asked for and the next fetch has not shown yet, by event
  // id, so a chip fills (or empties) at once. A new fetch is the truth again.
  const [asked, setAsked] = useState<Record<string, boolean>>({});
  const [askedOf, setAskedOf] = useState(allEvents);
  if (askedOf !== allEvents) {
    setAskedOf(allEvents);
    setAsked({});
  }
  const isGoing = useCallback((e: CalEvent) => asked[e.id] ?? !e.free, [asked]);
  if (discover && !hasDiscover && !cascade) {
    setDiscover(false);
    setHeaderDiscover(false);
  }

  const events = useMemo(
    () =>
      allEvents.filter((e) =>
        discover
          ? roleOf(e.url, calendarRoles) === 'tray' && !e.cancelled
          : onCalendar(e, calendarRoles)
      ),
    [allEvents, calendarRoles, discover]
  );
  const eventLook = useMemo(
    () =>
      discover
        ? (e: CalEvent): EventLook => (isGoing(e) ? 'going' : 'open')
        : undefined,
    [discover, isGoing]
  );
  // The latest fetch, for an Undo that runs after it: the event as first
  // read carries an etag the change itself has since made stale.
  const pictureEvents = useMemo(
    () => allEvents.filter((e) => onCalendar(e, calendarRoles)),
    [allEvents, calendarRoles]
  );
  const latestEvents = useRef(fetchedEvents);
  latestEvents.current = fetchedEvents;

  // A widget row's id, resolved against the month's events — reconciled during
  // render like the other deep links above, not in an effect.
  const [handledEventKey, setHandledEventKey] = useState(
    eventParam && eventKey
  );
  if (eventParam && eventKey !== handledEventKey) {
    setHandledEventKey(eventKey);
    if (dayParam) {
      setPendingEvent({ id: eventParam, day: dayParam, since: fetchedAt });
    }
  }
  if (pendingEvent) {
    const match = events.find((event) => event.id === pendingEvent.id);
    if (match) {
      // No flash here: the editor names the day in its own title, and you are
      // looking at the very thing you tapped. Flashing on dismissal answers a
      // question nobody asked.
      setPendingEvent(null);
      if (roleOf(match.url, calendarRoles) === 'tray') openPage(match);
      else setEditor({ mode: 'edit', event: match });
    } else if (fetchedAt !== pendingEvent.since) {
      // Missing is not yet gone — the month may simply not have loaded. Only a
      // fetch that landed since the tap settles it, and this one has.
      setPendingEvent(null);
      setArrivedDay(pendingEvent.day);
      setPopoverDay(pendingEvent.day);
    }
  }

  // Nothing may ever land — off the tailnet the fetch never answers, and
  // sitting on an unresolved tap is worse than showing the day.
  useEffect(() => {
    if (!pendingEvent) return;
    const timer = setTimeout(() => {
      setPendingEvent(null);
      setArrivedDay(pendingEvent.day);
      setPopoverDay(pendingEvent.day);
    }, RESOLVE_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [pendingEvent]);

  // Flash the day only when the tapped event turned out to be gone — the one
  // case where what opened is not what was asked for, so the day is worth
  // pointing at. Held until the grid is actually visible: firing it under the
  // popover would spend the whole animation behind it. Reads the pre-update
  // popover, so the render that opens one does not also flash beneath it.
  const overlayOpen =
    editor.mode !== 'closed' ||
    popoverDay !== null ||
    pickingMonth ||
    searching;
  if (arrivedDay && !overlayOpen) {
    setPulse((prev) => ({ day: arrivedDay, nonce: (prev?.nonce ?? 0) + 1 }));
    setArrivedDay(null);
  }

  // The message last raised while the day list was open (see its onClose).
  const snackInList = useRef<Snack>(null);
  useEffect(() => {
    if (snack && popoverDay) snackInList.current = snack;
    // Only a new message is marked, not one the list opened over.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snack]);

  // Auto-dismiss the snackbar: after 8s with Undo, so it is still there once
  // the grid has visibly changed and the mistake sinks in; 4s without.
  useEffect(() => {
    if (!snack) return;
    const timer = setTimeout(
      () => setSnack(null),
      snackMs(Boolean(snack.undo || snack.revert))
    );
    return () => clearTimeout(timer);
  }, [snack]);

  // Android holds a deleted event back until its Undo bar is gone (see
  // commitDeletes in store/events): so whenever no Undo is on screen, a
  // delete still waiting goes now. That covers the bar timing out, giving
  // way to another message, and Undo itself (which has already taken its
  // delete back by the time this runs). Nothing waits on the web.
  useEffect(() => {
    if (!snack?.undo) void commitDeletes();
  }, [snack]);

  // Leaving the front ends the window too: Android may kill a background
  // app without warning, and a delete it took with it would quietly not
  // happen. The bar goes with it, as its Undo could no longer keep the
  // event. Leaving the screen ends it as well. (The web's Undo needs no
  // window: its tab may come and go with the bar still working.)
  useEffect(() => {
    if (Platform.OS === 'web') return;
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') return;
      void commitDeletes();
      setSnack((prev) => (prev?.undo ? null : prev));
    });
    return () => {
      sub.remove();
      void commitDeletes();
    };
  }, []);

  const onMonthChange = useCallback((anchor: MonthAnchor) => {
    setMonth((prev) => (sameMonth(prev, anchor) ? prev : anchor));
  }, []);

  const onMonthSettled = useCallback((anchor: MonthAnchor) => {
    setSettledMonth((prev) => (sameMonth(prev, anchor) ? prev : anchor));
  }, []);

  // Tap a cell (or an event in a cell holding more than it can show) — the
  // day's full list.
  const onOpenDay = useCallback((day: string) => setPopoverDay(day), []);

  const onPressEvent = useCallback((event: CalEvent) => {
    // A discover calendar's events are written by whatever fills it, which
    // would put an edit back on its next run, so none opens in the editor.
    // In discover mode every tap opens the day's list, where each event has
    // its going box: nothing is answered from the grid itself. On the
    // calendar it opens the event's page.
    if (discoverRef.current) {
      setPopoverDay(toDateString(event.start));
      return;
    }
    setPopoverDay(null);
    if (roleOf(event.url, rolesRef.current) === 'tray')
      openPageRef.current(event);
    else setEditor({ mode: 'edit', event });
  }, []);

  // The day list's trash. A plain event goes at once and the Undo bar takes
  // over, so the list closes to let it show (a dialog would cover it); a
  // repeating one needs "which occurrences?", which the editor already asks,
  // so it opens there.
  //
  // The callback is made once, so it reaches the current onEditorDone through
  // a ref: the one from the first render refreshes the month the app opened on,
  // not the one on screen, and the deleted event stayed drawn under the toast.
  const doneRef = useRef<(result: EditorResult, calendarName?: string) => void>(
    () => {}
  );
  useEffect(() => {
    doneRef.current = onEditorDone;
  });
  const onDeleteEvent = useCallback(async (event: CalEvent) => {
    // Never a tray event (the day list offers no delete for one): deleted on
    // the server, the next feed run would only write it back, unmarked.
    if (roleOf(event.url, rolesRef.current) === 'tray') return;
    setPopoverDay(null);
    if (event.recurring) {
      setEditor({ mode: 'edit', event, askDelete: true });
      return;
    }
    try {
      await deleteEvent(event, 'all');
      doneRef.current(
        { deleted: event, scope: 'all' },
        calendarNameRef.current(event)
      );
    } catch (err) {
      if (err instanceof ConflictError) {
        doneRef.current('conflict');
        return;
      }
      setSnack({
        message: writeFailureMessage(err, 'delete'),
        icon: AlertCircleIcon,
      });
    }
  }, []);

  // The day list's share. The system sheet needs no word from us; the clipboard
  // does (the list closes first, since it would cover the toast).
  const onShareEvent = useCallback(async (event: CalEvent) => {
    const result = await shareEvent(event);
    if (result === 'copied') {
      setPopoverDay(null);
      setSnack({ message: Messages.eventCopied, icon: CheckIcon });
    } else if (result === 'failed') {
      setPopoverDay(null);
      setSnack({
        message: Messages.eventShareFailed,
        icon: AlertCircleIcon,
      });
    }
  }, []);

  // The header's month picture. Delivery starts at the tap (the web's
  // clipboard must be asked within it) and is handed the picture while it is
  // still being drawn: the picture view mounts off screen, and the effect
  // below captures it once it has been laid out.
  const pictureRef = useRef<View>(null);
  const pictureWait = useRef<{
    resolve: (picture: Picture) => void;
    reject: (err: unknown) => void;
  } | null>(null);
  const [picturing, setPicturing] = useState(false);
  const onShareMonth = useCallback(async () => {
    if (pictureWait.current) return;
    const picture = new Promise<Picture>((resolve, reject) => {
      pictureWait.current = { resolve, reject };
    });
    setPicturing(true);
    const title = new Date(
      settledMonth.year,
      settledMonth.month0,
      1
    ).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
    const result = await deliverMonth(picture, title);
    pictureWait.current = null;
    setPicturing(false);
    if (result === 'copied')
      setSnack({ message: Messages.agendaCopied, icon: CheckIcon });
    else if (result === 'saved')
      setSnack({ message: Messages.agendaSaved, icon: CheckIcon });
    else if (result === 'failed')
      setSnack({
        message: Messages.agendaShareFailed,
        icon: AlertCircleIcon,
      });
  }, [settledMonth]);
  useEffect(() => {
    if (!picturing) return;
    // Two frames: one to mount the picture, one for it to be laid out.
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        const view = pictureRef.current;
        const wait = pictureWait.current;
        if (!wait) return;
        if (!view) {
          wait.reject(new Error('No picture view'));
          return;
        }
        captureMonth(view).then(wait.resolve, wait.reject);
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [picturing]);

  // Hold a cell anywhere, its events included — a new event on that day.
  const onCreateOnDay = useCallback(
    (day: string) => setEditor({ mode: 'create', day }),
    []
  );

  // The header's + on the web starts on the month being looked at: today when
  // it is in view, else that month's 1st. (The phone keeps today: its + is
  // usually reached from the widget, about now.)
  const addDay =
    Platform.OS === 'web' && !sameMonth(month, monthOfDay(null, new Date()))
      ? toDateString(new Date(month.year, month.month0, 1))
      : today;

  // Into discover mode and back: the cascade covers the grid, the grid and
  // header change under it, and it turns away again.
  const reduceMotion = useReducedMotion();
  const theme = useTheme();
  // A tap while the days are still turning is not dropped: it waits for the
  // turn to finish, then turns them back (a second tap cancels it again).
  const turning = useRef(false);
  const flipQueued = useRef(false);
  function flipDiscover() {
    if (turning.current) {
      flipQueued.current = !flipQueued.current;
      return;
    }
    const to = !discoverRef.current;
    // The whole screen changes in the tap's own frame; the cascade's tiles,
    // mounted in the same render, cover the grid and then clear day by day.
    discoverRef.current = to;
    setHeaderDiscover(to);
    setDiscover(to);
    if (reduceMotion) return;
    turning.current = true;
    const run = Date.now();
    setCascade({ run, to });
    setTimeout(() => {
      setCascade((c) => (c?.run === run ? null : c));
      turning.current = false;
      if (flipQueued.current) {
        flipQueued.current = false;
        flipDiscoverRef.current();
      }
    }, CASCADE_DONE_MS);
  }
  // Escape (web) and Back (Android) leave discover mode before anything else
  // would: the day list and the editor sit over it and take their own, and so
  // does Settings, a screen over this one that stays mounted.
  const pathname = usePathname();
  const leavable = discover && !overlayOpen && pathname === '/';
  useEscapeKey(() => flipDiscover(), leavable);
  useEffect(() => {
    if (!leavable || Platform.OS !== 'android') return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      flipDiscoverRef.current();
      return true;
    });
    return () => sub.remove();
  }, [leavable]);

  /** A discover event's page (its URL, else the first link in its notes). */
  function openPage(event: CalEvent) {
    const link = trayLink(event);
    if (link) Linking.openURL(link).catch(() => {});
    else setSnack({ message: Messages.linkMissing, icon: InfoCircleIcon });
  }

  /** Discover mode's tap: going, or no longer, on one date of a repeating
   *  event or all of them. The chips change at once. */
  function toggleGoing(event: CalEvent, scope: GoingScope) {
    const next = !isGoing(event);
    const ids =
      scope === 'all'
        ? allEvents.filter((e) => e.url === event.url).map((e) => e.id)
        : [event.id];
    setAsked((a) => ({
      ...a,
      ...Object.fromEntries(ids.map((id) => [id, next])),
    }));
    onSetGoing(event, next, scope).catch(() =>
      setAsked((a) =>
        Object.fromEntries(
          Object.entries(a).filter(([id]) => !ids.includes(id))
        )
      )
    );
  }

  /** Discover mode's hold, and a hold on a discover event anywhere: its page.
   *  True when the hold was the event's, so the cell makes nothing. */
  function holdEvent(event: CalEvent): boolean {
    if (roleOf(event.url, rolesRef.current) === 'tray') {
      openPage(event);
      return true;
    }
    return discoverRef.current;
  }

  // The once-made callbacks (onPressEvent) reach these as they are now.
  const openPageRef = useRef(openPage);
  openPageRef.current = openPage;
  const flipDiscoverRef = useRef(flipDiscover);
  flipDiscoverRef.current = flipDiscover;
  const holdEventRef = useRef(holdEvent);
  holdEventRef.current = holdEvent;
  // Stable, so the week rows are not redrawn for it on every render.
  const onHoldEvent = useCallback(
    (event: CalEvent) => holdEventRef.current(event),
    []
  );

  /** Mark a discover event going (busy, with the default reminder) or not,
   *  with an Undo that marks it back. Throws when it could not be written,
   *  after saying why, so the chip goes back. */
  async function onSetGoing(
    event: CalEvent,
    going: boolean,
    scope: GoingScope = 'all'
  ): Promise<void> {
    try {
      await setGoing(
        event,
        going,
        going ? await ensureDefaultAlert() : null,
        scope
      );
    } catch (err) {
      refresh();
      setSnack(
        err instanceof ConflictError
          ? {
              message: Messages.changedElsewhere,
              icon: RefreshIcon,
            }
          : {
              message: Messages.updateFailed,
              icon: AlertCircleIcon,
            }
      );
      throw err;
    }
    await refresh();
    refreshAgendaWidget();
    runAlarmReconcile();
    setSnack({
      message: (going ? Messages.going : Messages.notGoing)(
        event.summary || 'this event'
      ),
      icon: going ? CheckIcon : TelescopeIcon,
      revert: () => {
        setSnack(null);
        const fresh =
          latestEvents.current.find((e) => e.id === event.id) ?? event;
        onSetGoing(fresh, !going, scope).catch(() => {});
      },
    });
  }

  /** Web: may this event be dragged to another day? Neither a discover
   *  event (hitome never moves one) nor one in a read-only calendar (absent
   *  from the list, as for the day list's delete). */
  const canMoveEvent = useCallback(
    (event: CalEvent) =>
      roleOf(event.url, calendarRoles) !== 'tray' &&
      (calendarList.length === 0 ||
        calendarList.some((c) => event.url.startsWith(c.url))),
    [calendarRoles, calendarList]
  );

  /** Which dates a dragged repeating event asks about: all three, as the
   *  editor's Save does, but only this one for a custom rule (moving its
   *  series by a day would leave the rule behind, see scopesFor). A
   *  one-off event asks nothing. */
  const moveScopes = useCallback((event: CalEvent): EditScope[] => {
    if (!event.recurring) return ['all'];
    return readRecurrence(event.raw) === 'custom'
      ? ['this']
      : ['this', 'following', 'all'];
  }, []);

  /** An event dropped on another day: moved there, its time of day and its
   *  length kept, with an Undo that puts it back. Shown on the new day at
   *  once; the save runs behind it, and a failed one puts it back. */
  const previewKey = useRef(0);
  const onMoveEvent = useCallback(
    async (
      event: CalEvent,
      fromDay: string,
      toDay: string,
      scope: EditScope
    ) => {
      const days = dayDelta(fromDay, toDay);
      if (days === 0) return;
      const calendarName = calendarNameRef.current(event);
      const show = (moveDays: number): MovePreview => {
        const preview: MovePreview = {
          key: ++previewKey.current,
          id: event.id,
          url: event.url,
          ...(event.recurrenceStart === undefined
            ? {}
            : { recurrenceStart: event.recurrenceStart }),
          scope,
          days: moveDays,
        };
        setMovePreviews((all) => [
          ...all.filter(
            (p) => !p.savedOn || p.savedOn === latestEvents.current
          ),
          preview,
        ]);
        return preview;
      };
      const drop = (preview: MovePreview) =>
        setMovePreviews((all) => all.filter((p) => p.key !== preview.key));
      /** Saved: kept until the fetch that follows has landed. */
      const saved = (preview: MovePreview) => {
        const on = latestEvents.current;
        setMovePreviews((all) =>
          all.map((p) => (p.key === preview.key ? { ...p, savedOn: on } : p))
        );
        return refresh();
      };
      const moved = show(days);
      // Not awaited: the grid lets go of the drag as soon as this returns.
      void (async () => {
        let undo: () => Promise<void>;
        try {
          undo = await moveToDay(
            event,
            { ...shiftByDays(event, days), allDay: event.allDay },
            scope
          );
        } catch (err) {
          drop(moved);
          refresh();
          setSnack(
            err instanceof ConflictError
              ? { message: Messages.changedElsewhere, icon: RefreshIcon }
              : { message: Messages.moveFailed, icon: AlertCircleIcon }
          );
          return;
        }
        await saved(moved);
        refreshAgendaWidget();
        runAlarmReconcile();
        setSnack({
          message: Messages.saved(calendarName),
          icon: CheckIcon,
          revert: () => {
            setSnack(null);
            // Back at once too, but not "this and following": the later
            // dates now live in a series of their own, which the preview
            // cannot name, so that Undo waits for the server.
            const back = scope === 'following' ? null : show(-days);
            undo()
              .then(async () => {
                if (back) await saved(back);
                else await refresh();
                refreshAgendaWidget();
                runAlarmReconcile();
              })
              .catch(() => {
                if (back) drop(back);
                setSnack({
                  message: Messages.restoreFailed,
                  icon: AlertCircleIcon,
                });
              });
          },
        });
      })();
    },
    [refresh]
  );

  /** A search result: search closes and the grid goes to the event's month,
   *  light crossing its day as it does today's. What the grid would not show
   *  opens over the search instead: a discover event's page, and a hidden
   *  calendar's event or a cancelled one in the editor. */
  function pickResult(event: CalEvent) {
    if (roleOf(event.url, calendarRoles) === 'tray') {
      openPage(event);
      return;
    }
    if (!onCalendar(event, calendarRoles)) {
      setEditor({ mode: 'edit', event });
      return;
    }
    setSearching(false);
    gridRef.current?.scrollToMonth(
      event.start.getFullYear(),
      event.start.getMonth(),
      false
    );
    setSheen((prev) => ({
      run: (prev?.run ?? 0) + 1,
      day: event.start,
      on: true,
    }));
  }

  function goToday() {
    const day = new Date();
    const target = monthOfDay(null, day);
    gridRef.current?.scrollToMonth(target.year, target.month0, true);
    setSheen((prev) => ({ run: (prev?.run ?? 0) + 1, day, on: true }));
  }

  // Settings is presented over this screen rather than replacing it, so the
  // route says whether the grid is what the keyboard is pointed at.
  useCalendarKeys({
    enabled: pathname === '/' && !overlayOpen,
    onNew: () => setEditor({ mode: 'create', day: addDay }),
    onToday: goToday,
    onSearch: () => setSearching(true),
    onStepMonth: (step) => {
      const target = new Date(month.year, month.month0 + step, 1);
      gridRef.current?.scrollToMonth(
        target.getFullYear(),
        target.getMonth(),
        true
      );
    },
    onShowDay: (day) => {
      const target = monthOfDay(day, new Date());
      gridRef.current?.scrollToMonth(target.year, target.month0, true);
    },
  });

  function onManualRefresh(): Promise<unknown> {
    setManualRefreshing(true);
    // Android: ask DAVx⁵ to sync now (what lands then redraws the grid by
    // itself); web: nothing to ask. Either way, read what is there now.
    requestSync().catch(() => {});
    // Held for a beat at least: reading the phone's own store takes a few
    // milliseconds, and a bar that only flashes reads as nothing happening.
    return Promise.all([
      refresh(),
      new Promise((resolve) => setTimeout(resolve, MIN_REFRESH_BAR_MS)),
    ]).finally(() => setManualRefreshing(false));
  }

  // Pull to refresh (the phone): a pull down from the header moves the whole
  // screen with the finger and the app's spinner fades in, in the gap
  // above; let go once it is fully there and the screen holds a little
  // down, the spinner turning, until the refresh is done. The grid itself cannot offer this: it never sits at
  // its own top.
  const pull = useSharedValue(0);
  const pullBusy = useRef(false);
  // The spinner is mounted only while a pull is under way (it turns for as
  // long as it is mounted), and leaves once the screen is back up.
  const [pullShown, setPullShown] = useState(false);
  const settle = useCallback(() => {
    pull.value = withTiming(0, { duration: PULL_BACK_MS }, (done) => {
      if (done) runOnJS(setPullShown)(false);
    });
  }, [pull]);
  const refreshRef = useRef(onManualRefresh);
  refreshRef.current = onManualRefresh;
  const pullResponder = useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponder: (_, g) =>
          !pullBusy.current && g.dy > 8 && g.dy > Math.abs(g.dx) * 2,
        onPanResponderGrant: () => setPullShown(true),
        onPanResponderMove: (_, g) => {
          // Heavier the further it goes, as a pull does.
          pull.value = Math.min(PULL_MAX, Math.max(0, g.dy * PULL_DRAG));
        },
        onPanResponderRelease: () => {
          if (pull.value < PULL_TRIGGER) {
            settle();
            return;
          }
          pullBusy.current = true;
          pull.value = withTiming(PULL_HOLD, { duration: PULL_BACK_MS });
          refreshRef.current().finally(() => {
            settle();
            pullBusy.current = false;
          });
        },
        onPanResponderTerminate: settle,
      }),
    [pull, settle]
  );
  const pulledDown = useAnimatedStyle(() => ({
    transform: [{ translateY: pull.value }],
  }));
  // Centred in the gap the pull opens, and fully there once letting go
  // would refresh.
  const pullSpinner = useAnimatedStyle(() => ({
    opacity: Math.min(1, pull.value / PULL_TRIGGER),
    transform: [{ translateY: pull.value / 2 - PULL_SPINNER_SIZE / 2 }],
  }));

  function onEditorDone(result: EditorResult, calendarName?: string) {
    setEditor({ mode: 'closed' });
    refresh();
    if (searching) setSearchReload((n) => n + 1);
    // The home-screen widget has no other way to learn about this mutation
    // (its background cycle is unreliable on aggressive ROMs); foreground
    // refresh here is the one dependable trigger. Same story for scheduled
    // alarm notifications.
    refreshAgendaWidget();
    runAlarmReconcile();
    if (result === 'created')
      setSnack({
        message: Messages.added(calendarName),
        icon: CalendarPlusIcon,
      });
    else if (result === 'updated')
      setSnack({ message: Messages.saved(calendarName), icon: CheckIcon });
    else if (result === 'conflict') {
      setSnack({
        message: Messages.changedElsewhere,
        icon: RefreshIcon,
      });
    } else
      setSnack({
        icon: TrashIcon,
        // A whole event is deleted; dates taken out of a series are removed.
        message:
          result.scope === 'all'
            ? Messages.deleted(calendarName ?? calendarNameOf(result.deleted))
            : Messages.removed(calendarName ?? calendarNameOf(result.deleted)),
        undo: { event: result.deleted, scope: result.scope },
      });
  }

  async function undoDelete({
    event,
    scope,
  }: {
    event: CalEvent;
    scope: EditScope;
  }) {
    // Started before the bar is cleared: a bar with no Undo ends the window
    // for a delete still waiting, and this one must be taken back first
    // (which undoDelete does before it awaits anything).
    const restoring = undoDeleteOnServer(event, scope);
    setSnack(null);
    try {
      await restoring;
      refresh();
      if (searching) setSearchReload((n) => n + 1);
      refreshAgendaWidget();
      runAlarmReconcile();
    } catch {
      setSnack({
        message: Messages.restoreFailed,
        icon: AlertCircleIcon,
      });
    }
  }

  // Web says what went wrong in its own terms (there is no login to fix in
  // the app, only on the server). A calendar that has never loaded gets the
  // whole screen; one that has keeps its grid and a bar saying it is stale.
  const problem = useMemo(
    () =>
      Platform.OS === 'web' && error
        ? webConnectionProblem(
            authFailed
              ? 'unauthorized'
              : classifyConnectError(new Error(error)),
            error
          )
        : null,
    [error, authFailed]
  );
  const neverLoaded = problem !== null && !fetchedAt && allEvents.length === 0;
  // A refused request on the web usually means the session is over (the
  // password changed, or Log out everywhere ran on another device): ask the
  // server, which sends the app back to its login screen if so.
  useEffect(() => {
    if (Platform.OS === 'web' && authFailed) recheckSource();
  }, [authFailed]);

  const popoverEvents = useMemo(() => {
    if (!popoverDay) return [];
    return events.filter((event) =>
      eventDays(event.start, event.end).includes(popoverDay)
    );
  }, [events, popoverDay]);

  const weekdayLabels = useMemo(
    () =>
      // 2024-01-07 is a Sunday; the row starts on the phone's first weekday.
      Array.from({ length: 7 }, (_, i) =>
        new Date(2024, 0, 7 + getFirstDayOfWeek() + i).toLocaleDateString(
          undefined,
          { weekday: 'short' }
        )
      ),
    []
  );

  // Short month names ('Sept 2026'), the same abbreviation the grid uses for
  // a month's first day. Spelled out, the longest months wrapped onto a second
  // line beside the header's buttons on a phone.
  const monthLabel = monthDate.toLocaleDateString(undefined, {
    month: 'short',
    year: 'numeric',
  });

  // The message bar: here, or over the day list while it is open (its blur
  // would cover it here).
  const snackBar = snack && (
    <SnackBar
      icon={snack.icon}
      message={snack.message}
      action={
        snack.undo
          ? {
              label: 'Undo',
              icon: UndoIcon,
              onPress: () => undoDelete(snack.undo!),
            }
          : snack.revert
            ? { label: 'Undo', icon: UndoIcon, onPress: snack.revert }
            : undefined
      }
    />
  );

  return (
    <ThemedView style={styles.container}>
      {/* Out of TalkBack's reach while the day list or the editor is over it:
          on Android those are layers in this window, not windows of their
          own. */}
      <BlurTarget accessibilityHidden={overlayOpen}>
        {/* No bottom edge: the grid runs to the screen's bottom and the last row
          sits under the gesture bar, which is the trade taken deliberately —
          insetting it cost every row height and shortened every scroll. The
          snackbar sits outside this and applies the inset itself, so it stays
          clear of the bar regardless. */}
        <SafeAreaView style={styles.safeArea} edges={['top', 'left', 'right']}>
          {pullShown && (
            <Animated.View
              pointerEvents="none"
              // Below the status bar: the safe area pads its children,
              // but a positioned one starts at the screen's top.
              style={[styles.pullSpinner, { top: insets.top }, pullSpinner]}
            >
              <Spinner color={AccentColor} size={PULL_SPINNER_SIZE} />
            </Animated.View>
          )}
          <Animated.View style={[styles.content, pulledDown]}>
            <MonthHeader
              label={monthLabel}
              monthIndex={month.year * 12 + month.month0}
              loading={loading && events.length === 0}
              // A pull's refresh shows its spinner, not the bar too.
              refreshing={manualRefreshing && !pullShown}
              today={today}
              offline={Boolean(error)}
              authFailed={authFailed}
              fetchedAt={fetchedAt}
              onToday={goToday}
              onPickMonth={() => setPickingMonth(true)}
              onAdd={() => setEditor({ mode: 'create', day: addDay })}
              onSettings={() => router.navigate('/settings')}
              onSearch={() => setSearching(true)}
              pullHandlers={
                Platform.OS === 'web' ? undefined : pullResponder.panHandlers
              }
              discover={
                hasDiscover
                  ? { open: headerDiscover, onPress: flipDiscover }
                  : undefined
              }
            />

            <View style={styles.weekdays}>
              <DiscoverGround style={weekdayFade.ground} />
              {/* Over the grid's top rule, in discover mode: a grey hairline
                  between the orange bar and the dark grid read as a red
                  edge. */}
              <DiscoverGround style={weekdayFade.ground} seam />
              {weekdayLabels.map((label) => (
                // The column is the View, as in the grid's own rows. Putting flex
                // on the Text instead sizes each label to its own word plus an
                // equal share of the slack, which spaces the labels evenly from
                // each other rather than aligning them to the columns beneath.
                <View key={label} style={styles.weekdayCell}>
                  <ThemedText
                    type="small"
                    style={[
                      styles.weekday,
                      weekdayFade.inkOn && styles.weekdayDiscover,
                    ]}
                  >
                    {label}
                  </ThemedText>
                </View>
              ))}
            </View>

            <View
              style={styles.gridWrap}
              onLayout={(e) => {
                const { width, height } = e.nativeEvent.layout;
                setGridSize((prev) =>
                  prev && prev.width === width && prev.height === height
                    ? prev
                    : { width, height }
                );
              }}
            >
              {gridSize && (
                <MonthGrid
                  ref={gridRef}
                  width={gridSize.width}
                  height={gridSize.height}
                  events={events}
                  today={today}
                  initialMonth={initialMonth}
                  focusedMonth={settledMonth}
                  onMonthChange={onMonthChange}
                  onMonthSettled={onMonthSettled}
                  onAnchored={onGridAnchored}
                  pulse={pulse}
                  onOpenDay={onOpenDay}
                  onPressEvent={onPressEvent}
                  // Discover mode is for answering, not writing: no new event
                  // from a hold or a tap on an empty day.
                  onCreateOnDay={discover ? ignoreDay : onCreateOnDay}
                  eventLook={eventLook}
                  onHoldEvent={onHoldEvent}
                  // Discover mode keeps its own: a tap opens the day list,
                  // a hold the event's page.
                  gestures={discover ? DISCOVER_GESTURES : gestures}
                  // With the header: today's outline fades to orange as the
                  // bar does.
                  discover={headerDiscover}
                  // Web: drag an event to another day. Not in discover
                  // mode, where every event shown is a discover one.
                  canMoveEvent={canMoveEvent}
                  moveScopes={moveScopes}
                  onMoveEvent={
                    Platform.OS === 'web' && !discover ? onMoveEvent : undefined
                  }
                />
              )}
              {cascade && gridSize && (
                <CascadeCover
                  key={cascade.run}
                  width={gridSize.width}
                  height={gridSize.height}
                  color={theme.background}
                />
              )}
              {sheen?.on && gridSize && (
                <TodaySheen
                  key={sheen.run}
                  width={gridSize.width}
                  height={gridSize.height}
                  day={sheen.day}
                />
              )}
              {(!gridAnchored || !gridSize) && (
                // The spinner only shows if anchoring is actually slow.
                <ThemedView style={styles.gridCover}>
                  {coverSpinner && (
                    <Spinner color={AccentColor} size={LARGE_SPINNER} />
                  )}
                </ThemedView>
              )}
            </View>
          </Animated.View>
        </SafeAreaView>

        {/* Floating, not in the grid's flow: a bar that arrived in flow
          resized the grid pane after it had anchored, and the grid re-landed
          years off (Jul 2022 for an October start). */}
        {/* Always mounted (it lays out nothing when empty), so a bar leaving
          can fade out rather than vanish with its parent. */}
        <View style={[SNACK_SPOT, { bottom: bottomInset }]}>
          {error && !neverLoaded && (
            <SnackBar
              icon={authFailed ? AlertCircleIcon : WifiOffIcon}
              message={problem?.title ?? error}
              // A rejected login is not something retrying fixes.
              action={{
                label: authFailed && !problem ? 'Settings' : 'Try again',
                onPress:
                  authFailed && !problem
                    ? () => router.navigate('/settings')
                    : onManualRefresh,
              }}
              urgent
              testID="error-banner"
            />
          )}
          {!popoverDay && !searching && snackBar}
        </View>

        {neverLoaded && problem && (
          <ConnectionProblem
            problem={problem}
            busy={manualRefreshing}
            onRetry={onManualRefresh}
          />
        )}
      </BlurTarget>

      {picturing && (
        <MonthPicture
          ref={pictureRef}
          month={settledMonth}
          // Always the calendar as it is, discover mode or not: the picture
          // draws no discover looks, so a discover month read as your own.
          events={pictureEvents}
          todayStr={today}
        />
      )}

      {popoverDay && (
        <DayPopover
          day={popoverDay}
          events={popoverEvents}
          // A message raised in the list goes with it: left on its timer, it
          // faded in a second time over the calendar once the list closed.
          // One from before the list opened (a delete's Undo) stays.
          onClose={() => {
            setPopoverDay(null);
            setSnack((prev) => (prev === snackInList.current ? null : prev));
          }}
          onPressEvent={onPressEvent}
          onDelete={onDeleteEvent}
          // Neither a discover event nor one in a read-only calendar (absent
          // from the list, which on Android names only the writable ones).
          canDelete={(event) =>
            roleOf(event.url, calendarRoles) !== 'tray' &&
            (calendarList.length === 0 ||
              calendarList.some((c) => event.url.startsWith(c.url)))
          }
          toast={
            snackBar ? (
              <View
                pointerEvents="box-none"
                style={[SNACK_SPOT, { bottom: bottomInset }]}
              >
                {snackBar}
              </View>
            ) : null
          }
          discover={
            discover
              ? {
                  isGoing,
                  // Stays open: several of the day's events can be answered
                  // in one visit.
                  onToggle: toggleGoing,
                  onOpen: openPage,
                }
              : undefined
          }
          onShare={onShareEvent}
          onAdd={() => {
            setPopoverDay(null);
            setEditor({ mode: 'create', day: popoverDay });
          }}
        />
      )}

      {pickingMonth && (
        <MonthPicker
          shown={month}
          today={monthOfDay(null, new Date())}
          onPick={(target) => {
            setPickingMonth(false);
            gridRef.current?.scrollToMonth(target.year, target.month0, true);
          }}
          onToday={() => {
            setPickingMonth(false);
            goToday();
          }}
          onShareMonth={() => {
            setPickingMonth(false);
            onShareMonth();
          }}
          onClose={() => setPickingMonth(false)}
        />
      )}

      {searching && (
        <SearchScreen
          loaded={allEvents}
          reload={searchReload}
          roleOf={(event) => roleOf(event.url, calendarRoles)}
          calendarName={calendarNameOf}
          onPick={pickResult}
          onClose={() => setSearching(false)}
          covered={editor.mode !== 'closed'}
          toast={
            snackBar ? (
              <View
                pointerEvents="box-none"
                style={[SNACK_SPOT, { bottom: bottomInset }]}
              >
                {snackBar}
              </View>
            ) : null
          }
        />
      )}

      {editor.mode !== 'closed' && (
        <EventEditor
          key={editor.mode === 'edit' ? editor.event.id : `new-${editor.day}`}
          event={editor.mode === 'edit' ? editor.event : null}
          defaultDay={editor.mode === 'create' ? editor.day : today}
          askDeleteFirst={editor.mode === 'edit' && editor.askDelete}
          onClose={() => setEditor({ mode: 'closed' })}
          onDone={onEditorDone}
        />
      )}
    </ThemedView>
  );
}

const COVER_SPINNER_DELAY_MS = 600;
/** Discover mode's taps: an event opens the day it was tapped on, whichever
 *  of its days that is. */
const DISCOVER_GESTURES: Gestures = { ...DEFAULT_GESTURES, eventTap: 'day' };

/** Pull to refresh: how the finger's travel becomes the screen's, the most
 *  it moves, how far it must go to refresh, where it holds while refreshing,
 *  and how fast it goes back. */
const PULL_DRAG = 0.5;
const PULL_MAX = 120;
const PULL_TRIGGER = 72;
const PULL_HOLD = 64;
const PULL_BACK_MS = 200;
const PULL_SPINNER_SIZE = 24;
const ignoreDay = () => {};

/** A move being shown, and the fetch it was saved against, once it is. */
type ShownMove = MovePreview & { savedOn?: CalEvent[] };
const MIN_REFRESH_BAR_MS = 900;

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  safeArea: {
    flex: 1,
  },
  // Full-bleed on every platform: a month grid is a seven-column table, so the
  // window's width is the columns' width. Capping it (the 800px
  // MaxContentWidth inherited from the notes app) left a desktop browser
  // showing a narrow strip of calendar in a field of empty ground.
  content: {
    flex: 1,
    width: '100%',
  },
  // In the gap a pull opens above the header: the app's own spinner, bare.
  pullSpinner: {
    position: 'absolute',
    alignSelf: 'center',
  },

  // Continues the accent bar above it, so the header reads as one block down
  // to the grid. No separator of its own: the grid's first row already draws a
  // rule directly beneath, and a second line would double it.
  weekdays: {
    flexDirection: 'row',
    backgroundColor: HEADER_GROUND,
    // Over the grid, for the seam below it.
    zIndex: 1,
    paddingBottom: Spacing.two,
  },
  weekdayCell: {
    flex: 1,
    // Matches the day number's own inset (2 margin + 4 padding) so each label
    // sits directly above its column's number.
    paddingLeft: 6,
  },
  weekday: {
    fontSize: 16,
    fontWeight: 'bold',
    color: AccentColor,
  },
  // Discover mode: the orange bar runs on down through the weekdays.
  weekdayDiscover: {
    color: OnAccentColor,
  },
  gridWrap: {
    flex: 1,
  },
  gridCover: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
