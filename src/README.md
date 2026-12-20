# Watch Later & Playlist Manager (local)

A browser extension (Chrome and Firefox) for cleaning up YouTube Watch Later and all your playlists. You can filter videos, remove them in bulk, move or copy them between playlists, and rename, change privacy on, or delete playlists.

## Install / update
1. Unzip this folder somewhere permanent.
2. Open `chrome://extensions` and switch on **Developer mode**.
3. Click **Load unpacked** and pick the `wl-manager` folder. If you're updating, replace the folder and click the reload icon on the extension's card instead.
4. Click the toolbar icon, or use the floating button on any playlist page or on your Playlists / You page.

### Firefox auto-update (from v1.4.4)
The code lives at https://github.com/OrphanSlushies/watch-later-manager. Firefox reads `updates.json` there and downloads new versions on its own (daily, or right away with about:addons › gear › **Check for Updates**). When one is ready, the toolbar icon shows a green ↑ and the manager shows an **Install update** bar. Clicking it installs the update and reloads the YouTube tab. Chrome (unpacked) still updates by replacing the folder.

## Features
- **Version badge** next to the title (currently v1.4.5) so you can tell which build is installed.
- **Theme:** Light / System / Dark switch in the header. Your choice is remembered.
- **Library:** Watch Later and **Liked videos** are pinned at the top. Removing from Liked videos un-likes the videos.
- **Recently removed:** every video you remove, unlike, or lose by deleting a playlist is kept here for 90 days.
  **Restore** puts each one back into the playlist it came from. If that playlist was deleted, it's re-created as private.
  **Forget** clears entries from the history. Private or deleted videos aren't kept, because YouTube won't re-add them.
- **Playlists column:** Watch Later, your playlists, and playlists you saved from other channels. Each one opens in its own view.
- **Filters:** search titles and topics (`rust, python` matches either word; `-shorts` excludes a word), channels, status (available / private / deleted), and length. You can also change the sort order.
- **Selecting:** Select all, Shift-click for a range, or **Duplicates** to pick every repeat of a video while keeping the first copy.
- **Remove:** sends 25 videos per request and shows a large progress bar with a **Stop** button. Stop takes effect after the request that's already in flight, and anything already removed stays removed. **Undo** adds the last removal back.
- **Move / copy:** puts selected videos into another playlist. Move also removes them from the current one.
- **Settings** (your own playlists): rename, edit the description, change visibility, or delete the playlist.
- **Saved playlists** (other channels): remove them from your library.
- **Export:** CSV of a whole playlist or of your selection. A CSV backup is offered before any removal or delete.

## Not included
Auto-generated mixes are left out because they can't be edited.

## Built on App Dev Kit
The look and the shared components (theme, glass dropdowns, progress bar with Stop, theme switch, dialogs, version badge) come from **App Dev Kit v2.1.0** (the successor to Glass UI kit) in `lib/glass-ui.js`.

**To apply a kit update:** copy the new kit's `ui/web/dist/glass-ui.js` over `lib/glass-ui.js`. Then bump `version` in `manifest.json` and `VERSION` near the top of `wlm.js`, reload the extension, and refresh YouTube.

`wlm.js` holds only this app's own logic. It's plain, readable JavaScript with no build step.

## What it can access
- The only permission is `storage`, which installs without a warning. It holds your theme choice and the 90-day removal history in this extension's own local storage on your computer. Nothing is synced or sent anywhere.
- It only runs on `https://www.youtube.com/*`.
- `lib/glass-ui.js` is the Glass UI kit, which only builds the interface. It makes no network requests.
- `bridge.js` lets the page script read and write that storage, and only for keys that start with `wlm:`.
- `wlm.js` only calls YouTube's own endpoints, the same ones youtube.com uses:
  `/youtubei/v1/browse`, `/browse/edit_playlist`, `/playlist/get_add_to_playlist`, `/playlist/create` (only when restoring into a deleted playlist), `/playlist/delete`, `/like/like`, and `/like/removelike`. Search the file for `fetch(` and you'll find two calls, both to relative same-origin URLs: one to `/youtubei/...` and one that loads a `/playlist?list=...` page.
- To authenticate those requests the way youtube.com itself does, `wlm.js` reads the `SAPISID` cookie inside the page and sends a `SAPISIDHASH` Authorization header to www.youtube.com. The cookie is never stored or sent anywhere else.
- Video thumbnails are shown from `i.ytimg.com`, YouTube's image server.
- `background.js` opens the Watch Later tab when you click the toolbar icon. In Firefox it also installs a downloaded update when you click **Install update** (and reloads that YouTube tab). The update check itself is done by Firefox, against GitHub.
- No analytics or remote code.

## If something stops working
YouTube changes its internal API from time to time. Open DevTools (F12) → Console and look for `[Watch Later Manager]` messages.
