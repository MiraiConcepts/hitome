// How a control answers the mouse and the finger, and how a chosen one looks:
// one rule each, for every control but the month grid's events (event-chip).
// No boxes light up behind things: what you touch changes itself. Icons move
// (MovingIcon), buttons lift (SettingsButton), and the rest glow, as here.
import { AccentColor, Colors } from '@/constants/theme';
import { mixHex, rgbHex } from '@/utils/color';

/** What a Pressable hands its style function; `hovered` is the web's. */
export type PressState = { pressed: boolean; hovered?: boolean };

const { rule, textSecondary } = Colors.dark;

/** A colour that brightens under the mouse and darkens pressed: the ink of
 *  coloured text (the header's date, a link), or a filled control. */
export function glow(color: string, { pressed, hovered }: PressState): string {
  if (pressed) return mixHex(color, '#000000', 0.35);
  if (hovered) return mixHex(color, '#FFFFFF', 0.5);
  return color;
}

/** A row's title, plain text at rest, turns the accent. */
export function rowInk({ pressed, hovered }: PressState) {
  if (pressed) return { color: mixHex(AccentColor, '#000000', 0.35) };
  if (hovered) return { color: AccentColor };
  return null;
}

/** An outlined control's edge (a chip, a field, a month) lightens. */
export function glowEdge({ pressed, hovered }: PressState) {
  if (pressed) return { borderColor: rule };
  if (hovered) return { borderColor: textSecondary };
  return null;
}

/** The chosen one of a set: outlined in `color` over a faint wash of it (its
 *  text or icon takes `color` too). */
export function chosenLook(color: string) {
  return { borderColor: color, backgroundColor: `${rgbHex(color)}1F` };
}
