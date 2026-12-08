import { Pressable, StyleSheet, View } from 'react-native';

import {
  DashedLine,
  SettingsButton,
  SettingsMessage,
} from '@/components/settings/settings-parts';
import { ThemedText } from '@/components/themed-text';
import { AccentColor, DangerColor, Spacing } from '@/constants/theme';
import type { EditScope } from '@/data/events';
import { useTheme } from '@/hooks/use-theme';
import { glow, type PressState } from '@/utils/feedback';

const LABELS: Record<EditScope, string> = {
  this: 'This date',
  following: 'This and later',
  all: 'All dates',
};

/** The dates an answer reaches, as five in a row with the one at hand in the
 *  middle: earlier ones, this one, later ones. */
const REACH: Record<EditScope, readonly boolean[]> = {
  this: [false, false, true, false, false],
  following: [false, false, true, true, true],
  all: [true, true, true, true, true],
};

/**
 * "Which dates?" of a repeating event, asked one way everywhere: saving and
 * deleting (the editor), dragging, and going (discover mode). A tap on an
 * answer does it. Back is at the right, under where Save and Delete's second
 * tap would land, so a double tap never answers.
 *
 * Its rows run to the edges of a parent padded by `Spacing.three`.
 */
export function WhichDates<S extends EditScope>({
  question,
  scopes,
  danger = false,
  note,
  onChoose,
  onBack,
  testID,
}: {
  question: string;
  /** The answers on offer, narrowest first. */
  scopes: readonly S[];
  /** Answering loses something: red. */
  danger?: boolean;
  /** Why some answers are missing. */
  note?: string;
  onChoose: (scope: S) => void;
  onBack: () => void;
  testID: string;
}) {
  const theme = useTheme();
  const tint = danger ? DangerColor : AccentColor;
  return (
    <View style={styles.ask} testID={testID}>
      <ThemedText type="smallBold" accessibilityRole="header" aria-level={2}>
        {question}
      </ThemedText>
      {note && (
        <SettingsMessage testID={`${testID}-note`}>{note}</SettingsMessage>
      )}
      <View style={styles.list}>
        {scopes.map((scope) => (
          <View key={scope}>
            <DashedLine />
            <Pressable
              onPress={() => onChoose(scope)}
              accessibilityRole="button"
              testID={`${testID}-${scope}`}
              style={styles.row}
            >
              {(state: PressState) => (
                <>
                  <ThemedText
                    style={
                      (state.hovered || state.pressed) && {
                        color: state.pressed ? glow(tint, state) : tint,
                      }
                    }
                  >
                    {LABELS[scope]}
                  </ThemedText>
                  <View
                    style={styles.reach}
                    aria-hidden
                    importantForAccessibility="no-hide-descendants"
                  >
                    {REACH[scope].map((reached, i) => (
                      <View
                        key={i}
                        style={[
                          styles.mark,
                          reached
                            ? { backgroundColor: tint, borderColor: tint }
                            : { borderColor: theme.textSecondary },
                        ]}
                      />
                    ))}
                  </View>
                </>
              )}
            </Pressable>
          </View>
        ))}
        <DashedLine />
      </View>
      <View style={styles.back}>
        <SettingsButton
          label="Back"
          onPress={onBack}
          testID={`${testID}-cancel`}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  ask: {
    gap: Spacing.two + Spacing.one,
  },
  list: {
    marginHorizontal: -Spacing.three,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    minHeight: 48,
    paddingHorizontal: Spacing.three,
  },
  reach: {
    flexDirection: 'row',
    gap: Spacing.one,
  },
  mark: {
    width: 9,
    height: 9,
    borderWidth: 1,
  },
  back: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
  },
});
