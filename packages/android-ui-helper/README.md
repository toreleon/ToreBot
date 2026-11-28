# Android UI reader

`view_profile` uses the installed helper on a managed Android emulator. The helper reads the open Tinder profile's accessibility tree within one instrumentation session per call. An emulator without the helper uses the ADB XML reader.

PhoneUse virtual displays use the same helper to read accessibility nodes from one display and one assigned Android app. Install version 2 on the shared emulator before enabling virtual displays.

Build the helper with JDK 17 or newer and an `ANDROID_HOME` SDK containing `platforms;android-36` and `build-tools;36.0.0`.

```sh
pnpm build:android-ui-helper
adb -H 127.0.0.1 -P "$MANAGED_ADB_PORT" -s "$MANAGED_EMULATOR_SERIAL" install -r -t dist-native/android-ui-helper/openmausbot-ui-helper.apk
```

Use the ADB port and serial for the managed emulator. The build keeps its signing key in `dist-native/android-ui-helper/local-signing.p12` so later builds can update the installed helper.
