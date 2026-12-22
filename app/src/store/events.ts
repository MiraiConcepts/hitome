// The Android backend: the app's event operations against the phone's
// calendar store, which a sync app (DAVx⁵, Google) keeps in step with the
// server. Same exports and meaning as caldav/events.ts — data/events picks
// one per platform. The store is local, so writes never meet a network:
// offline edits simply wait in the store for the sync app to send them.
import type { EditScope, GoingScope } from '@/caldav/ics';
import type { CalEvent, EventChanges, EventInput } from '@/caldav/types';
import { ensureDefaultCalendar } from '@/config/calendar-pref';
import { ensureCalendarRoles, roleOf } from '@/config/calendar-visibility';
import { isStoreDisconnected } from '@/config/store-connection';
import type { SearchEntry, SearchIndex } from '@/utils/search';

import {
  CalendarStore,
  type StoreRow,
  type StoreValues,
} from '../../modules/calendar-store';
import {
  ACCESS_CONTRIBUTOR,
  CALENDAR_COLUMNS,
  EVENT_COLUMNS,
  INSTANCE_COLUMNS,
  AVAILABILITY_BUSY,
  AVAILABILITY_FREE,
  STATUS_CANCELED,
  STATUS_CONFIRMED,
  URI,
} from './contract';
import {
  addExdate,
  addLocalDays,
  argbToHex,
  calendarIcon,
  calendarUrl,
  firedBefore,
  instanceToEvent,
  movedRule,
  parseCalendarUrl,
  parseEventUrl,
  remainingRule,
  noShift,
  reminderValues,
  rruleFor,
  sameLengthEnd,
  seriesIdOf,
  type Shift,
  shiftBetween,
  shiftExdate,
  shiftLocal,
  shiftStoreMs,
  timeValues,
  truncateRule,
  utcDayToLocal,
} from './map';

export type { EditScope, GoingScope };
export type CalendarChoice = {
  url: string;
  name: string;
  color?: string;
  icon?: CalEvent['icon'];
};

/** Kept for the shared interface: the store has no concurrent writer to
 *  refuse an edit, so this is never thrown here. */
export class ConflictError extends Error {
  constructor() {
    super('Event changed on the server');
    this.name = 'ConflictError';
  }
}

/** No calendar permission, or no store at all. */
export class StoreUnavailableError extends Error {
  constructor(message = 'Calendar access is off') {
    super(message);
    this.name = 'StoreUnavailableError';
  }
}

export function isAuthFailure(err: unknown): boolean {
  return err instanceof StoreUnavailableError;
}

type Store = NonNullable<typeof CalendarStore>;
let testStore: Pick<Store, 'query' | 'insert' | 'update' | 'delete'> | null =
  null;

/** Tests only: run the operations against an in-memory store. */
export function setStoreForTests(fake: typeof testStore): void {
  testStore = fake;
}

function store() {
  if (testStore) return testStore;
  if (!CalendarStore) throw new StoreUnavailableError('No calendar store');
  return CalendarStore;
}

/** Device zone for new timed events (the store repeats in it). */
function zone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

const n = (v: StoreRow[string]) => (typeof v === 'number' ? v : Number(v));

// ---- Calendars -------------------------------------------------------------

type StoreCalendar = CalendarChoice & { id: string; writable: boolean };

async function calendars(): Promise<StoreCalendar[]> {
  // Disconnected in Settings: no calendars, so nothing anywhere reads one.
  if (isStoreDisconnected()) return [];
  const rows = await store().query(
    URI.calendars,
    CALENDAR_COLUMNS,
    'visible = 1 AND sync_events = 1',
    null,
    'isPrimary DESC, _id ASC'
  );
  return rows.map((row) => {
    const id = String(n(row._id));
    const name = String(row.calendar_displayName ?? '');
    const color = argbToHex(row.calendar_color);
    const icon = calendarIcon(name);
    return {
      id,
      url: calendarUrl(id),
      name,
      ...(color ? { color } : {}),
      ...(icon ? { icon } : {}),
      writable: n(row.calendar_access_level) >= ACCESS_CONTRIBUTOR,
    };
  });
}

/** Calendars new events can go into. */
export async function listCalendars(): Promise<CalendarChoice[]> {
  return (await calendars())
    .filter((c) => c.writable)
    .map(({ url, name, color, icon }) => ({
      url,
      name,
      ...(color ? { color } : {}),
      ...(icon ? { icon } : {}),
    }));
}

export async function defaultCalendarUrl(): Promise<string> {
  const [all, preferred, roles] = await Promise.all([
    listCalendars(),
    ensureDefaultCalendar(),
    ensureCalendarRoles(),
  ]);
  // Never a tray calendar: its events belong to whatever fills it.
  const list = all.filter((c) => roleOf(c.url, roles) !== 'tray');
  const chosen = preferred && list.find((c) => c.url === preferred);
  const first = chosen || list[0];
  // Every calendar a discover one: nothing to write into, rather than
  // writing into what a feed fills.
  if (!first)
    throw new StoreUnavailableError(
      all.length ? 'No calendar to add events to' : 'No calendars on this phone'
    );
  return first.url;
}

export async function calendarUrlOf(event: CalEvent): Promise<string> {
  const parsed = parseEventUrl(event.url);
  return parsed ? calendarUrl(parsed.calendarId) : '';
}

// ---- Reading ---------------------------------------------------------------

export async function fetchMonth(
  rangeStart: Date,
  rangeEnd: Date
): Promise<CalEvent[]> {
  const visible = await calendars();
  if (visible.length === 0) return [];
  const ids = visible.map((c) => c.id);
  const marks = ids.map(() => '?').join(',');
  // All-day rows sit at UTC midnight, which can fall outside a local range
  // by the zone's offset — widen by a day each side, then trim.
  const rows = await store().query(
    URI.instances(
      rangeStart.getTime() - 86_400_000,
      rangeEnd.getTime() + 86_400_000
    ),
    INSTANCE_COLUMNS,
    // A cancelled occurrence of a series is gone (an exception row may carry
    // only its series' sync id until the sync app fills in original_id); a
    // cancelled single event is kept, flagged, for the display rule (calendar-visibility) to draw
    // only in tray calendars.
    `calendar_id IN (${marks}) AND (eventStatus IS NULL OR eventStatus != ${STATUS_CANCELED} OR (rrule IS NULL AND original_id IS NULL AND original_sync_id IS NULL))`,
    ids,
    'begin ASC'
  );
  const eventIds = [
    ...new Set(
      rows.flatMap((r) => [
        String(n(r.event_id)),
        r.original_id ? String(r.original_id) : null,
      ])
    ),
  ].filter((v): v is string => Boolean(v));
  const [alarms, overridden] = await Promise.all([
    firstAlarms(eventIds),
    seriesWithExceptions([
      ...new Set(rows.filter((r) => r.rrule).map((r) => String(n(r.event_id)))),
    ]),
  ]);
  // A delete still waiting out its Undo window is not in the store's answer
  // but is gone all the same (see deleteEvent). Checked after the reads, so
  // a fetch already under way when the delete came does not bring it back.
  return rows
    .filter((row) => !isPendingDelete(row))
    .map((row) => instanceToEvent(row, { alarms, overridden }))
    .filter((e) => e.end > rangeStart && e.start < rangeEnd);
}

/**
 * Search: every event row of every synced calendar (hitome's hidden ones
 * too), read once, and the dates of the matching series a stretch at a time,
 * read as the grid reads them. A changed occurrence is a row of its own, so
 * its words count, under its series' key.
 */
export async function loadSearchIndex(): Promise<SearchIndex> {
  const visible = await calendars();
  if (visible.length === 0) return { entries: [], occurrences: async () => [] };
  const ids = visible.map((c) => c.id);
  const rows = await store().query(
    URI.events,
    SEARCH_COLUMNS,
    `calendar_id IN (${ids.map(() => '?').join(',')}) AND deleted = 0`,
    ids,
    null
  );
  const text = (v: StoreRow[string]) =>
    typeof v === 'string' && v !== '' ? v : undefined;
  const entries: SearchEntry[] = rows
    .filter((row) => ids.includes(String(n(row.calendar_id))))
    .map((row) => {
      const first = n(row.dtstart);
      const end = row.dtend == null ? first : n(row.dtend);
      return {
        key: String(n(row.original_id ?? row._id)),
        summary: text(row.title),
        location: text(row.eventLocation),
        description: text(row.description),
        first,
        // LAST_DATE is the provider's own end of a series; none when it
        // repeats for ever.
        last: row.rrule
          ? row.lastDate == null
            ? null
            : n(row.lastDate)
          : Math.max(first, end),
      };
    });
  const read = new Map<string, Promise<CalEvent[]>>();
  return {
    entries,
    async occurrences(keys, start, end) {
      const span = `${start.getTime()}|${end.getTime()}`;
      let events = read.get(span);
      if (!events) {
        events = fetchMonth(start, end);
        read.set(span, events);
        events.catch(() => read.delete(span));
      }
      const uids = new Set([...keys].map((k) => `store-${k}`));
      return (await events).filter((e) => uids.has(e.uid));
    },
  };
}

const SEARCH_COLUMNS = [
  '_id',
  'calendar_id',
  'original_id',
  'title',
  'eventLocation',
  'description',
  'dtstart',
  'dtend',
  'lastDate',
  'rrule',
];

async function firstAlarms(eventIds: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (eventIds.length === 0) return out;
  const rows = await store().query(
    URI.reminders,
    ['event_id', 'minutes'],
    `event_id IN (${eventIds.map(() => '?').join(',')})`,
    eventIds,
    'minutes ASC'
  );
  for (const row of rows) {
    const id = String(n(row.event_id));
    if (!out.has(id)) out.set(id, n(row.minutes));
  }
  return out;
}

async function seriesWithExceptions(seriesIds: string[]): Promise<Set<string>> {
  if (seriesIds.length === 0) return new Set();
  const rows = await store().query(
    URI.events,
    ['original_id'],
    `original_id IN (${seriesIds.map(() => '?').join(',')}) AND deleted = 0`,
    seriesIds,
    null
  );
  return new Set(rows.map((r) => String(r.original_id)));
}

// ---- Rows ------------------------------------------------------------------

async function eventRow(id: string): Promise<StoreRow> {
  const [row] = await store().query(
    URI.event(id),
    EVENT_COLUMNS,
    null,
    null,
    null
  );
  if (!row) throw new Error('That event is no longer on this phone');
  return row;
}

/** Whether the sync app has given the event its id on the server yet. */
async function hasSyncId(id: string): Promise<boolean> {
  const [row] = await store().query(
    URI.event(id),
    ['_sync_id'],
    null,
    null,
    null
  );
  return typeof row?._sync_id === 'string' && row._sync_id !== '';
}

async function exceptionRows(seriesId: string): Promise<StoreRow[]> {
  return store().query(
    URI.events,
    EVENT_COLUMNS,
    'original_id = ? AND deleted = 0',
    [seriesId],
    'originalInstanceTime ASC'
  );
}

async function reminderRows(eventId: string): Promise<StoreRow[]> {
  return store().query(
    URI.reminders,
    ['minutes', 'method'],
    'event_id = ?',
    [eventId],
    null
  );
}

/**
 * A rule change as the store needs it: with the event's time fields beside
 * it. Updating RRULE alone leaves Android's expanded occurrences as they
 * were — a cut series kept showing its old tail — while the full set makes
 * the provider expand the event again (Etar writes them together too).
 */
function ruleUpdate(row: StoreRow, rrule: string | null): StoreValues {
  return {
    rrule,
    dtstart: row.dtstart,
    duration: row.duration,
    eventTimezone: row.eventTimezone,
    allDay: row.allDay,
  };
}

/** The writable copy of a row: everything but identity and bookkeeping.
 *  Empty fields are left out, not written as null — the provider unboxes
 *  some integer columns (eventStatus among them) and crashes on a null. */
function copyable(row: StoreRow): StoreValues {
  const out: StoreValues = {};
  for (const key of EVENT_COLUMNS) {
    if (key === '_id' || key === 'original_id') continue;
    if (row[key] !== undefined && row[key] !== null) out[key] = row[key];
  }
  return out;
}

async function setReminders(eventId: string, minutes: number[]) {
  await store().delete(URI.reminders, 'event_id = ?', [eventId]);
  for (const m of minutes)
    await store().insert(URI.reminders, {
      event_id: Number(eventId),
      minutes: m,
      method: 1,
    });
}

/**
 * Set or clear the one reminder the editor shows (the soonest before the
 * event, as fetchMonth reads it), leaving any others alone: an event synced
 * in with two reminders, or an email one, keeps them when the alert changes.
 */
async function setAlarm(eventId: string, minutes: number | null) {
  const rows = await store().query(
    URI.reminders,
    ['_id', 'minutes'],
    'event_id = ?',
    [eventId],
    'minutes ASC'
  );
  const shown = [...rows].sort((a, b) => n(a.minutes) - n(b.minutes))[0];
  if (minutes === null) {
    if (shown) await store().delete(URI.reminder(n(shown._id)), null, null);
    return;
  }
  if (shown) {
    await store().update(URI.reminder(n(shown._id)), { minutes }, null, null);
    return;
  }
  await store().insert(URI.reminders, {
    event_id: Number(eventId),
    minutes,
    method: 1,
  });
}

/** A whole series as it stands: its row, exceptions, reminders. Enough to
 *  write it elsewhere (move, the tail of a split), though only the columns
 *  in EVENT_COLUMNS: the copy is a new event to the sync app, with a new
 *  UID and without attendees or the properties it keeps aside. */
type Snapshot = {
  row: StoreRow;
  exceptions: StoreRow[];
  reminders: number[];
};

async function snapshot(seriesId: string): Promise<Snapshot> {
  const [row, exceptions, reminders] = await Promise.all([
    eventRow(seriesId),
    exceptionRows(seriesId),
    reminderRows(seriesId),
  ]);
  return { row, exceptions, reminders: reminders.map((r) => n(r.minutes)) };
}

/** Write a snapshot as a new series (new id) in `calendarId`. */
async function insertSnapshot(
  snap: Snapshot,
  calendarId: string
): Promise<string> {
  const id = await store().insert(URI.events, {
    ...copyable(snap.row),
    calendar_id: Number(calendarId),
  });
  await setReminders(id, snap.reminders);
  for (const ex of snap.exceptions) {
    const values = copyable(ex);
    delete values.calendar_id;
    delete values.rrule;
    await store().insert(URI.exceptions(id), values);
  }
  return id;
}

// ---- Writing ---------------------------------------------------------------

export async function createEvent(
  input: EventInput,
  calendarUrlArg?: string
): Promise<void> {
  const target = parseCalendarUrl(
    calendarUrlArg ?? (await defaultCalendarUrl())
  );
  if (!target) throw new Error('No calendar to create in');
  const repeating = Boolean(input.recurrence);
  const values: StoreValues = {
    calendar_id: Number(target),
    title: input.summary,
    description: input.description ?? null,
    eventLocation: input.location ?? null,
    ...timeValues(input, repeating, zone()),
    ...(input.recurrence
      ? { rrule: rruleFor(input.recurrence, input.start, input.allDay) }
      : {}),
  };
  const id = await store().insert(URI.events, values);
  for (const r of reminderValues(id, input.alarm))
    await store().insert(URI.reminders, r);
}

/** The field changes as store values (times handled by the caller). */
function fieldValues(changes: EventChanges): StoreValues {
  const out: StoreValues = {};
  if (changes.summary !== undefined) out.title = changes.summary;
  if (changes.location !== undefined)
    out.eventLocation = changes.location || null;
  if (changes.description !== undefined)
    out.description = changes.description || null;
  return out;
}

/** The event's own calendar and row ids; throws for an event that is not
 *  one of the store's rather than writing somewhere unknown. */
function storeHandle(event: CalEvent): { calendarId: string; eventId: string } {
  const parsed = parseEventUrl(event.url);
  if (!parsed) throw new Error('That event is not one from this phone');
  return parsed;
}

/** The occurrence's original start in ms (its address in its series). */
const occurrenceMs = (event: CalEvent) =>
  (event.recurrenceStart ?? Math.floor(event.start.getTime() / 1000)) * 1000;

function effectiveScope(
  event: CalEvent,
  scope: EditScope,
  row?: StoreRow
): EditScope {
  if (!event.recurring) return 'all';
  if (scope === 'following' && row && occurrenceMs(event) <= startOfSeries(row))
    return 'all';
  return scope;
}

const startOfSeries = (row: StoreRow) => n(row.dtstart);

/** Whole series: fields, a time shift by the change made to the occurrence
 *  on screen (exceptions move with it), the rule, the alert. */
async function editSeries(
  event: CalEvent,
  changes: EventChanges
): Promise<void> {
  const seriesId = seriesIdOf(event);
  const row = await eventRow(seriesId);
  const values = fieldValues(changes);
  const rule =
    changes.recurrence === undefined
      ? (row.rrule as string | null)
      : changes.recurrence === null
        ? null
        : rruleFor(
            changes.recurrence,
            changes.start ?? event.start,
            changes.allDay ?? event.allDay
          );
  if (changes.recurrence !== undefined) values.rrule = rule;
  let shift: Shift = { days: 0, clockMs: 0 };
  if (changes.start && changes.end) {
    const allDay = changes.allDay ?? event.allDay;
    shift = shiftBetween(event.start, changes.start);
    const seriesStart =
      n(row.allDay) === 1
        ? utcDayToLocal(startOfSeries(row))
        : new Date(startOfSeries(row));
    const start = shiftLocal(seriesStart, shift);
    const end = sameLengthEnd(start, changes.start, changes.end, allDay);
    // A timed event keeps the zone it was made in (as the CalDAV writer does).
    const keep =
      !allDay && n(row.allDay) !== 1 && typeof row.eventTimezone === 'string';
    Object.assign(
      values,
      timeValues(
        { start, end, allDay },
        Boolean(rule),
        keep ? (row.eventTimezone as string) : zone()
      )
    );
    // The day the rule ends on moves along, unless the edit set the rule.
    if (rule && changes.recurrence === undefined)
      values.rrule = movedRule(rule, row, values as StoreRow);
  } else if (
    changes.recurrence !== undefined &&
    Boolean(rule) !== Boolean(row.rrule)
  ) {
    // Rule added or removed: DTEND and DURATION swap places.
    const start = event.allDay
      ? utcDayToLocal(startOfSeries(row))
      : new Date(startOfSeries(row));
    const end = sameLengthEnd(start, event.start, event.end, event.allDay);
    Object.assign(
      values,
      timeValues(
        {
          start,
          // An all-day event's end is exclusive; the store wants its last day.
          end: event.allDay ? addLocalDays(end, -1) : end,
          allDay: event.allDay,
        },
        Boolean(rule),
        (row.eventTimezone as string) || zone()
      )
    );
  }
  const sameKind = n(row.allDay) === ((changes.allDay ?? event.allDay) ? 1 : 0);
  // Occurrences taken out by EXDATE (see deleteEvent) move with the series.
  if (!noShift(shift) && sameKind && row.exdate)
    values.exdate = shiftExdate(row.exdate as string, shift);
  if ('rrule' in values && !('dtstart' in values))
    Object.assign(values, ruleUpdate(row, values.rrule as string | null));
  await store().update(URI.event(seriesId), values, null, null);
  if (!noShift(shift) && sameKind) {
    // Exceptions name occurrences by their old start; move them along, or a
    // deleted occurrence comes back and a changed one loses its changes.
    const allDay = n(row.allDay) === 1;
    for (const ex of await exceptionRows(seriesId)) {
      const moved: StoreValues = {
        originalInstanceTime: shiftStoreMs(
          n(ex.originalInstanceTime),
          shift,
          allDay
        ),
      };
      if (n(ex.eventStatus) !== STATUS_CANCELED) {
        const exAllDay = n(ex.allDay) === 1;
        moved.dtstart = shiftStoreMs(n(ex.dtstart), shift, exAllDay);
        if (ex.dtend !== null)
          moved.dtend = shiftStoreMs(n(ex.dtend), shift, exAllDay);
      }
      await store().update(URI.event(String(n(ex._id))), moved, null, null);
    }
  }
  if (changes.alarm !== undefined)
    await setAlarm(seriesId, changes.alarm?.offsetMinutes ?? null);
}

/** One occurrence: its exception row, edited, or created from the series. */
async function editOccurrence(
  event: CalEvent,
  changes: EventChanges
): Promise<void> {
  const parsed = storeHandle(event);
  const values = fieldValues(changes);
  if (changes.start && changes.end) {
    const allDay = changes.allDay ?? event.allDay;
    Object.assign(
      values,
      timeValues(
        { start: changes.start, end: changes.end, allDay },
        false,
        zone()
      )
    );
  }
  const isException = event.etag.startsWith('series:');
  let id = parsed.eventId;
  if (isException) {
    await store().update(URI.event(id), values, null, null);
  } else {
    id = await store().insert(URI.exceptions(parsed.eventId), {
      originalInstanceTime: occurrenceMs(event),
      ...values,
    });
  }
  if (changes.alarm !== undefined)
    await setAlarm(id, changes.alarm?.offsetMinutes ?? null);
}

/** This and every later occurrence: the series stops before it, and a new
 *  series carries the rest with the changes. */
async function editFollowing(
  event: CalEvent,
  changes: EventChanges
): Promise<void> {
  const seriesId = seriesIdOf(event);
  const snap = await snapshot(seriesId);
  const rule = snap.row.rrule as string;
  const allDay = n(snap.row.allDay) === 1;
  const at = occurrenceMs(event);
  const fired = firedBefore(rule, startOfSeries(snap.row), allDay, at);

  // The tail: the old series from this occurrence on, then the changes.
  const tailStart = allDay ? utcDayToLocal(at) : new Date(at);
  const tailEnd = sameLengthEnd(tailStart, event.start, event.end, allDay);
  const tail: Snapshot = {
    row: {
      ...snap.row,
      ...timeValues(
        {
          start: tailStart,
          // An all-day event's end is exclusive; the store wants its last day.
          end: allDay ? addLocalDays(tailEnd, -1) : tailEnd,
          allDay,
        },
        true,
        (snap.row.eventTimezone as string) || zone()
      ),
      rrule: remainingRule(rule, fired),
    } as StoreRow,
    exceptions: snap.exceptions.filter(
      (ex) => n(ex.originalInstanceTime) >= at
    ),
    reminders: snap.reminders,
  };
  await store().update(
    URI.event(seriesId),
    ruleUpdate(snap.row, truncateRule(rule, at, allDay)),
    null,
    null
  );
  for (const ex of tail.exceptions)
    await store().delete(URI.event(String(n(ex._id))), null, null);
  const tailId = await insertSnapshot(tail, String(n(snap.row.calendar_id)));
  // Now the tail is a series of its own: apply the changes to all of it.
  const parsed = storeHandle(event);
  const onTail: CalEvent = {
    ...event,
    url: `store:${parsed.calendarId}/${tailId}`,
    etag: '',
    start: event.start,
  };
  if (Object.keys(changes).length > 0) await editSeries(onTail, changes);
}

export async function updateEvent(
  event: CalEvent,
  changes: EventChanges,
  scope: EditScope = 'all'
): Promise<void> {
  const row = event.recurring ? await eventRow(seriesIdOf(event)) : undefined;
  const effective = effectiveScope(event, scope, row);
  if (effective === 'this') return editOccurrence(event, changes);
  if (effective === 'following') return editFollowing(event, changes);
  return editSeries(event, changes);
}

/**
 * Mark a tray event going (busy, with `alertMinutes` as its reminder when it
 * has none) or not (free, its reminder removed). DAVx⁵ writes AVAILABILITY
 * up as TRANSP and the reminder as a VALARM, both of which the feed keeps.
 *
 * A repeating one is marked as a whole (the series and every date with an
 * exception row of its own, which would otherwise keep its old answer) or,
 * with `scope` 'this', on its one date: that date's exception row, made from
 * the series when it has none.
 */
export async function setGoing(
  event: CalEvent,
  going: boolean,
  alertMinutes: number | null,
  scope: GoingScope = 'all'
): Promise<void> {
  const values = {
    availability: going ? AVAILABILITY_BUSY : AVAILABILITY_FREE,
  };
  if (scope === 'this' && event.recurring) {
    const parsed = storeHandle(event);
    let id = parsed.eventId;
    if (event.etag.startsWith('series:'))
      await store().update(URI.event(id), values, null, null);
    else
      id = await store().insert(URI.exceptions(parsed.eventId), {
        originalInstanceTime: occurrenceMs(event),
        ...values,
      });
    await answerReminders(id, going, alertMinutes);
    return;
  }
  const seriesId = seriesIdOf(event);
  const exceptions = event.recurring ? await exceptionRows(seriesId) : [];
  const ids = [
    seriesId,
    ...exceptions
      .filter((ex) => n(ex.eventStatus) !== STATUS_CANCELED)
      .map((ex) => String(n(ex._id))),
  ];
  for (const id of ids) {
    await store().update(URI.event(id), values, null, null);
    await answerReminders(id, going, alertMinutes);
  }
}

/** Going's reminder on one row: every reminder off when not going (not just
 *  the soonest, as setAlarm would: a discover event's reminders are only
 *  ever hitome's, and one left behind still rang), or `alertMinutes` added
 *  when going and the row has none. */
async function answerReminders(
  id: string,
  going: boolean,
  alertMinutes: number | null
): Promise<void> {
  if (!going) await setReminders(id, []);
  else if (alertMinutes !== null && (await reminderRows(id)).length === 0)
    await setAlarm(id, alertMinutes);
}

/**
 * What undoing the last delete needs, keyed by the event it was made on —
 * the store's ids are its own, so undo is "put this back" rather than
 * replaying ICS as the CalDAV backend does.
 */
const undoTokens = new Map<string, () => Promise<void>>();

/**
 * Whole events deleted but not yet taken out of the store, by series id,
 * with the undo token that would keep them.
 *
 * The store cannot put a deleted event back as it was. Its row is marked
 * deleted for the sync app to delete on the server, and a copy written in
 * its place is a new event to the sync app: a new UID, no sync id, no
 * organizer or attendees, none of the properties it keeps aside. So the
 * delete waits instead: hidden from every read (fetchMonth, which the
 * grid, the day list, the widget and the reminders all go through) until
 * the Undo window ends, and Undo only stops hiding it, writing nothing.
 *
 * The window ends at commitDeletes: when the Undo bar goes (the screen
 * calls it when the bar times out or gives way to another message, when
 * the app leaves the front, and when the screen goes), when another delete
 * starts, or at pendingLimitMs whatever else happens. A process killed
 * inside the window takes the delete with it: the event stays, the safe
 * way to fail.
 */
const pendingDeletes = new Map<string, () => Promise<void>>();
let pendingTimer: ReturnType<typeof setTimeout> | null = null;

/** The latest a delete waits. Longer than the Undo bar's 8 s, which starts
 *  a moment after the delete did, so a tap on its last moment still finds
 *  the delete waiting; the screen ends the wait sooner itself. */
let pendingLimitMs = 10_000;

/** Tests only: a shorter limit, so its timer can run out in a test. */
export function setPendingLimitForTests(ms: number): void {
  pendingLimitMs = ms;
}

/** Those told when the store's answer changes without the store changing
 *  (a delete starts or ends its wait); subscribeStore adds to them. */
const localListeners = new Set<() => void>();
const notifyLocal = () => {
  for (const listener of localListeners) listener();
};

function isPendingDelete(row: StoreRow): boolean {
  if (pendingDeletes.size === 0) return false;
  return (
    pendingDeletes.has(String(n(row.event_id))) ||
    (row.original_id != null && pendingDeletes.has(String(row.original_id)))
  );
}

/**
 * End the Undo window: every waiting delete goes to the store now. Safe to
 * call at any time and as often as wanted; with nothing waiting it does
 * nothing. A delete the store refuses is no longer hidden, so the event
 * shows again rather than seeming gone while it is still there.
 */
export async function commitDeletes(): Promise<void> {
  if (pendingTimer) clearTimeout(pendingTimer);
  pendingTimer = null;
  if (pendingDeletes.size === 0) return;
  const due = [...pendingDeletes];
  pendingDeletes.clear();
  for (const [seriesId, undo] of due) {
    // Only this delete's token: Undo can no longer keep it.
    for (const [key, token] of undoTokens)
      if (token === undo) undoTokens.delete(key);
    try {
      await store().delete(URI.event(seriesId), null, null);
    } catch {
      // Left in the store and no longer hidden: it shows again.
    }
  }
  notifyLocal();
}

export async function deleteEvent(
  event: CalEvent,
  scope: EditScope = 'all'
): Promise<void> {
  // A new delete takes over the Undo bar, so the one waiting can no longer
  // be undone: it goes now rather than being lost or left hidden.
  await commitDeletes();
  const seriesId = seriesIdOf(event);
  const row = event.recurring ? await eventRow(seriesId) : undefined;
  const effective = effectiveScope(event, scope, row);
  const parsed = storeHandle(event);

  if (effective === 'this') {
    if (event.etag.startsWith('series:')) {
      // An already-changed occurrence: cancel its exception.
      const before = await eventRow(parsed.eventId);
      await store().update(
        URI.event(parsed.eventId),
        { eventStatus: STATUS_CANCELED },
        null,
        null
      );
      undoTokens.set(event.id, async () => {
        await store().update(
          URI.event(parsed.eventId),
          { eventStatus: before.eventStatus ?? STATUS_CONFIRMED },
          null,
          null
        );
      });
    } else if (await hasSyncId(seriesId)) {
      const id = await store().insert(URI.exceptions(seriesId), {
        originalInstanceTime: occurrenceMs(event),
        eventStatus: STATUS_CANCELED,
      });
      undoTokens.set(event.id, async () => {
        await store().delete(URI.event(id), null, null);
      });
    } else {
      // A series the sync app has not sent yet (or one in a local calendar)
      // has no sync id, and Android matches a cancelled exception to its
      // series by sync id only: the exception would cancel nothing, and the
      // provider drops the series' expanded occurrences while it is
      // written. An EXDATE on the series takes the one occurrence out.
      const series = row ?? (await eventRow(seriesId));
      const allDay = n(series.allDay) === 1;
      await store().update(
        URI.event(seriesId),
        {
          ...ruleUpdate(series, series.rrule as string | null),
          exdate: addExdate(
            series.exdate as string | null,
            occurrenceMs(event),
            allDay
          ),
        },
        null,
        null
      );
      undoTokens.set(event.id, async () => {
        const now = await eventRow(seriesId);
        await store().update(
          URI.event(seriesId),
          {
            ...ruleUpdate(now, now.rrule as string | null),
            exdate: series.exdate ?? null,
          },
          null,
          null
        );
      });
    }
    return;
  }

  if (effective === 'following') {
    const snap = await snapshot(seriesId);
    const at = occurrenceMs(event);
    const allDay = n(snap.row.allDay) === 1;
    await store().update(
      URI.event(seriesId),
      ruleUpdate(snap.row, truncateRule(snap.row.rrule as string, at, allDay)),
      null,
      null
    );
    const later = snap.exceptions.filter(
      (ex) => n(ex.originalInstanceTime) >= at
    );
    for (const ex of later)
      await store().delete(URI.event(String(n(ex._id))), null, null);
    undoTokens.set(event.id, async () => {
      await store().update(
        URI.event(seriesId),
        ruleUpdate(snap.row, snap.row.rrule as string),
        null,
        null
      );
      for (const ex of later) {
        const values = copyable(ex);
        delete values.calendar_id;
        delete values.rrule;
        await store().insert(URI.exceptions(seriesId), values);
      }
    });
    return;
  }

  // The whole event: hidden now, taken out when the Undo window ends (see
  // pendingDeletes). Read first, so a delete of something already gone
  // still says so, as it did when the delete was immediate.
  await eventRow(seriesId);
  const undo = async () => {
    pendingDeletes.delete(seriesId);
    notifyLocal();
  };
  pendingDeletes.set(seriesId, undo);
  undoTokens.set(event.id, undo);
  pendingTimer = setTimeout(() => void commitDeletes(), pendingLimitMs);
  notifyLocal();
}

/** Put back the last delete made on `event`. For a whole event that is
 *  still waiting, nothing is written: it only stops being hidden. The token
 *  is taken before anything is awaited, so an Undo tapped as the window
 *  closes either keeps the event or finds nothing to undo, never both. */
export async function undoDelete(
  event: CalEvent,
  _scope: EditScope
): Promise<void> {
  const undo = undoTokens.get(event.id);
  if (!undo) throw new Error('Nothing to undo');
  undoTokens.delete(event.id);
  await undo();
}

/** Move a whole event (every occurrence) to another calendar: written there,
 *  then removed here — the store will not change an event's calendar. */
export async function moveEvent(
  event: CalEvent,
  toCalendarUrl: string,
  changes: EventChanges
): Promise<void> {
  const target = parseCalendarUrl(toCalendarUrl);
  if (!target) throw new Error('No calendar to move to');
  const seriesId = seriesIdOf(event);
  const snap = await snapshot(seriesId);
  const newId = await insertSnapshot(snap, target);
  await store().delete(URI.event(seriesId), null, null);
  if (Object.keys(changes).length > 0)
    await editSeries(
      { ...event, url: `store:${target}/${newId}`, etag: '' },
      changes
    );
}

// ---- Sync ------------------------------------------------------------------

/** Ask the sync apps (DAVx⁵…) to sync now; false when there is no store.
 *  What lands then redraws the grid by itself (subscribeStore). */
export async function requestSync(): Promise<boolean> {
  if (!CalendarStore) return false;
  await CalendarStore.requestSync();
  return true;
}

/** Calls back on any change to the store (own writes, a sync landing), and
 *  when a delete starts or ends its wait for the Undo window. */
export function subscribeStore(listener: () => void): () => void {
  localListeners.add(listener);
  const sub = CalendarStore?.addListener('onChange', listener);
  return () => {
    localListeners.delete(listener);
    sub?.remove();
  };
}

const DAVX5 = 'at.bitfire.davdroid';
/** Where to get DAVx⁵ (free on F-Droid). */
export const DAVX5_DOWNLOAD =
  'https://f-droid.org/packages/at.bitfire.davdroid/';

/** Open DAVx⁵; false when it is not installed. */
export async function openDavx5(): Promise<boolean> {
  if (!CalendarStore) return false;
  return CalendarStore.openApp(DAVX5);
}
