// Dev-variant switch: `APP_VARIANT=development expo run:android` builds under a
// separate package id + distinct labels and blue icon so the debug (hot-reload) install
// coexists with — and is tellable apart from — the release-signed Obtainium app
// on a device. Everything here is config-driven so it survives `expo prebuild`
// (including --clean); do NOT hand-edit the generated android/ tree. CI/release
// builds never set APP_VARIANT and use app.json verbatim.
const IS_DEV = process.env.APP_VARIANT === 'development';

// The same blue as the installed web dev app's icons.
const DEV_BLUE = '#5B9DFF';

// A plain blue behind the (transparent) mark: the background image would win
// over the color, so it is left out.
const devAndroid = (android, packageId) => ({
  ...android,
  package: packageId,
  adaptiveIcon: {
    ...android.adaptiveIcon,
    backgroundColor: DEV_BLUE,
    backgroundImage: undefined,
  },
});

const withDevSplash = (plugins) =>
  plugins.map((plugin) =>
    Array.isArray(plugin) && plugin[0] === 'expo-splash-screen'
      ? [plugin[0], { ...plugin[1], backgroundColor: DEV_BLUE }]
      : plugin
  );

// Relabel the agenda widget for dev builds so the two "hitome" entries are
// distinguishable in the launcher's widget picker (react-native-android-widget
// sets the receiver label from widgets[].label).
function withDevWidgetLabel(plugins) {
  return plugins.map((plugin) =>
    Array.isArray(plugin) && plugin[0] === 'react-native-android-widget'
      ? [
          plugin[0],
          {
            ...plugin[1],
            widgets: plugin[1].widgets.map((widget) => ({
              ...widget,
              label: 'agenda (dev)',
            })),
          },
        ]
      : plugin
  );
}

module.exports = ({ config }) => ({
  ...config,
  ...(IS_DEV
    ? {
        // Launcher app label comes from expo.name (@string/app_name).
        name: 'hitome (dev)',
        android: devAndroid(config.android, 'com.miraiconcepts.hitome.dev'),
        plugins: withDevSplash(withDevWidgetLabel(config.plugins)),
      }
    : {}),
});
