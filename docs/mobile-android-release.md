# Android production release (.aab) — runbook

How to produce the Play Store bundle for the owner app (`app/`, `tejotime-mobile`).

**First-release status (2026-09-11):** config is correct and every local check passes, but the
build has **not** been run — it needs an EAS login and a one-time keystore decision that only the
account holder can make. See §2.

---

## 1. The command

```bash
cd app
npx eas login          # once per machine
npm run eas:prod       # → eas build --platform android --profile production
```

That is the whole build. It runs in EAS's cloud, not on this machine, and produces a **.aab**.

**Why an `.aab` and not an `.apk`:** `eas.json`'s `development` and `preprod` profiles set
`android.buildType: "apk"` explicitly; `production` deliberately does not, and EAS's default for a
store-distribution Android build is `app-bundle`. Do not add a `buildType` to the production
profile — Google Play has required App Bundles for new apps since August 2021.

**`npm run build:prod` is NOT this.** That script (`scripts/build-android.sh`) builds a local
release APK signed with the **debug** keystore. It is for internal distribution only and Play will
reject it. Its own closing message says so.

### 1a. Local `.aab` with the upload key (used for 1.0.4 / versionCode 5, 2026-11-17)

The bundle can also be built on this machine with `./gradlew bundleRelease`, signed with the
TejoTime upload key kept in `app/credentials/` (gitignored, never committed):
`tejotime-release.keystore` (alias `tejotime`, `CN=TejoTime, O=TejoTime, L=Surat`, SHA-1
`83:5F:B7:E8:DE:45:E2:6C:2E:50:16:1F:0B:46:3C:91:D9:01:66:85`) and `keystore.properties`
(storeFile / storePassword / keyAlias / keyPassword).

```bash
cd app
# 1. Bump `version` (versionName) and `android.versionCode` in app.json. A local build uses
#    app.json's versionCode, not EAS's remote counter, and Play rejects one it has already seen.
export GITHUB_PACKAGES_TOKEN=<read:packages PAT>     # PayPal's Android SDK
npx expo prebuild --platform android --clean
bash ./scripts/build-android.sh prod --aab           # → app/build-apk/tejotime-prod.aab
```

- `--aab` runs `bundleRelease` through the same env staging and shipped-bundle check as the APK
  path, against `.env.production` or else `.env.prod.example` (production API, PayPal dev mode off).
  It prints the bundle's signing certificate; compare its SHA-1 with **Play Console → App
  integrity → Upload key certificate**.
- The signing is wired by `app/plugins/with-upload-signing.js`, because `android/` is regenerated.
  Any `bundle…` task uses the upload key, and **fails** if `credentials/keystore.properties` is
  missing (rather than producing a debug-signed bundle Play would refuse). `assembleRelease`
  (preprod APKs) keeps the debug key, so testers' installed builds still update in place.
- **EAS builds are exempt** (`EAS_BUILD=true`): `credentials/` is gitignored, so it never reaches
  EAS's servers, and EAS signs with the keystore it holds. Without this exemption the plugin's
  missing-key check failed every `npm run eas:prod` build.
- If EAS's production build is used again later, its remote `versionCode` must be moved past
  whatever a local build shipped (`eas build:version:set`), or its next build will collide.

---

## 2. The keystore — read this before the first build

Android signs every release with an upload key. **Google Play binds your app's package name to the
first key you upload, permanently.** Lose it without Play App Signing enrolled and you can never
ship an update to `com.tejotime.tejotimemobile` again — not a new build, not a hotfix. The only
remedy is publishing a brand-new listing and asking every user to reinstall.

On the first `eas build` for Android, EAS asks whether to generate a keystore. Say yes; it then
stores it against the project. Immediately afterwards:

```bash
npx eas credentials --platform android     # inspect, and download a backup
```

Back the downloaded keystore **and its passwords** up somewhere that survives losing this laptop
and this EAS account — a password manager entry or the company vault, not the repo. `app/.gitignore`
excludes `*.jks` / `credentials.json` for good reason; never commit them.

Also enrol in **Play App Signing** when creating the Play Console listing. It lets Google hold the
final signing key, so a lost *upload* key can be reset by support instead of ending the app. Do it
at listing creation — retrofitting later is harder.

---

## 3. Environment variables

The production profile declares `environment: "production"`, so a cloud build reads its variables
from the **EAS server-side environment**, not from any local `.env`. Local files only matter to
`scripts/build-android.sh`.

Confirm they exist before building:

```bash
npx eas env:list --environment production
```

They must match `app/.env.prod.example`:

| Variable | Value |
|---|---|
| `EXPO_PUBLIC_ENV` | `production` |
| `EXPO_PUBLIC_API_BASE_URL` | `https://api.tejotime.com/api/v1` |
| `EXPO_PUBLIC_SOCKET_URL` | `https://api.tejotime.com` |
| `EXPO_PUBLIC_WEB_URL` | `https://www.tejotime.com` |

Card payments ([card-payments-paypal.md](./card-payments-paypal.md)) add more variables:

- **Public (`EXPO_PUBLIC_*`):** `EXPO_PUBLIC_PAYPAL_CLIENT_ID_IOS`, `_ANDROID`,
  `EXPO_PUBLIC_PAYPAL_REDIRECT_URL` and `EXPO_PUBLIC_PAYPAL_DEV_MODE`. Dev mode must be **`false`**
  in production.
- **Secret: `GITHUB_PACKAGES_TOKEN`.** A GitHub PAT with `read:packages`, needed by Gradle to
  download PayPal's Android SDK. Without it, every Android build fails at dependency resolution.
  - For cloud builds, store it as an EAS secret (`eas env:create`, visibility "secret").
  - For `scripts/build-android.sh`, export it in the shell. The script stops with an error if it
    is missing.
  - It is never written into a generated file.
- `scripts/build-android.sh` writes the four `EXPO_PUBLIC_PAYPAL_*` values into the build's `.env`
  next to the API URLs, and warns when the Android client id is missing. Before 2026-10-15 it wrote
  only the four URL settings, so a local APK would have shipped with no card charging and no error.
  The client ids are public and sit in the committed `.env.*.example` files.

Only `EXPO_PUBLIC_*` names reach the app — Metro inlines them at bundle time, and an unprefixed
name reads as `undefined`. Keep `EXPO_PUBLIC_WEB_URL` on the same origin as the backend's
`PUBLIC_WEB_URL`; between them they generate the QR and booking links that get printed on signage.

If a variable is missing, the build still succeeds and ships an app pointed at nothing. Check the
list rather than assuming.

---

## 4. Versioning

`eas.json` sets `cli.appVersionSource: "remote"` and the production profile sets
`autoIncrement: true`, so **EAS owns `versionCode`** and bumps it on every production build. The
`android.versionCode: 2` in `app.json` is not what ships; it is a leftover local value and editing
it changes nothing for a cloud build.

`version` in `app.json` (`1.0.2`) is the user-visible versionName. Bump that by hand when the
release deserves a new number.

Play rejects a `versionCode` it has already seen, which is exactly what `autoIncrement` prevents.

---

## 5. Pre-flight — run before every release

All four pass as of 2026-09-11:

```bash
cd app
npx tsc --noEmit          # clean
npx expo lint             # clean
npx expo-doctor           # see §6 — 2 known findings, neither a blocker
cd .. && npm run test:responsive   # 1262 assertions across 11 devices
```

---

## 6. Known findings from `expo-doctor` (neither blocks the build)

**Hermes V1 memory regression.** SDK 56 with `expo@56.0.14` ships Hermes `250829098.0.10`; the fix
landed in `.0.16`, which only exists in SDK 57 / React Native 0.86.2. Shipping on SDK 56 is
possible and common, but it carries a known memory regression. Upgrading to SDK 57 before a first
release is a real decision with its own regression risk — **make it deliberately, not as a
side effect of a release.**

**14 packages behind their SDK-56 pins.** All patch-level except `react-native-screens`
(`4.25.2` vs `~4.26.0`, a minor). `npx expo install --check` reviews, `--fix` aligns them.
Aligning is normal hygiene, but it changes dependencies, so do it as its own change with a test
pass rather than in the same breath as the first production build.

---

## 7. After the build

EAS prints a build URL and a download link for the `.aab`.

```bash
npx eas build:list --platform android --limit 5    # find it again later
```

For the first Play Console upload: create the app listing, enrol in Play App Signing (§2), then
upload the `.aab` to Internal testing first. Only promote to Production once the internal track
has been installed and opened on a real device — this repo has **no automated mobile tests and no
device coverage** (CLAUDE.md §12), so a human opening the app is the only end-to-end check that
exists.

Submission can later be automated with `eas submit --platform android --profile production`; the
`submit.production` block in `eas.json` is currently empty and would need the service-account key.

---

## 8. iOS

Out of scope here. `app.json` already carries `ios.bundleIdentifier` and the iPad orientation
plist, but no iOS release has been cut and there is no Apple Developer account step documented
yet. See [ios-local-setup.md](ios-local-setup.md) for running it locally.
