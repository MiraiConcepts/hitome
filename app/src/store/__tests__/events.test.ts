import type { CalEvent } from '@/caldav/types';

import {
  commitDeletes,
  createEvent,
  deleteEvent,
  fetchMonth,
  moveEvent,
  setGoing,
  setStoreForTests,
  undoDelete,
  updateEvent,
} from '../events';
import { fakeStore } from '../fake-store.testing';

// The Android backend's operations (this / following / all, undo, move)
// against an in-memory calendar store that expands repeats and applies
// exceptions the way Android's does. On the phone these were also checked
// against real DAVx⁵ sync; here they run on every commit.

const HOME = 'store:1/';
const BIRTHDAYS = 'store:2/';
const FROM = new Date(2026, 9, 1);
const TO = new Date(2026, 11, 31);

let fake: ReturnType<typeof fakeStore>;
beforeEach(() => {
  fake = fakeStore();
  setStoreForTests(fake.store);
});
// A whole-event delete waits for its Undo window: none left for the next test.
afterEach(() => commitDeletes());
afterAll(() => setStoreForTests(null));

const at = (day: number, hour = 9) => new Date(2026, 9, day, hour, 0);
const titled = (all: CalEvent[], title: string) =>
  all.filter((e) => e.summary === title).map((e) => e.start.getDate());

async function weekly(title = 'Standup', count = 4) {
  // Mondays 5, 12, 19, 26 Oct.
  await createEvent(
    {
      summary: title,
      start: at(5),
      end: at(5, 10),
      allDay: false,
      recurrence: { preset: 'weekly', count },
      alarm: { offsetMinutes: 10 },
    },
    HOME
  );
  return fetchMonth(FROM, TO);
}

describe('store backend', () => {
  it('marks an event going with a reminder, and back', async () => {
    await createEvent(
      { summary: 'Gig', start: at(9, 20), end: at(9, 22), allDay: false },
      HOME
    );
    const [gig] = await fetchMonth(FROM, TO);
    await setGoing(gig, false, null);
    const [free] = await fetchMonth(FROM, TO);
    expect(free.free).toBe(true);
    await setGoing(free, true, 30);
    const [going] = await fetchMonth(FROM, TO);
    expect(going.free).toBeUndefined();
    expect(going.alarm).toBe(true);
    await setGoing(going, false, 30);
    const [back] = await fetchMonth(FROM, TO);
    expect(back.free).toBe(true);
    expect(back.alarm).toBeUndefined();
  });

  it('clears every reminder when no longer going', async () => {
    await createEvent(
      { summary: 'Gig', start: at(9, 20), end: at(9, 22), allDay: false },
      HOME
    );
    const [gig] = await fetchMonth(FROM, TO);
    await setGoing(gig, true, 30);
    // A second reminder, as a sync could bring in.
    await fake.store.insert('content://com.android.calendar/reminders', {
      event_id: Number(gig.url.slice(HOME.length)),
      minutes: 60,
      method: 1,
    });
    await setGoing(gig, false, 30);
    const [after] = await fetchMonth(FROM, TO);
    expect(after.alarm).toBeUndefined();
  });

  it('marks one date of a repeating event going, and only that date', async () => {
    const series = await weekly('Film club');
    await setGoing(series[0], false, null);
    const free = (await fetchMonth(FROM, TO)).filter(
      (e) => e.summary === 'Film club'
    );
    expect(free.every((e) => e.free)).toBe(true);
    await setGoing(free[1], true, 30, 'this');
    const after = (await fetchMonth(FROM, TO)).filter(
      (e) => e.summary === 'Film club'
    );
    expect(after.map((e) => [e.start.getDate(), !e.free])).toEqual([
      [5, false],
      [12, true],
      [19, false],
      [26, false],
    ]);
    expect(after[1].alarm).toBe(true);
    // And back, on that date alone (now an exception row of its own).
    await setGoing(after[1], false, null, 'this');
    const back = (await fetchMonth(FROM, TO)).filter(
      (e) => e.summary === 'Film club'
    );
    expect(back.every((e) => e.free)).toBe(true);
    expect(back[1].alarm).toBeUndefined();
  });

  it('marks every date going, those with their own exception too', async () => {
    const series = await weekly('Film club');
    await setGoing(series[0], false, null);
    const [, second] = await fetchMonth(FROM, TO);
    // The feed moved one showing: an exception row of its own.
    await updateEvent(second, { summary: 'Film club (moved)' }, 'this');
    const before = await fetchMonth(FROM, TO);
    expect(before.every((e) => e.free)).toBe(true);
    await setGoing(before[0], true, 30, 'all');
    const after = await fetchMonth(FROM, TO);
    expect(after.map((e) => !e.free)).toEqual([true, true, true, true]);
    expect(after.every((e) => e.alarm)).toBe(true);
  });

  it('keeps a cancelled one-off event, flagged, and reads free', async () => {
    await createEvent(
      { summary: 'Gig', start: at(9, 20), end: at(9, 22), allDay: false },
      HOME
    );
    const [gig] = await fetchMonth(FROM, TO);
    expect(gig.free).toBeUndefined();
    const id = gig.url.slice(HOME.length);
    await fake.store.update(
      `content://com.android.calendar/events/${id}`,
      { eventStatus: 2, availability: 1 },
      null
    );
    const [after] = await fetchMonth(FROM, TO);
    expect(after.cancelled).toBe(true);
    expect(after.free).toBe(true);
  });

  it('creates a one-off event where it was asked to', async () => {
    await createEvent(
      { summary: 'Dentist', start: at(7, 16), end: at(7, 17), allDay: false },
      HOME
    );
    const [e] = await fetchMonth(FROM, TO);
    expect(e.summary).toBe('Dentist');
    expect(e.start).toEqual(at(7, 16));
    expect(e.end).toEqual(at(7, 17));
    expect(e.url.startsWith(HOME)).toBe(true);
  });

  it('keeps an all-day span on its local days', async () => {
    await createEvent(
      {
        summary: 'Trip',
        start: new Date(2026, 9, 12),
        end: new Date(2026, 9, 14),
        allDay: true,
      },
      HOME
    );
    const [e] = await fetchMonth(FROM, TO);
    expect(e.allDay).toBe(true);
    expect(e.start).toEqual(new Date(2026, 9, 12));
    expect(e.end).toEqual(new Date(2026, 9, 15)); // exclusive
  });

  it('expands a repeat and carries its alert', async () => {
    const all = await weekly();
    expect(titled(all, 'Standup')).toEqual([5, 12, 19, 26]);
    expect(all.every((e) => e.alarm && e.recurring)).toBe(true);
  });

  it('edits this occurrence only', async () => {
    const all = await weekly();
    await updateEvent(all[1], { summary: 'Retro' }, 'this');
    const after = await fetchMonth(FROM, TO);
    expect(titled(after, 'Retro')).toEqual([12]);
    expect(titled(after, 'Standup')).toEqual([5, 19, 26]);
  });

  it('edits this and the following: a split with the rest of the COUNT', async () => {
    const all = await weekly();
    await updateEvent(all[2], { summary: 'Standup v2' }, 'following');
    const after = await fetchMonth(FROM, TO);
    expect(titled(after, 'Standup')).toEqual([5, 12]);
    expect(titled(after, 'Standup v2')).toEqual([19, 26]);
  });

  it('shifts the whole series, its exclusions moving with it', async () => {
    const all = await weekly();
    await deleteEvent(all[1], 'this'); // no 12 Oct
    const left = await fetchMonth(FROM, TO);
    await updateEvent(
      left[0],
      { start: at(5, 11), end: at(5, 12), allDay: false },
      'all'
    );
    const after = await fetchMonth(FROM, TO);
    expect(after.map((e) => [e.start.getDate(), e.start.getHours()])).toEqual([
      [5, 11],
      [19, 11],
      [26, 11],
    ]);
  });

  it.each([false, true])(
    'moves the day a series ends on along with it (all-day: %p)',
    async (allDay) => {
      const span = (day: number) => ({
        start: allDay ? new Date(2026, 9, day) : at(day),
        end: allDay ? new Date(2026, 9, day) : at(day, 10),
        allDay,
      });
      // Mondays 5, 12, 19 Oct.
      await createEvent(
        {
          summary: 'Guitar',
          ...span(5),
          recurrence: { preset: 'weekly', until: new Date(2026, 9, 19) },
        },
        HOME
      );
      const all = await fetchMonth(FROM, TO);
      await updateEvent(all[1], span(19), 'following');
      const split = await fetchMonth(FROM, TO);
      expect(titled(split, 'Guitar')).toEqual([5, 19, 26]);
      const tail = split.find((e) => e.start.getDate() === 19)!;
      await updateEvent(tail, span(12), 'all');
      expect(titled(await fetchMonth(FROM, TO), 'Guitar')).toEqual([5, 12, 19]);
    }
  );

  it('deletes this occurrence, and undo brings it back', async () => {
    const all = await weekly();
    await deleteEvent(all[2], 'this');
    expect(titled(await fetchMonth(FROM, TO), 'Standup')).toEqual([5, 12, 26]);
    await undoDelete(all[2], 'this');
    expect(titled(await fetchMonth(FROM, TO), 'Standup')).toEqual([
      5, 12, 19, 26,
    ]);
  });

  it('cancels an already-changed occurrence, and undo restores it', async () => {
    const all = await weekly();
    await updateEvent(all[1], { summary: 'Retro' }, 'this');
    const retro = (await fetchMonth(FROM, TO)).find(
      (e) => e.summary === 'Retro'
    )!;
    await deleteEvent(retro, 'this');
    expect(titled(await fetchMonth(FROM, TO), 'Retro')).toEqual([]);
    await undoDelete(retro, 'this');
    expect(titled(await fetchMonth(FROM, TO), 'Retro')).toEqual([12]);
  });

  it('deletes this and the following, and undo restores them', async () => {
    const all = await weekly();
    await deleteEvent(all[1], 'following');
    expect(titled(await fetchMonth(FROM, TO), 'Standup')).toEqual([5]);
    await undoDelete(all[1], 'following');
    expect(titled(await fetchMonth(FROM, TO), 'Standup')).toEqual([
      5, 12, 19, 26,
    ]);
  });

  it('deletes all, and undo puts the series back with its alert', async () => {
    const all = await weekly();
    await deleteEvent(all[0], 'all');
    expect(await fetchMonth(FROM, TO)).toEqual([]);
    await undoDelete(all[0], 'all');
    const back = await fetchMonth(FROM, TO);
    expect(titled(back, 'Standup')).toEqual([5, 12, 19, 26]);
    expect(back.every((e) => e.alarm)).toBe(true);
  });

  it('changes only the reminder the editor shows, keeping the others', async () => {
    const all = await weekly();
    const seriesId = Number(fake.reminders[0].event_id);
    // An email reminder a day before, synced in from elsewhere.
    fake.reminders.push({
      _id: 900,
      event_id: seriesId,
      minutes: 1440,
      method: 2,
    });
    await updateEvent(all[0], { alarm: { offsetMinutes: 30 } }, 'all');
    expect(
      fake.reminders
        .map((r) => [Number(r.minutes), Number(r.method)])
        .sort((a, b) => a[0] - b[0])
    ).toEqual([
      [30, 1],
      [1440, 2],
    ]);
    await updateEvent(all[0], { alarm: null }, 'all');
    expect(fake.reminders.map((r) => Number(r.minutes))).toEqual([1440]);
  });

  it('moves a whole series to another calendar', async () => {
    const all = await weekly();
    await moveEvent(all[0], BIRTHDAYS, {});
    const after = await fetchMonth(FROM, TO);
    expect(titled(after, 'Standup')).toEqual([5, 12, 19, 26]);
    expect(after.every((e) => e.url.startsWith(BIRTHDAYS))).toBe(true);
    expect(after.every((e) => e.icon === 'gift')).toBe(true);
    expect(fake.reminders.length).toBe(1);
  });

  it('refuses to write for an event that is not one of the store’s', async () => {
    const all = await weekly();
    const before = JSON.stringify(fake.events);
    const stray: CalEvent = {
      ...all[0],
      url: 'https://dav.example/home/standup.ics',
      etag: '"abc"',
    };
    await expect(deleteEvent(stray, 'all')).rejects.toThrow();
    await expect(deleteEvent(stray, 'this')).rejects.toThrow();
    await expect(
      updateEvent(stray, { summary: 'Everything' }, 'all')
    ).rejects.toThrow();
    await expect(
      updateEvent({ ...stray, recurring: false }, { summary: 'Everything' })
    ).rejects.toThrow();
    await expect(moveEvent(stray, BIRTHDAYS, {})).rejects.toThrow();
    expect(JSON.stringify(fake.events)).toBe(before);
    expect(titled(await fetchMonth(FROM, TO), 'Standup')).toEqual([
      5, 12, 19, 26,
    ]);
  });
});

describe('store backend, a series the sync app has not sent yet', () => {
  // No _sync_id: Android finds a series' exceptions by sync id only, so a
  // cancelled exception would take nothing out (and on the phone it made
  // the provider drop every occurrence of the series).
  beforeEach(() => {
    fake = fakeStore({ synced: false });
    setStoreForTests(fake.store);
  });

  it('an exception does not stand in for an occurrence', async () => {
    const all = await weekly();
    await fake.store.insert('content://com.android.calendar/exception/100', {
      originalInstanceTime: all[1].start.getTime(),
      eventStatus: 2,
    });
    expect(titled(await fetchMonth(FROM, TO), 'Standup')).toEqual([
      5, 12, 19, 26,
    ]);
  });

  it('deletes this occurrence with an EXDATE, and undo brings it back', async () => {
    const all = await weekly();
    await deleteEvent(all[2], 'this');
    expect(titled(await fetchMonth(FROM, TO), 'Standup')).toEqual([5, 12, 26]);
    expect(fake.events).toHaveLength(1);
    const [series] = fake.events;
    expect(series.exdate).toBe(
      new Date(all[2].start).toISOString().replace(/[-:]|\.\d+/g, '')
    );
    expect(series.dtstart).toBe(at(5).getTime());
    await deleteEvent(all[0], 'this');
    expect(titled(await fetchMonth(FROM, TO), 'Standup')).toEqual([12, 26]);
    await undoDelete(all[0], 'this');
    await undoDelete(all[2], 'this');
    expect(titled(await fetchMonth(FROM, TO), 'Standup')).toEqual([
      5, 12, 19, 26,
    ]);
  });

  it('moves an EXDATE with the whole series', async () => {
    const all = await weekly();
    await deleteEvent(all[1], 'this'); // no 12 Oct
    const left = await fetchMonth(FROM, TO);
    await updateEvent(
      left[0],
      { start: at(6, 11), end: at(6, 12), allDay: false },
      'all'
    );
    const after = await fetchMonth(FROM, TO);
    expect(after.map((e) => [e.start.getDate(), e.start.getHours()])).toEqual([
      [6, 11],
      [20, 11],
      [27, 11],
    ]);
  });

  it('deletes an all-day occurrence by its date', async () => {
    await createEvent(
      {
        summary: 'Gym',
        start: new Date(2026, 9, 6),
        end: new Date(2026, 9, 6),
        allDay: true,
        recurrence: { preset: 'weekly', count: 3 },
      },
      HOME
    );
    const all = await fetchMonth(FROM, TO);
    await deleteEvent(all[1], 'this');
    expect(titled(await fetchMonth(FROM, TO), 'Gym')).toEqual([6, 20]);
    expect(fake.events[0].exdate).toBe('20261013');
  });
});
