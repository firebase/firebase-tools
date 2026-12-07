- Updated `qs`, `fast-uri`, `ip-address` and `stream-json` to resolve moderate severity security advisories.
- Updated `glob` to `^14.0.6` and transitive `minimatch` floors to `^11.0.8` to resolve `glob` and `minimatch` security advisories.
- Updated `tar` override to `^8.1.2` in the `firebase-cli` Docker image to resolve `tar` security advisories.
- Fixed CVE-2026-137199 by updating `cross-spawn` to `^7.1.2`.
- Fixed `functions:secrets:set` and `functions:secrets:prune` not destroying unused versions of secrets created with v13.6.1 or later. In non-interactive mode, `functions:secrets:prune` now exits with an error when there are unused versions, unless `--force` is passed. (#11066)
- The App Hosting emulator now uses a port set in `startCommand` instead of rejecting it, and errors if it differs from `emulators.apphosting.port`. (#11180)
Added an optional `maxFrames` parameter to the `crashlytics_list_events` and `crashlytics_batch_get_events` MCP tools to include more than 20 stack frames per trace.
