# Localization status

This is an incomplete Phase 2 implementation. It does not make DoseBuddy a fully translated medical application. The account-language production migration is separate from a Git push and has not been run for this work.

## Languages in scope

The current ten are English, Bengali, Gujarati, Hindi, Kannada, Malayalam, Marathi, Tamil, Telugu, and Urdu. The selector shows each native name. English is the fallback. Urdu uses right-to-left layout; the other nine use left-to-right layout. The registry is in `shared/languages.json` so the browser and Worker validate the same codes.

## What works locally

- Language selection appears on the sign-in page and in Profile Settings. A local selection survives a browser reload. An authenticated selection is saved through `PUT /api/user/language`; the login and profile responses return the account preference so another device can load it.
- Account synchronization requires the additive `scripts/migration/account-language.sql` migration. The production database has **not** received it. Until it is applied, the interface keeps the preference on the current device and labels it as device-only. A 503 during a rollout also falls back to device-only storage. Existing accounts default to English after the migration.
- English fallback, lazy-loaded JSON packs, interpolation, plural handling, and locale formatting helpers are implemented. The formatting helpers do not alter stored dates, numbers, dosage, or reminder scheduling.
- A small set of sign-in, navigation, dashboard, and profile labels is wired to translation keys. Urdu changes document direction. Medical instructions and user-entered content remain untouched.

## Coverage and review

Run `npm run i18n:check` for current **catalogue** coverage. `docs/localization-coverage.json` is its generated report. The English catalogue has 52 keys; that is a small subset of the application's text. The percentages in the report are **not application-wide coverage**. Hindi and Telugu have 49 draft keys; the other seven translated languages have 25 draft keys each. All non-English wording is unreviewed draft wording, with zero medically reviewed keys. Do not describe these languages as fully supported or use the drafts as authoritative clinical instructions.

## Medical terminology and review workflow

Keep the following source concepts separate in every translation: **medicine name** (user data), **dosage value** (user data), **scheduled dose** (planned occurrence), **taken dose** (recorded administration), **missed dose** (deadline passed), **snooze** (delay of an alert), **adherence** (recorded completion rate), **symptom** (patient-reported observation), **vital** (measured value), **caregiver** (a person granted specific access), **emergency alert** (a request for help, not a guaranteed response), **water goal** (user selected intake target), and **doctor report** (summary of existing records, not a diagnosis).

Before enabling a language as a complete option, a native-speaking health translator should review every clinical, dosage, emergency, consent, and notification string against this glossary and the English source. A second reviewer should check the wording in a real mobile layout, including long text and script shaping. Store the reviewer's approval and revision date with each pack. No review approval has been recorded yet.

## Work still required

- Catalogue and translate the remaining authentication, medicine, water, vitals, analytics, caregiver, emergency, AI, notification, and error text, including dynamic Worker responses. Record every untranslated key.
- Localize server-generated browser push, email, in-app notification and PDF text using the recipient's saved language. Preserve generic notification wording, safety semantics, delivery identity, timing, and health data.
- Verify date, time, number and measurement formatting at actual display sites without changing API formats or parsing. The helpers alone do not change existing screens.
- Test all ten languages on desktop and 320–430px mobile widths; verify Urdu layout, mixed-script names, keyboard navigation, fonts and PDF glyph shaping.
- Apply the account preference migration to production only with separate authorization before enabling cross-device language sync. The disposable TiDB smoke run passed the account-language migration, legacy-account preservation, Worker flows, and disposable-database cleanup. This does not verify the migration on production.

The language codes and script directions were checked against the [Unicode CLDR language and script data](https://unicode.org/cldr/charts/47/supplemental/languages_and_scripts.html). The broader list of Indian Scheduled Languages is defined in the [Eighth Schedule of the Constitution of India](https://www.legislative.gov.in/static/uploads/2025/08/7af1daa22d65f9d04c00ae9b9aa5a799.pdf#page=628).
