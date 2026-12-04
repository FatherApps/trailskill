# Release delivery from GitHub Actions: maintainer runbook

[`.github/workflows/release.yml`](../../.github/workflows/release.yml) delivers every release tag `vX.Y.Z`, hotfixes included, and never a manual OTA tag `vX.Y.Z+ota.N` (#1505). It replaces the EAS workflow and the release watcher. This pull request removes the EAS workflow and the watcher. [`docs/RELEASING.md`](../RELEASING.md) describes the release flow, and this runbook holds the maintainer's one-time setup and the operational detail.

Every step here is for the maintainer. Agents never run the workflow, build, upload, publish, or touch secrets, signing or Play Console.

## How a tag is delivered

1. `route` (no secrets) computes the Android fingerprint of the tag and reads the newest GitHub deployment of the environment `android-build-record`.
2. The route is `update` only when all three hold: that deployment ends in `success` and records the same fingerprint, [`check-backend-release.sh`](../../.github/scripts/check-backend-release.sh) says `force_build=false`, and the GitHub API answered. In every other case the route is `build`. The job summary shows the inputs and the result. If the tag is not the newest `vX.Y.Z` tag of the repository (`sort -V`), the `update` route is replaced by `blocked`: the job fails with an error and delivers nothing.
3. `update` publishes the OTA update to the `production` channel, then fails if the published runtime is not the recorded fingerprint. The update is **already published** when that check fails: read both values, and undo it with `eas update:rollback`.
4. `build` checks `targetSdkVersion` (36 or higher), builds the bundle on the runner with `eas build --local`, keeps the `.aab` as a run artifact for 7 days, uploads it to the Play **internal testing** track with fastlane, and only then records the deployment `android-build-record` with `{"fingerprint": "<hash>"}`.

## Before merging the pull request

Merge it only after steps 1 to 4. Otherwise the next tag turns red and delivers nothing.

1. **Expo robot.** Create a robot user with the lowest role that can download the Android credentials and publish updates. Store its token as the secret `EXPO_RELEASE_TOKEN` of the GitHub environment `release`.
2. **Play service account.** Create a JSON key of a service account limited to the testing tracks of this app (`com.fatherapps.swimcro`). Store it as the secret `PLAY_SERVICE_ACCOUNT_JSON` of the environment `release`.
3. **Environment.** Create the GitHub environment `release` with deployment rules for the tags `v*` and the branch `main`. Store both secrets there, not as repository secrets. The environment `android-build-record` needs no setup: the first record creates it. Never create or delete its deployments by hand: they decide the route.
4. **Tag ruleset.** Add a ruleset that lets only the maintainer create, move and delete `v*` tags.

## First delivery and cleanup

5. On expo.dev, check that no EAS release run is still pending or running, so that no tag is delivered twice. Then deliver for real: Actions → **Release** → **Run workflow** from `main` with the tag `v0.19.1`, or wait for the next release tag. With no record yet, the route is `build`.
6. Run `eas build:version:get --platform android --profile production` before and after that first build, and check the open risks below.
7. When the delivery works, delete the secret `EXPO_TOKEN` (the Viewer token of the old release watcher).

## Delivering an existing tag again

**Run workflow** applies the same rule to the tag you type. An older tag that would take the `update` route **fails** (`route=blocked`) instead of sending its older JavaScript to the phones that have the newer release. Nothing is delivered and nothing is recorded. An older tag whose fingerprint differs from the record, or that has a backend change, still takes the `build` route as any other tag: do not run it unless you want that old code in internal testing.

A tag must be exactly `vX.Y.Z`; anything else fails before the checkout. A tag from before this change can be delivered: the route scripts come from the branch the run starts from.

## When a delivery fails

- **`route` job red:** an error of the GitHub API or of the backend check inside the route step turns the job red, and nothing is delivered. Re-run the job. (A call that fails in the record reading alone is not an error: the route is `build`.)
- **Upload to Play failed:** nothing was recorded. Download the artifact `aab-vX.Y.Z` from the run and upload it by hand to internal testing, or re-run the failed jobs, which builds again with a new `versionCode`.
- **After a manual upload**, there is still no record, so the next release builds again. That is the safe side.
- **Record step failed after a good upload:** the same, the next release builds. Do not re-run the job only to record it, because it uploads another build.
- **Bad OTA update:** `eas update:rollback`, as before.
- **Rolling back this change:** revert the pull request. The EAS workflow and the watcher come back; the keystore and the `versionCode` never left EAS. The watcher needs `EXPO_TOKEN` again if step 7 was done.

## Open risks to check on the first run

None of these is verified against a primary source or a real run yet.

- `eas build --local` increments the remote `versionCode` (`autoIncrement`). If it does not, Play rejects the duplicate and the build must use an explicit `versionCode`.
- A local build uses no Expo build quota.
- The runtime inside the build is the one `eas update` computes. Compare the fingerprint in the job summary with the build's runtime before the first OTA update.
- `expo-updates fingerprint:generate --platform android` works on the runner with `expo-updates ~58.0.22`.
- Every variable the build needs from the EAS `production` environment can be read outside EAS servers. Check that none of them has `secret` visibility.
- The disk and memory of `ubuntu-latest` are enough for Gradle.
- The pinned fastlane installs and runs with the Ruby of `ubuntu-latest`.

Known and accepted:

- The Expo token can download the upload key. The environment `release` and the tag ruleset protect it.
- `npm ci` runs in the same jobs as the secrets, and `eas build --local` installs packages again inside the step that holds the Expo token. Each secret is passed only to the step that uses it.
- The build record is a GitHub deployment of the environment `android-build-record`: anyone with `deployments: write` on the repository could create one and make the next release go out as an OTA update. Keep that permission to the maintainer.
- The repository is public, so any signed-in GitHub user can download the `.aab` artifact while it exists.
- The deliveries of v0.18.0 and v0.19.x are still pending, and this pull request removes the EAS workflow. Once the setup steps are done, deliver those tags with **Run workflow**. An older tag that would take the `update` route is `blocked`, as described above for **Run workflow**.

## Pinned versions

`EAS_CLI_VERSION` and `FASTLANE_VERSION` are set at the top of `release.yml`. fastlane is installed only on the runner: there is no `Gemfile` and nothing in `package.json`.
