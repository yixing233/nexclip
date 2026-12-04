# Android 12 compatibility

The app supports Android 12 / 12L (API 31 / 32) and newer. `targetSdk` remains 36.

## Rendering

- Android 13+: the existing Miuix AGSL blur, refraction and specular highlight pipeline.
- Android 12 / 12L: `BackdropCompat.kt` captures the same backdrop into an owned
  graphics layer and uses Compose `BlurEffect`, backed by Android 12's `RenderEffect`.
  The backdrop is padded before blurring and clipped afterwards. Foreground text/icons
  draw separately and stay sharp. Surface tints and existing motion remain enabled.
- Press highlights use a radial gradient on API 31/32. The `RuntimeShader` implementation
  is isolated in an API-33 class and instantiated only after a version check.

All application calls to Miuix `drawBackdrop` / `textureBlur` must pass through the
compatibility wrappers. The Android 12 branch never invokes AGSL effects or highlights.
Its texture tint path supports the SrcOver layers currently used by the app; adding
other blend modes/color controls requires extending this path as well.

## Miuix manifest override

`miuix-blur-android:0.9.3` declares minSdk 33. The manifest overrides **only this library**
because API 31/32 reuse its backdrop capture/types, not its shader renderer.
This is coupled to the compatibility wrappers, not a general claim that the library's
renderer supports Android 12.

The Maven Central 0.9.3 sources were inspected, including `LayerBackdrop`,
`LayerBackdropModifier`, `LayerRecorder`, `InverseLayerScope`, `DrawBackdropModifier`,
`TextureEffect` and shader/highlight entry points. Background capture uses Compose
graphics layers; the runtime shader drawing is a separate path. Source archive SHA-256:
`041e35842672021931a76ecb623a6447cc63c7b80724056efb52cbaeed88d0e1`.
Re-audit these paths when updating Miuix or adding direct rendering calls.

## Other compatibility paths

- Settings version lookup uses the legacy PackageManager overload below API 33.
- Android 12 overlay Back events feed the NavigationEvent dispatcher through a
  normal BackHandler, enabled only while overlay handlers exist. Miuix's separate
  ComponentDialog windows disable `dismissOnBackPress`; while an overlay is active,
  the bridge also registers a callback on those windows' own Back dispatchers.
  Window discovery stops and the callbacks are removed when the overlay closes.
- Notification permission requests remain restricted to API 33+.

## Validation

Run `./gradlew assembleDebug lintDebug testDebugUnitTest`.
On API 31 and 32, check launch, light/dark theme, scrolling under blurred bars,
bottom-bar dragging/pressing, the blur toggle, nested pages, menu/dialog dismissal,
version/update information, foreground notifications and clipboard synchronization.
Repeat visual/navigation checks on API 33+ to cover the original shader path.
Shizuku / LSPosed clipboard monitoring additionally needs a device with the corresponding
service/framework enabled; an ordinary emulator UI test does not verify those modes.

### Verified on 2026-11-29

- Debug and Release builds; 11 existing unit tests.
- API 31 emulator: four instrumentation tests cover blurred/tinted backgrounds,
  sharp foreground content, density conversions during animated scaling, navigation
  handler priority, and dismissal of a real Miuix window dropdown with the system Back key.
- API 35 emulator: both rendering tests pass using the original shader path.
- API 31 application smoke checks: launch, bottom navigation, Settings, About/version
  information, and page Back. A minified Release APK was also installed and launched.
- API compatibility Lint (`NewApi`, `InlinedApi`): no issues.
- Full Lint still reports five pre-existing errors: usage-stats permission,
  two vibration permission checks, escaping the local SDK path in `local.properties`,
  and the optional telephony feature declaration. These were not suppressed in the project.
- Shizuku/LSPosed, server synchronization and physical API 31/32 devices remain to be tested.

Use a hardware graphics backend for these emulator image tests. The software backend
hit an existing Miuix blend-shader compilation failure (`memory exhausted`) on API 35;
switching to the host GPU resolved it without modifying the shader implementation.
