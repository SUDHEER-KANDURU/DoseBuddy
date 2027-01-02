# Localization status

This is an incomplete Phase 2 implementation. It does not make DoseBuddy a fully translated medical application. On January 1, 2027, the guarded account-language production migration reported `mode=applied`, with the 36-table TiDB target verified and all 4 existing account rows preserved. Live account synchronization across devices still requires a deployed Worker and a controlled two-device check.

## Languages in scope

The ten selected implementation languages in the committed registry are English (`en`), Bengali (`bn`), Gujarati (`gu`), Hindi (`hi`), Kannada (`kn`), Malayalam (`ml`), Marathi (`mr`), Tamil (`ta`), Telugu (`te`), and Urdu (`ur`). English is the source and fallback; Urdu uses right-to-left layout. The working tree also contains thirteen pending options added in an earlier pass. They remain in the registry, but are not offered as new choices in the selector until translated. A previously selected pending option remains visible so the user can change it. A listed language is **not** a claim of complete support. The nine non-English selected packs remain partial, unreviewed drafts.

## What works locally

- Language selection appears on the first registration step and under App Preferences in Profile Settings. It was removed from sign-in to keep that screen simple; a stored device choice still determines its language until an authenticated account preference loads. A local selection survives a browser reload. The selected code is included in new email and Google account creation. Existing Google accounts keep their saved preference. An authenticated selection is saved through `PUT /api/user/language`; the login and profile responses return the account preference so another device can load it when the migration exists. An ordinary API failure restores the previous selection and shows an error.
- Account synchronization uses the additive `scripts/migration/account-language.sql` migration, which has now been applied to the production `dosebuddy` database. Existing accounts defaulted to English. The interface still handles a verified migration-missing response as device-only; other server failures restore the previous choice. A live cross-device check after release remains outstanding.
- English fallback, lazy-loaded JSON packs, interpolation, plural handling, and locale formatting helpers are implemented. The formatting helpers do not alter stored dates, numbers, dosage, or reminder scheduling.
- The sign-in and first registration step, navigation, dashboard summary and medicine actions, weekly chart legends, water card, streak summary, and selected profile labels are wired to translation keys. Many other UI strings remain English. Medical instructions and user-entered content remain untouched.
- The Worker now reads each recipient's saved language for scheduled water and medicine pushes, caregiver updates and missed-dose alerts. Water reminder text and patient-approved caregiver update framing have draft copy in all ten selected languages. Medicine and missed-dose wording still falls back to English until clinical review; delivery identity, scheduling and patient-entered text are unchanged. OTP messages use the selected registration language or an existing recipient's saved language, with UTF-8 HTML and plain text and Urdu right-to-left markup.

## Coverage and review

Run `npm run i18n:check` for current **catalogue** coverage, and `node scripts/check-localization.mjs --write` to regenerate `docs/localization-coverage.json`. Run `node scripts/audit-localization.mjs --write` for a source inventory of missing hooks, raw code strings and untranslated keys in `docs/localization-audit.json`. The source audit scans first-party frontend JavaScript and Worker TypeScript; candidates require review because some literals are technical rather than displayed. These reports do **not** measure complete rendered UI coverage. All non-English wording is unreviewed draft wording, with zero medically reviewed keys. Do not describe these languages as fully supported or use the drafts as authoritative clinical instructions.

## Medical terminology and review workflow

Keep the following source concepts separate in every translation: **medicine name** (user data), **dosage value** (user data), **scheduled dose** (planned occurrence), **taken dose** (recorded administration), **missed dose** (deadline passed), **snooze** (delay of an alert), **adherence** (recorded completion rate), **symptom** (patient-reported observation), **vital** (measured value), **caregiver** (a person granted specific access), **emergency alert** (a request for help, not a guaranteed response), **water goal** (user selected intake target), and **doctor report** (summary of existing records, not a diagnosis).

Before enabling a language as a complete option, a native-speaking health translator should review every clinical, dosage, emergency, consent, and notification string against this glossary and the English source. A second reviewer should check the wording in a real mobile layout, including long text and script shaping. Store the reviewer's approval and revision date with each pack. No review approval has been recorded yet.

## Work still required

- Catalogue and translate the remaining authentication, medicine, water, vitals, analytics, caregiver, emergency, AI, notification, and error text, including dynamic Worker responses. Record every untranslated key.
- Finish the remaining server-generated browser push, transactional email, in-app notification and PDF text using the recipient's saved language. Clinical reminders and emergency messages still use English. Preserve generic notification wording, safety semantics, delivery identity, timing, and health data.
- Bundle and verify fonts for Indic scripts and Urdu before claiming localized PDF output. The current jsPDF exports still use English labels and have no bundled font covering those scripts.
- Verify date, time, number and measurement formatting at actual display sites without changing API formats or parsing. The helpers alone do not change existing screens.
- Test the selected ten languages on desktop and 320–430px mobile widths; verify Urdu layout, mixed-script names, keyboard navigation, fonts and PDF glyph shaping. The local unauthenticated registration page has been checked at 320px in Telugu and 390px in Urdu; authenticated pages and other viewports remain unverified.
- Verify the account preference on two controlled signed-in devices after deployment. The disposable TiDB smoke run passed the account-language migration, legacy-account preservation, Worker flows, and disposable-database cleanup. The production migration reported its column and account-preservation checks, but did not itself exercise two devices.

The language codes and script directions were checked against the [Unicode CLDR language and script data](https://unicode.org/cldr/charts/47/supplemental/languages_and_scripts.html). The broader list of Indian Scheduled Languages is defined in the [Eighth Schedule of the Constitution of India](https://www.legislative.gov.in/static/uploads/2025/08/7af1daa22d65f9d04c00ae9b9aa5a799.pdf#page=628).
