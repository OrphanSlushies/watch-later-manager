# Watch Later & Playlist Manager

Browser extension for cleaning up YouTube Watch Later and playlists: filter, bulk-remove, move and tidy. Runs only on youtube.com.

![Watch Later Manager in dark mode](screenshots/dark.png)

| Light | Update ready |
| --- | --- |
| ![Light mode](screenshots/light.png) | ![Install update bar](screenshots/update-bar.png) |

- `src/` is the extension. One build works in both Chrome and Firefox.
- `releases/` holds each packaged version as `.xpi` (rename to `.zip` and unzip for Chrome's Load unpacked).
- `updates.json` is the Firefox update manifest. The add-on's `update_url` points here, so Firefox installs new versions on its own.

## Releasing a new version
1. Bump `version` in `src/manifest.json` and `VERSION` in `src/wlm.js`.
2. Zip the contents of `src/` (not the folder) to `releases/watch-later-manager-<version>.xpi`.
3. Add an entry to `updates.json` with the version, its raw GitHub link and `sha256:` hash.
4. Push to `main`.
