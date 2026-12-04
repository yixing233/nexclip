# Tablet and resizable window layout

The layout follows available Compose constraints, so split-screen, rotation and an expanded navigation rail use the same rules.

- Below 600 dp window width: the existing floating or standard bottom navigation.
- From 600 dp: Miuix navigation rail (80 dp collapsed, 200 dp expanded).
- From 840 dp **remaining content width**: clipboard list/detail and settings category/detail panes. The clipboard list is at most 400 dp; settings categories use 300 dp. A narrower window uses the existing page navigation.
- Home cards use an adaptive grid with a minimum column width of 380 dp, inside a maximum 1100 dp page.
- Single-column pages, search and transfers use a centered 760 dp reading pane. Scan confirmations are capped at 560 dp. Miuix dialogs and sheets retain their library width limits.

Clipboard selection and edit drafts, as well as the settings stack, survive saved-state restoration. Resizing in place keeps the selected record; changing records resets the detail scroll position. List-side favorite/deletion operations update the visible detail. Back closes editing, selection or the current detail before leaving the page. Offscreen pager destinations do not intercept back events.

Android 12 continues using the existing RenderEffect blur compatibility path. This change does not add an API-level requirement.

## Validation

`AdaptiveLayoutTest` exercises 1200 / 700 / 400 dp containers in an Android 12 (API 31) emulator with a 1280 × 900 display:

- rail/bottom navigation switching and nested settings back navigation;
- record selection, editing, saved-state restoration and narrow/wide resizing;
- multi-selection and back;
- list-side favorite/delete synchronization;
- switching between destinations with a selected record and offscreen back handlers.

Light and dark screenshots are captured by the tests. The existing blur and legacy dialog-back tests are included in the API 31 regression run.

Verified on 2026-12-03: Debug and Release builds succeeded; 11 JVM tests passed; all 8 API 31 instrumentation tests passed in light mode and all 4 adaptive-layout tests passed in dark mode. The Release APK cold-started successfully and was visually checked at 800 × 1280 and 400 × 800. Test screenshots also cover 1200 dp landscape layouts. The liquid bottom bar's transition is explicitly advanced by the Compose test clock before its narrow-window assertion.

Release output: `app/build/outputs/apk/release/app-release.apk` (arm64-v8a, project debug signing configuration). Build and test logs are in `.gradle/pad-delivery.log`, `.gradle/pad-test-light-final.log` and `.gradle/pad-test-dark-final.log`.

Full lint still reports the five existing errors: UsageStats permission, vibration permission at two call sites, local.properties path escaping, and the telephony feature declaration. No lint suppression was added.

Physical tablet, OEM multi-window behavior, fold hinges and API 32/12L-specific behavior still require device verification.
