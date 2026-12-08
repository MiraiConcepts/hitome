// THROWAWAY gallery (see app/src/gallery/REVERT.md). Opens the day list and
// the editor over the gallery as the month screen opens them over the grid,
// and answers their outcomes with the month screen's toasts.
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from 'react';

import type { CalEvent } from '@/caldav/types';
import { DayPopover } from '@/components/calendar/day-popover';
import { MonthPicker } from '@/components/calendar/month-picker';
import { SearchScreen } from '@/components/calendar/search-screen';
import type { CalendarRole } from '@/config/calendar-visibility';
import type { SearchIndex } from '@/utils/search';
import type { EditorResult } from '@/components/calendar/use-event-editor';
import {
  CalendarPlusIcon,
  CheckIcon,
  TelescopeIcon,
  RefreshIcon,
  TrashIcon,
} from '@/components/icons';

import type { MonthAnchor } from '@/utils/calendar-grid';
import { shareEvent } from '@/utils/share-event';

import { Messages } from '@/constants/messages';

import { SampleEventEditor } from './editor-shells';
import { useGalleryToast } from './parts';
import type { SampleEditorOptions } from './sample-editor';
import {
  GRID_EVENTS,
  SAMPLE_CALENDARS,
  SAMPLE_TRAY_CALENDAR,
  SAMPLE_TRAY_EVENTS,
  TODAY,
} from './sample-data';

type EditorRequest = Omit<SampleEditorOptions, 'onDone'>;

type Overlays = {
  /** `discover`: the list as discover mode shows it (going boxes). */
  openDay: (day: string, events: CalEvent[], discover?: boolean) => void;
  openEditor: (request: EditorRequest) => void;
  /** The month picker, opened on `shown` (this month by default). */
  openMonthPicker: (shown?: MonthAnchor) => void;
  /** Search over the sample events; `offline`: as when they cannot be read
   *  (only the loaded months, with its note). */
  openSearch: (offline?: boolean) => void;
};

const OverlayContext = createContext<Overlays>({
  openDay: () => {},
  openEditor: () => {},
  openMonthPicker: () => {},
  openSearch: () => {},
});

export function useOverlays() {
  return useContext(OverlayContext);
}

/** What the month screen says after the editor closes (sample calendar:
 *  Personal). */
export function toastFor(result: EditorResult) {
  if (result === 'created')
    return { message: Messages.added('Personal'), icon: CalendarPlusIcon };
  if (result === 'updated')
    return { message: Messages.saved('Personal'), icon: CheckIcon };
  if (result === 'conflict')
    return { message: Messages.changedElsewhere, icon: RefreshIcon };
  return {
    icon: TrashIcon,
    message:
      result.scope === 'all'
        ? Messages.deleted('Personal')
        : Messages.removed('Personal'),
    action: 'Undo',
  };
}

export function OverlayHost({ children }: { children: ReactNode }) {
  const toast = useGalleryToast();
  const [day, setDay] = useState<{
    day: string;
    events: CalEvent[];
    discover?: boolean;
  } | null>(null);
  // Discover mode's answers on this page only, by event id.
  const [going, setGoing] = useState<Record<string, boolean>>({});
  const [editor, setEditor] = useState<
    (EditorRequest & { key: number }) | null
  >(null);
  const openEditor = useCallback((request: EditorRequest) => {
    setDay(null);
    setEditor((prev) => ({ ...request, key: (prev?.key ?? 0) + 1 }));
  }, []);
  const [picker, setPicker] = useState<MonthAnchor | null>(null);
  const [search, setSearch] = useState<{ offline: boolean } | null>(null);
  const value = useMemo<Overlays>(
    () => ({
      openDay: (d, events, discover) => setDay({ day: d, events, discover }),
      openEditor,
      openMonthPicker: (shown) => setPicker(shown ?? thisMonth()),
      openSearch: (offline) => setSearch({ offline: offline ?? false }),
    }),
    [openEditor]
  );
  return (
    <OverlayContext.Provider value={value}>
      {children}
      {day && (
        <DayPopover
          day={day.day}
          events={day.events}
          onClose={() => setDay(null)}
          onPressEvent={(event) => openEditor({ event, defaultDay: day.day })}
          onDelete={(event) => {
            if (event.recurring) {
              openEditor({ event, defaultDay: day.day, askDeleteFirst: true });
              return;
            }
            setDay(null);
            toast({
              icon: TrashIcon,
              message: Messages.deleted('Personal'),
              action: 'Undo',
            });
          }}
          onShare={async (event) => {
            // The real share: the system sheet, or the clipboard (then a toast).
            if ((await shareEvent(event)) === 'copied') {
              setDay(null);
              toast({ icon: CheckIcon, message: Messages.eventCopied });
            }
          }}
          onAdd={() => openEditor({ event: null, defaultDay: day.day })}
          discover={
            day.discover
              ? {
                  isGoing: (event) => going[event.id] ?? !event.free,
                  onToggle: (event) => {
                    // One sample per series here, so this date and all
                    // dates mark the same row.
                    const next = !(going[event.id] ?? !event.free);
                    setGoing((g) => ({ ...g, [event.id]: next }));
                    toast({
                      icon: next ? CheckIcon : TelescopeIcon,
                      message: (next ? Messages.going : Messages.notGoing)(
                        event.summary
                      ),
                      action: 'Undo',
                    });
                  },
                  onOpen: (event) =>
                    toast({
                      icon: CheckIcon,
                      message: `Opens ${event.summary}'s page`,
                    }),
                }
              : undefined
          }
        />
      )}
      {search && (
        <SearchScreen
          loaded={GRID_EVENTS}
          reload={0}
          load={search.offline ? failedSearch : sampleSearch}
          roleOf={sampleRole}
          calendarName={(event) =>
            [...SAMPLE_CALENDARS, SAMPLE_TRAY_CALENDAR].find((c) =>
              event.url.startsWith(c.url)
            )?.name
          }
          onPick={(event) => {
            if (sampleRole(event) === 'tray')
              toast({
                icon: CheckIcon,
                message: `Opens ${event.summary}'s page`,
              });
            else openEditor({ event, defaultDay: TODAY });
          }}
          onClose={() => setSearch(null)}
          covered={editor !== null}
        />
      )}
      {editor && (
        <SampleEventEditor
          key={editor.key}
          event={editor.event}
          askDeleteFirst={editor.askDeleteFirst}
          scopeAsk={editor.scopeAsk}
          problem={editor.problem}
          alarmHint={editor.alarmHint}
          busy={editor.busy}
          defaultAlert={editor.defaultAlert}
          defaultDay={editor.defaultDay ?? TODAY}
          onClose={() => setEditor(null)}
          onDone={(result) => {
            setEditor(null);
            toast(toastFor(result));
          }}
        />
      )}
      {picker && (
        <MonthPicker
          shown={picker}
          today={thisMonth()}
          onPick={(month) => {
            setPicker(null);
            toast({
              icon: CheckIcon,
              message: `Goes to ${monthLabel(month)}`,
            });
          }}
          onToday={() => setPicker(null)}
          onShareMonth={() => setPicker(null)}
          onClose={() => setPicker(null)}
        />
      )}
    </OverlayContext.Provider>
  );
}

/** The sample calendars' roles here: Birthdays hidden, to show the greyed
 *  rows; Things to do a discover one. */
function sampleRole(event: CalEvent): CalendarRole {
  if (event.url.startsWith(SAMPLE_TRAY_CALENDAR.url)) return 'tray';
  if (event.url.startsWith('gallery://birthdays/')) return 'hidden';
  return 'shown';
}

/** Search over the sample month: each event its own entry. */
async function sampleSearch(): Promise<SearchIndex> {
  const events = [...GRID_EVENTS, ...SAMPLE_TRAY_EVENTS];
  return {
    entries: events.map((e) => ({
      key: e.id,
      summary: e.summary,
      location: e.location,
      description: e.description,
      first: e.start.getTime(),
      last: e.end.getTime(),
    })),
    occurrences: async (keys, start, end) =>
      events.filter((e) => keys.has(e.id) && e.start < end && e.end > start),
  };
}

async function failedSearch(): Promise<SearchIndex> {
  throw new Error('offline');
}

function thisMonth(): MonthAnchor {
  const now = new Date();
  return { year: now.getFullYear(), month0: now.getMonth() };
}

const monthLabel = ({ year, month0 }: MonthAnchor) =>
  new Date(year, month0, 1).toLocaleDateString(undefined, {
    month: 'short',
    year: 'numeric',
  });
