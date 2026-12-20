/*
 * Watch Later Manager \u2014 runs in the youtube.com page (MAIN world).
 *
 * What it does:
 *   - Reads your Watch Later playlist through YouTube's own internal API
 *     (/youtubei/v1/browse), the same endpoint youtube.com itself uses.
 *   - Removes videos through /youtubei/v1/browse/edit_playlist, batched
 *     (25 per request) instead of one click at a time.
 *   - Authenticates those requests the same way youtube.com does: it reads the
 *     SAPISID cookie in the page and sends a SAPISIDHASH Authorization header to
 *     www.youtube.com only. The cookie is never stored or sent anywhere else.
 *
 * What it does NOT do:
 *   - It makes no requests to any server other than www.youtube.com
 *     (thumbnails are loaded from i.ytimg.com, YouTube's image server).
 *   - No analytics, no remote code. The only extension permission is "storage",
 *     used via bridge.js for the theme choice and the 90-day removal history.
 *
 * Look & components come from the Glass UI kit (lib/glass-ui.js, loaded just before
 * this file). To update the theme, replace lib/glass-ui.js with a newer kit build.
 *
 * Note: youtube.com enforces Trusted Types, so this file never uses innerHTML;
 * all UI is built with createElement/textContent (GlassUI.h).
 */
(() => {
  "use strict";
  const IS_NODE = typeof window === "undefined";
  if (!IS_NODE) {
    if (window.__wlmLoaded) return;
    window.__wlmLoaded = true;
  }

  const VERSION = "1.4.5"; // shown in the header; keep in sync with manifest.json
  const ORIGIN = "https://www.youtube.com";
  const BATCH_SIZE = 25;
  const BATCH_DELAY_MS = 300;
  const PAGE_SIZE = 300; // rows rendered at a time

  // \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500 Parsing (pure, testable) \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500

  function text(t) {
    if (!t) return "";
    if (typeof t === "string") return t;
    if (t.simpleText) return t.simpleText;
    if (Array.isArray(t.runs)) return t.runs.map((r) => r.text || "").join("");
    if (t.content) return t.content;
    return "";
  }

  function findContinuationToken(o) {
    if (!o || typeof o !== "object") return null;
    if (o.continuationCommand && o.continuationCommand.token) return o.continuationCommand.token;
    for (const v of Object.values(o)) {
      const t = findContinuationToken(v);
      if (t) return t;
    }
    return null;
  }

  function walk(o, found) {
    if (Array.isArray(o)) {
      for (const x of o) walk(x, found);
      return;
    }
    if (!o || typeof o !== "object") return;
    for (const [k, v] of Object.entries(o)) {
      if (k === "playlistVideoRenderer") found.videos.push(v);
      else if (k === "lockupViewModel" && v && /VIDEO/.test(v.contentType || "") && v.contentId) found.videos.push(lockupToRenderer(v));
      else if ((k === "videoRenderer" || k === "playlistPanelVideoRenderer") && v && v.videoId) found.videos.push(v);
      else if (k === "continuationItemRenderer") {
        const t = findContinuationToken(v);
        if (t) found.tokens.push(t);
      } else walk(v, found);
    }
  }

  // Newer YouTube layouts send videos as "lockup" cards; convert one to the shape parseVideo expects.
  function lockupToRenderer(v) {
    const md = (v.metadata && v.metadata.lockupMetadataViewModel) || {};
    const parts = [];
    deepFind(md.metadata, "metadataParts", (arr) => { for (const p of arr) { const t = text(p && p.text); if (t) parts.push(t); } });
    let badge = "";
    deepFind(v.contentImage, "thumbnailBadgeViewModel", (b) => { if (!badge && b && b.text) badge = typeof b.text === "string" ? b.text : text(b.text); });
    let setVideoId = "";
    deepFind(v, "setVideoId", (x) => { if (!setVideoId && typeof x === "string") setVideoId = x; });
    const title = text(md.title);
    const secs = /^\d+(:\d{1,2}){1,2}$/.test(badge) ? badge.split(":").reduce((a, n) => a * 60 + Number(n), 0) : NaN;
    return {
      videoId: v.contentId,
      setVideoId,
      title: { simpleText: title },
      shortBylineText: parts[0] ? { simpleText: parts[0] } : undefined,
      lengthSeconds: Number.isFinite(secs) ? String(secs) : undefined,
      lengthText: { simpleText: Number.isFinite(secs) ? badge : "" },
      videoInfo: { simpleText: parts.slice(1).join(" • ") },
      isPlayable: !!parts[0],
    };
  }

  function deepFind(o, key, fn) {
    if (!o || typeof o !== "object") return;
    if (Array.isArray(o)) { for (const x of o) deepFind(x, key, fn); return; }
    for (const [k, v] of Object.entries(o)) {
      if (k === key) fn(v);
      else deepFind(v, key, fn);
    }
  }

  // YouTube's own message when a list can't be shown (e.g. "This playlist type is unviewable").
  function alertText(json) {
    const msgs = [];
    deepFind(json, "alertRenderer", (a) => { const t = text(a && a.text); if (t) msgs.push(t); });
    deepFind(json, "alertWithButtonRenderer", (a) => { const t = text(a && a.text); if (t) msgs.push(t); });
    return msgs[0] || "";
  }

  function classify(r, title, channel) {
    const playable = r.isPlayable !== false;
    if (channel && playable) return "available";
    if (channel) return "unplayable"; // members-only, region-blocked, etc.
    if (/deleted/i.test(title)) return "deleted";
    if (/private/i.test(title)) return "private";
    return "unavailable";
  }

  function parseVideo(r) {
    const title = text(r.title);
    const channel = text(r.shortBylineText);
    const run0 = r.shortBylineText && r.shortBylineText.runs && r.shortBylineText.runs[0];
    const channelId =
      (run0 && run0.navigationEndpoint && run0.navigationEndpoint.browseEndpoint &&
        run0.navigationEndpoint.browseEndpoint.browseId) || "";
    const seconds = parseInt(r.lengthSeconds, 10);
    return {
      videoId: r.videoId,
      setVideoId: r.setVideoId || "",
      key: r.setVideoId || r.videoId,
      title: title || "(no title)",
      channel,
      channelId,
      seconds: Number.isFinite(seconds) ? seconds : null,
      lengthText: text(r.lengthText),
      info: text(r.videoInfo),
      status: classify(r, title, channel),
    };
  }

  function parsePage(json) {
    const found = { videos: [], tokens: [] };
    walk(json, found);
    return { videos: found.videos.map(parseVideo), token: found.tokens[0] || null };
  }

  function parseQuery(q) {
    const parts = q.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
    return {
      include: parts.filter((p) => !p.startsWith("-")),
      exclude: parts.filter((p) => p.startsWith("-") && p.length > 1).map((p) => p.slice(1).trim()),
    };
  }

  function matchesQuery(v, pq, scope) {
    const hay = (scope === "title" ? v.title : v.title + " \n " + v.channel).toLowerCase();
    if (pq.include.length && !pq.include.some((t) => hay.includes(t))) return false;
    if (pq.exclude.some((t) => hay.includes(t))) return false;
    return true;
  }

  function matchesDuration(v, dur) {
    if (dur === "any") return true;
    const s = v.seconds;
    if (s == null) return dur === "unknown";
    switch (dur) {
      case "short": return s < 240;
      case "medium": return s >= 240 && s <= 1200;
      case "long": return s > 1200;
      case "vlong": return s > 3600;
      default: return true;
    }
  }

  const STATUS_GROUPS = {
    all: () => true,
    available: (v) => v.status === "available",
    gone: (v) => v.status !== "available",
    private: (v) => v.status === "private",
    deleted: (v) => v.status === "deleted",
  };

  function toCSV(items) {
    const esc = (s) => {
      s = s == null ? "" : String(s);
      return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    const rows = [["title", "channel", "duration", "status", "url"]];
    for (const v of items)
      rows.push([v.title, v.channel, v.lengthText, v.status, "https://www.youtube.com/watch?v=" + v.videoId]);
    return rows.map((r) => r.map(esc).join(",")).join("\r\n");
  }

  function deepWalk(o, visit) {
    if (!o || typeof o !== "object") return;
    if (Array.isArray(o)) {
      for (const x of o) deepWalk(x, visit);
      return;
    }
    for (const [k, v] of Object.entries(o)) {
      if (!visit(k, v)) deepWalk(v, visit);
    }
  }

  // Playlists from the "Save to playlist" list (yours) and the library/playlists feed.
  function parsePlaylists(json) {
    const out = [];
    deepWalk(json, (k, v) => {
      if (!v || typeof v !== "object") return false;
      if (k === "playlistAddToOptionRenderer" && v.playlistId) {
        out.push({ id: v.playlistId, title: text(v.title), privacy: v.privacy || "" });
        return true;
      }
      if ((k === "gridPlaylistRenderer" || k === "playlistRenderer") && v.playlistId) {
        const n = parseInt(String(v.videoCount != null ? v.videoCount : text(v.videoCountText) || text(v.videoCountShortText)).replace(/[^\d]/g, ""), 10);
        out.push({ id: v.playlistId, title: text(v.title), count: Number.isFinite(n) ? n : null });
        return true;
      }
      if (k === "lockupViewModel" && v.contentId && /PLAYLIST/.test(v.contentType || "")) {
        const md = v.metadata && v.metadata.lockupMetadataViewModel;
        out.push({ id: v.contentId, title: text(md && md.title) });
        return true;
      }
      return false;
    });
    return out;
  }

  // Name / description / privacy from a playlist page's header, when YouTube includes it.
  function parseHeader(json) {
    const f = {};
    deepWalk(json, (k, v) => {
      if (k === "playlistHeaderRenderer" && v) {
        f.title = text(v.title);
        f.description = text(v.descriptionText);
        f.privacy = v.privacy || "";
        return true;
      }
      if (k === "microformatDataRenderer" && v) {
        f.mfTitle = v.title;
        return true;
      }
      return false;
    });
    return { title: f.title || f.mfTitle || "", description: f.description || "", privacy: f.privacy || "" };
  }

  function findDuplicates(items) {
    const seen = new Set();
    const d = [];
    for (const v of items) {
      if (seen.has(v.videoId)) d.push(v);
      else seen.add(v.videoId);
    }
    return d;
  }

  if (IS_NODE) {
    module.exports = { alertText, lockupToRenderer, parsePlaylists, parseHeader, findDuplicates, parsePage, parseVideo, parseQuery, matchesQuery, matchesDuration, toCSV, STATUS_GROUPS };
    return;
  }

  if (!window.GlassUI) {
    console.error("[Watch Later Manager] lib/glass-ui.js (Glass UI kit) didn't load; check manifest.json content_scripts.");
    return;
  }

  // \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500 YouTube API \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500

  function cfg(k) {
    const y = window.ytcfg;
    if (!y) return undefined;
    if (typeof y.get === "function") return y.get(k);
    return y.data_ ? y.data_[k] : undefined;
  }

  function getCookie(name) {
    const m = document.cookie.match("(?:^|; )" + name.replace(/[.$?*|{}()[\]\\/+^]/g, "\\$&") + "=([^;]*)");
    return m ? decodeURIComponent(m[1]) : null;
  }

  async function sha1Hex(str) {
    const buf = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(str));
    return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
  }

  // Same auth header youtube.com computes for its own requests.
  async function authHeader() {
    const ts = Math.floor(Date.now() / 1000);
    const sapisid = getCookie("SAPISID") || getCookie("__Secure-3PAPISID");
    if (!sapisid) throw new Error("You don't seem to be signed in to YouTube in this tab.");
    const parts = [`SAPISIDHASH ${ts}_${await sha1Hex(`${ts} ${sapisid} ${ORIGIN}`)}`];
    const p1 = getCookie("__Secure-1PAPISID");
    if (p1) parts.push(`SAPISID1PHASH ${ts}_${await sha1Hex(`${ts} ${p1} ${ORIGIN}`)}`);
    const p3 = getCookie("__Secure-3PAPISID");
    if (p3) parts.push(`SAPISID3PHASH ${ts}_${await sha1Hex(`${ts} ${p3} ${ORIGIN}`)}`);
    return parts.join(" ");
  }

  async function innertube(endpoint, body) {
    const context = cfg("INNERTUBE_CONTEXT");
    if (!context) throw new Error("Couldn't read YouTube's page config. Reload the page and try again.");
    const headers = {
      "Content-Type": "application/json",
      Authorization: await authHeader(),
      "X-Origin": ORIGIN,
      "X-Goog-AuthUser": String(cfg("SESSION_INDEX") ?? 0),
      "X-Youtube-Client-Name": String(cfg("INNERTUBE_CONTEXT_CLIENT_NAME") ?? 1),
      "X-Youtube-Client-Version": String(cfg("INNERTUBE_CLIENT_VERSION") || (context.client && context.client.clientVersion) || ""),
    };
    const pageId = cfg("DELEGATED_SESSION_ID"); // brand accounts
    if (pageId) headers["X-Goog-PageId"] = pageId;
    const key = cfg("INNERTUBE_API_KEY");
    const url = `/youtubei/v1/${endpoint}?prettyPrint=false${key ? "&key=" + encodeURIComponent(key) : ""}`;
    const res = await fetch(url, {
      method: "POST",
      credentials: "include",
      headers,
      body: JSON.stringify(Object.assign({ context }, body)),
    });
    if (!res.ok) {
      const err = new Error(`YouTube returned HTTP ${res.status} for ${endpoint}`);
      err.status = res.status;
      throw err;
    }
    return res.json();
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // Set by the Stop button; every long loop checks it between requests.
  const STOP = { requested: false };

  async function browseAll(body, onPage) {
    let json = await innertube("browse", body);
    const seenTokens = new Set();
    for (let i = 0; i < 500; i++) {
      const tok = onPage(json);
      if (STOP.requested || !tok || seenTokens.has(tok)) break;
      seenTokens.add(tok);
      json = await innertube("browse", { continuation: tok });
    }
  }

  // Reads a playlist page's initial data the same way youtube.com does on first load (same-site request).
  async function fetchInitialData(id) {
    const res = await fetch("/playlist?list=" + encodeURIComponent(id), { credentials: "include" });
    if (!res.ok) throw new Error("YouTube returned HTTP " + res.status + " for the playlist page");
    const html = await res.text();
    const m = html.match(/(?:var\s+ytInitialData|window\[["']ytInitialData["']\])\s*=\s*(\{[\s\S]*?\});\s*<\/script>/);
    if (!m) throw new Error("Couldn't find the playlist data on the page");
    return JSON.parse(m[1]);
  }

  async function fetchPlaylist(id, onProgress) {
    let out = [];
    let seen = new Set();
    let meta = null;
    let alert = "";
    const onPage = (json) => {
      if (!meta) meta = parseHeader(json);
      if (!alert) alert = alertText(json);
      const page = parsePage(json);
      for (const v of page.videos) {
        if (!seen.has(v.key)) {
          seen.add(v.key);
          out.push(v);
        }
      }
      onProgress && onProgress(out.length);
      return page.token;
    };
    // Try, in order, until one returns videos:
    //  1. with "show unavailable videos" (params "wgYCCAA="), so private/deleted ones are included
    //  2. without it (Liked videos and some accounts return an empty list for option 1)
    //  3. the playlist page's own initial data, then its continuations
    const attempts = [
      () => browseAll({ browseId: "VL" + id, params: "wgYCCAA%3D" }, onPage),
      () => browseAll({ browseId: "VL" + id }, onPage),
      async () => {
        let tok = onPage(await fetchInitialData(id));
        const used = new Set();
        while (tok && !used.has(tok) && !STOP.requested) {
          used.add(tok);
          tok = onPage(await innertube("browse", { continuation: tok }));
        }
      },
    ];
    let lastErr = null;
    for (const attempt of attempts) {
      if (STOP.requested) break;
      try {
        await attempt();
      } catch (e) {
        lastErr = e;
        console.warn("[Watch Later Manager] load attempt failed for " + id, e);
        if (out.length) throw e; // partway through a list: report it instead of silently starting over
      }
      if (out.length) break;
      seen = new Set();
    }
    if (!out.length && !STOP.requested) {
      console.warn("[Watch Later Manager] no videos found for playlist " + id + (alert ? " — YouTube says: " + alert : ""));
      if (alert) throw new Error("YouTube says: " + alert);
      if (lastErr) throw lastErr;
    }
    return { items: out, meta: meta || { title: "", description: "", privacy: "" }, partial: STOP.requested };
  }

  async function fetchPlaylists(sampleVideoId) {
    const map = new Map();
    let ownedKnown = false;
    try {
      // The "Save to playlist" list = every playlist you own and can edit.
      const j = await innertube("playlist/get_add_to_playlist", { videoIds: [sampleVideoId || "dQw4w9WgXcQ"], excludeWatchLater: false });
      for (const p of parsePlaylists(j)) map.set(p.id, Object.assign(p, { owned: true }));
      ownedKnown = map.size > 0;
    } catch (e) {
      console.warn("[Watch Later Manager] couldn't read your own playlists", e);
    }
    try {
      // The library feed adds video counts and playlists you saved from other channels.
      await browseAll({ browseId: "FEplaylist_aggregation" }, (j) => {
        for (const p of parsePlaylists(j)) {
          const cur = map.get(p.id);
          if (cur) {
            if (cur.count == null && p.count != null) cur.count = p.count;
            if (!cur.title && p.title) cur.title = p.title;
          } else map.set(p.id, Object.assign(p, { owned: ownedKnown ? false : null }));
        }
        return parsePage(j).token;
      });
    } catch (e) {
      console.warn("[Watch Later Manager] couldn't read the playlists feed", e);
    }
    // Watch Later is pinned separately; Liked videos and auto-mixes can't be edited this way.
    return [...map.values()].filter((p) => p.id !== "WL" && p.id !== "LL" && !p.id.startsWith("RD") && p.title);
  }

  function removeAction(v) {
    return v.setVideoId
      ? { action: "ACTION_REMOVE_VIDEO", setVideoId: v.setVideoId }
      : { action: "ACTION_REMOVE_VIDEO_BY_VIDEO_ID", removedVideoId: v.videoId };
  }
  const addAction = (v) => ({ action: "ACTION_ADD_VIDEO", addedVideoId: v.videoId });

  async function editPlaylist(playlistId, actions) {
    const res = await innertube("browse/edit_playlist", { playlistId, actions });
    if (res.status !== "STATUS_SUCCEEDED") throw new Error("YouTube did not confirm the change (" + (res.status || "no status") + ")");
    return res;
  }

  // Applies one action per item in batches; falls back to one-by-one for a batch that fails.
  // Stops cleanly between requests when STOP.requested is set.
  async function runBatched(playlistId, items, makeAction, onProgress) {
    const done = [];
    const failed = [];
    let stopped = false;
    outer: for (let i = 0; i < items.length; i += BATCH_SIZE) {
      if (STOP.requested) { stopped = true; break; }
      const chunk = items.slice(i, i + BATCH_SIZE);
      try {
        await editPlaylist(playlistId, chunk.map(makeAction));
        done.push(...chunk);
      } catch (e) {
        for (const v of chunk) {
          if (STOP.requested) { stopped = true; break outer; }
          try {
            await editPlaylist(playlistId, [makeAction(v)]);
            done.push(v);
          } catch (e2) {
            failed.push(v);
          }
          onProgress && onProgress(done.length + failed.length, items.length);
          await sleep(100);
        }
      }
      onProgress && onProgress(done.length + failed.length, items.length);
      if (i + BATCH_SIZE < items.length) await sleep(BATCH_DELAY_MS);
    }
    return { done, failed, stopped, skipped: items.length - done.length - failed.length };
  }

  // Liked videos aren't a normal playlist: "removing" = un-liking and "adding" = liking, one request per video.
  async function runPerVideo(items, fn, onProgress) {
    const done = [];
    const failed = [];
    let i = 0;
    const worker = async () => {
      while (i < items.length && !STOP.requested) {
        const v = items[i++];
        try {
          await fn(v);
          done.push(v);
        } catch (e) {
          failed.push(v);
        }
        onProgress && onProgress(done.length + failed.length, items.length);
        await sleep(120);
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, items.length) }, worker));
    const skipped = items.length - done.length - failed.length;
    return { done, failed, stopped: skipped > 0, skipped };
  }
  const setLike = (videoId, like) => innertube(like ? "like/like" : "like/removelike", { target: { videoId } });

  function removeFrom(playlistId, items, onProgress) {
    if (playlistId === "LL") return runPerVideo(items, (v) => setLike(v.videoId, false), onProgress);
    return runBatched(playlistId, items, removeAction, onProgress);
  }
  function addTo(playlistId, items, onProgress) {
    if (playlistId === "LL") return runPerVideo(items, (v) => setLike(v.videoId, true), onProgress);
    return runBatched(playlistId, items, addAction, onProgress);
  }

  async function createPlaylist(title, videoIds) {
    const res = await innertube("playlist/create", { title, privacyStatus: "PRIVATE", videoIds });
    if (!res.playlistId) throw new Error("YouTube didn't return the new playlist");
    return res.playlistId;
  }

  // ───────────────────────── UI helpers ─────────────────────────

  // Shared building blocks from the Glass UI kit
  const { h, download, plural, stamp } = GlassUI;
  const slug = (s) => (s || "playlist").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "playlist";
  const canReAdd = (v) => v.status === "available" || v.status === "unplayable";

  const STATUS_LABEL = {
    available: "",
    unplayable: "Unplayable",
    private: "Private",
    deleted: "Deleted",
    unavailable: "Unavailable",
  };
  const PRIVACY = { PUBLIC: ["🌐", "Public"], UNLISTED: ["🔗", "Unlisted"], PRIVATE: ["🔒", "Private"] };

  // ───────────────────────── State ─────────────────────────

  const WL_ENTRY = { id: "WL", title: "Watch Later", owned: true, special: true };
  const LL_ENTRY = { id: "LL", title: "Liked videos", owned: true, special: true, liked: true };
  const RM_ENTRY = { id: "__removed", title: "Recently removed", owned: false, special: true, removed: true };
  const isRM = () => S.pl === "__removed";

  const S = {
    // current playlist (swapped in/out by switchPlaylist)
    pl: "WL",
    items: [],
    loaded: false,
    selected: new Set(),
    lastRemoved: [],
    meta: null,
    // per-playlist stash
    plState: new Map(),
    playlists: [WL_ENTRY, LL_ENTRY],
    log: [], // removal history (kept 90 days)
    logLoaded: false,
    recreated: {}, // deleted playlist id -> id of the playlist re-created on restore
    fromPl: "", // "Recently removed" filter
    playlistsLoaded: false,
    playlistsLoading: false,
    // filters (kept when switching playlists, except channels)
    q: "",
    scope: "both",
    channels: new Set(),
    chanFilter: "",
    status: "all",
    dur: "any",
    sort: "order",
    shown: PAGE_SIZE,
    lastClicked: -1,
    busy: false,
    view: [],
  };

  const curPl = () => (isRM() ? RM_ENTRY : S.playlists.find((p) => p.id === S.pl) || { id: S.pl, title: "Playlist", owned: null });
  const isEditable = (p) => p.owned !== false && !p.removed;

  function stash() {
    if (isRM()) return;
    S.plState.set(S.pl, { items: S.items, loaded: S.loaded, selected: S.selected, lastRemoved: S.lastRemoved, meta: S.meta });
  }

  function invalidate(id) {
    if (id === S.pl) S.loaded = false;
    else if (S.plState.has(id)) S.plState.get(id).loaded = false;
  }

  function computeView() {
    const pq = parseQuery(S.q);
    const st = STATUS_GROUPS[S.status] || STATUS_GROUPS.all;
    let v = S.items.filter(
      (x) =>
        st(x) &&
        matchesDuration(x, S.dur) &&
        (!S.channels.size || S.channels.has(x.channel || "(no channel)")) &&
        matchesQuery(x, pq, S.scope) &&
        (!isRM() || !S.fromPl || x.playlistId === S.fromPl)
    );
    const cmp = {
      order: null,
      reverse: null,
      title: (a, b) => a.title.localeCompare(b.title),
      channel: (a, b) => a.channel.localeCompare(b.channel) || a.title.localeCompare(b.title),
      longest: (a, b) => (b.seconds ?? -1) - (a.seconds ?? -1),
      shortest: (a, b) => (a.seconds ?? 1e9) - (b.seconds ?? 1e9),
    }[S.sort];
    if (S.sort === "reverse") v = v.slice().reverse();
    else if (cmp) v = v.slice().sort(cmp);
    S.view = v;
    return v;
  }

  // ───────────────────────── UI ─────────────────────────

  let host, root, panel;
  const R = {}; // element refs

  // ── Storage: bridge.js (isolated world) → chrome.storage.local; localStorage only as a fallback ──
  const bridge = { n: 0, pending: new Map() };
  window.addEventListener("message", (e) => {
    if (e.source !== window || !e.data || e.data.__wlm !== "res") return;
    const p = bridge.pending.get(e.data.id);
    if (!p) return;
    clearTimeout(p.t);
    bridge.pending.delete(e.data.id);
    e.data.error ? p.rej(new Error(e.data.error)) : p.res(e.data.result);
  });
  function bridgeCall(op, key, value) {
    return new Promise((res, rej) => {
      const id = ++bridge.n + "-" + Math.random().toString(36).slice(2);
      const t = setTimeout(() => { bridge.pending.delete(id); rej(new Error("storage bridge timeout")); }, 3000);
      bridge.pending.set(id, { res, rej, t });
      window.postMessage({ __wlm: "req", id, op, key, value }, location.origin);
    });
  }
  async function storeGet(key) {
    try { return await bridgeCall("get", key); }
    catch (e) { try { return JSON.parse(localStorage.getItem(key)); } catch (e2) { return null; } }
  }
  async function storeSet(key, value) {
    try { await bridgeCall("set", key, value); }
    catch (e) { try { localStorage.setItem(key, JSON.stringify(value)); } catch (e2) { console.warn("[Watch Later Manager] couldn't save", key); } }
  }

  // ── Removal history ──
  const DAY = 86400000;
  const KEEP_DAYS = 90;
  const LOG_MAX = 20000;

  async function loadPrefs() {
    const [log, rec] = await Promise.all([storeGet("wlm:removed"), storeGet("wlm:recreated")]);
    S.log = Array.isArray(log) ? log : [];
    S.recreated = rec && typeof rec === "object" ? rec : {};
    pruneLog();
    S.logLoaded = true;
  }
  const prefsReady = loadPrefs();

  function pruneLog() {
    const cut = Date.now() - KEEP_DAYS * DAY;
    const before = S.log.length;
    S.log = S.log.filter((e) => e && e.videoId && e.removedAt > cut);
    if (S.log.length !== before) saveLog();
  }
  let saveT;
  function saveLog() {
    clearTimeout(saveT);
    saveT = setTimeout(() => storeSet("wlm:removed", S.log), 150);
  }

  // Records removed videos (only ones that can be added back). Returns videoId -> entry id.
  async function logRemoved(items, pl, extra) {
    await prefsReady; // never overwrite history that hasn't loaded yet
    const now = Date.now();
    const ids = new Map();
    for (const v of items) {
      if (!canReAdd(v)) continue;
      const e = Object.assign({
        id: now.toString(36) + "-" + Math.random().toString(36).slice(2, 9),
        videoId: v.videoId, title: v.title, channel: v.channel, lengthText: v.lengthText, seconds: v.seconds,
        playlistId: pl.id, playlistTitle: pl.title, removedAt: now,
      }, extra || {});
      S.log.push(e);
      ids.set(v.key, e.id);
    }
    if (S.log.length > LOG_MAX) S.log.splice(0, S.log.length - LOG_MAX);
    saveLog();
    return ids;
  }

  function forgetLog(ids) {
    S.log = S.log.filter((e) => !ids.has(e.id));
    saveLog();
  }

  function logItems() {
    return S.log.slice().reverse().map((e) => Object.assign({}, e, { key: e.id, status: "available", info: "", setVideoId: "" }));
  }

  function ago(ts) {
    const m = Math.round((Date.now() - ts) / 60000);
    if (m < 1) return "just now";
    if (m < 60) return m + " min ago";
    const hrs = Math.round(m / 60);
    if (hrs < 24) return hrs + (hrs === 1 ? " hour ago" : " hours ago");
    const d = Math.round(hrs / 24);
    return d + (d === 1 ? " day ago" : " days ago");
  }
  const daysLeft = (ts) => Math.max(0, Math.ceil((ts + KEEP_DAYS * DAY - Date.now()) / DAY));

  // Glass dropdown, menus and dialogs come from the kit.
  const gselect = GlassUI.select;
  const closeMenu = GlassUI.closeMenus;

  function ensureHost() {
    if (host && host.isConnected) return;
    host = h("div", { id: "wlm-host" });
    root = host.attachShadow({ mode: "open" });
    GlassUI.injectStyles(root);
    R.launchLbl = h("span", null, "Manage Watch Later");
    R.launch = h("button", { class: "launch", onclick: () => openPanel(), title: "Open Watch Later & Playlist Manager" },
      h("span", { class: "ico" }, "▶"), R.launchLbl);
    root.append(R.launch);
    document.documentElement.append(host);
  }

  const pageList = () => (location.pathname === "/playlist" ? new URLSearchParams(location.search).get("list") : null);
  const isManagerPage = () => !!pageList() || /^\/feed\/(playlists|library|you)\b/.test(location.pathname);

  function updateLauncher() {
    ensureHost();
    R.launch.style.display = isManagerPage() && !panel ? "" : "none";
    R.launchLbl.textContent = pageList() === "WL" || !pageList() ? (pageList() ? "Manage Watch Later" : "Manage playlists") : "Manage this playlist";
  }

  function setMsg(t, isErr) {
    if (!R.msg) return;
    R.msg.textContent = t || "";
    R.msg.className = "msg" + (isErr ? " err" : "");
  }

  // Big progress card (Glass UI kit). val == null hides it; max == null shows a sliding bar.
  function setProgress(val, max, label, danger) {
    const p = R.progObj;
    if (!p) return;
    if (val == null) return p.done();
    if (label != null) p.start(label, { max, danger });
    p.update(val, max);
  }

  function setBusy(b) {
    S.busy = b;
    if (b) STOP.requested = false;
    renderBar();
    renderHeader();
    renderPlaylists();
    if (R.reload) R.reload.disabled = b;
  }

  function openPanel() {
    ensureHost();
    if (panel) return;
    const pnl = h("div", { class: "panel" });
    const chip = (key, label) =>
      h("button", { class: "chip" + (S.status === key ? " on" : ""), "data-k": key, onclick: () => { S.status = key; S.shown = PAGE_SIZE; renderChips(); renderList(); } }, label);

    let t;
    R.search = h("input", {
      type: "search",
      placeholder: "Search titles or topics…", title: "Separate words with commas to match any of them (rust, python). Put - in front to exclude (-shorts).",
      value: S.q,
      oninput: (e) => {
        clearTimeout(t);
        t = setTimeout(() => { S.q = e.target.value; S.shown = PAGE_SIZE; renderList(); }, 150);
      },
    });
    R.chips = h("div", { class: "chips" },
      chip("all", "All"), chip("available", "Available"), chip("gone", "Private / deleted / unavailable"),
      chip("private", "Private"), chip("deleted", "Deleted"));

    const sel = (opts, cur, on) => gselect(opts, cur, on);

    R.pls = h("div", { class: "list2" });
    R.plCount = h("span");
    R.chanFilter = h("input", { type: "search", placeholder: "Filter channels…", oninput: (e) => { S.chanFilter = e.target.value.toLowerCase(); renderChannels(); } });
    R.chans = h("div", { class: "chans" });
    R.chanCount = h("span");
    R.list = h("div", { class: "list" });
    R.info = h("span", { class: "info" });
    R.bar = h("div", { class: "bar" });
    R.msg = h("span", { class: "msg" });
    R.progObj = GlassUI.progress({ stoppingText: "Stopping after the current request…", onStop: () => { if (S.busy) STOP.requested = true; } });
    R.prog = R.progObj.el;
    R.title = h("h1");
    R.ver = GlassUI.versionBadge(VERSION);
    // Update bar: Firefox has downloaded a new version from GitHub (background.js sets wlm:pendingUpdate).
    R.updVer = h("b");
    R.updBtn = h("button", { class: "primary", onclick: () => {
      R.updBtn.disabled = true; R.updBtn.textContent = "Installing…";
      bridgeCall("installUpdate", "wlm:update").catch(() => {}); // YouTube reloads with the new version
    } }, "Install update");
    R.upd = h("div", { class: "wlm-update", role: "status", hidden: true },
      h("style", null, ".wlm-update{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin:0 22px 12px;padding:10px 14px;border-radius:16px;border:1px solid rgba(52,211,153,.45);background:var(--glass)}.wlm-update[hidden]{display:none}.wlm-update b{color:#16a34a}.panel.dark .wlm-update b{color:#34d399}.wlm-update .acts{display:inline-flex;gap:8px}"),
      h("span", null, "🎉 Watch Later Manager ", R.updVer, " is ready to install."),
      h("span", { class: "acts" },
        h("button", { onclick: () => { R.upd.hidden = true; sessionStorage.setItem("wlm-upd-later-" + R.updVer.textContent, "1"); } }, "Later"),
        R.updBtn));
    storeGet("wlm:pendingUpdate").then((v) => {
      if (!v || v === VERSION) return;
      R.updVer.textContent = v === "new" ? "" : v;
      R.upd.hidden = !!sessionStorage.getItem("wlm-upd-later-" + R.updVer.textContent);
    }).catch(() => {});
    R.theme = GlassUI.themeSwitch(pnl, { key: "wlm:theme", storage: { get: storeGet, set: storeSet } });
    R.fromWrap = h("span", { style: "display:contents" });
    R.priv = h("span", { class: "priv" });
    R.count = h("span", { class: "count" });
    R.reload = h("button", { onclick: () => load(), title: "Fetch this playlist again from YouTube" }, "Reload");
    R.settings = h("button", { onclick: openSettings, title: "Rename, change privacy or delete this playlist" }, "⚙ Settings");
    R.openYT = h("a", { target: "_blank", rel: "noopener", style: "display:contents;color:inherit" }, h("button", { title: "Open this playlist on YouTube" }, "↗"));

    panel = h("div", { class: "overlay", onclick: (e) => { if (e.target === panel) closePanel(); } }, pnl);
    pnl.append(
        h("header", null,
          R.title, R.ver, R.priv, R.count, h("span", { class: "sp" }),
          R.theme, R.settings, R.reload,
          h("button", { onclick: () => download(`${slug(curPl().title)}-${stamp()}.csv`, toCSV(S.items), "text/csv"), title: "Download this whole playlist as CSV" }, "Export all"),
          R.openYT,
          h("button", { class: "icon", onclick: closePanel, title: "Close (Esc)" }, "✕")),
        R.upd,
        R.prog,
        h("div", { class: "body" },
          h("aside", { class: "pls" },
            h("div", { class: "head" },
              h("div", { class: "row" }, h("span", null, "Playlists ", R.plCount),
                h("button", { class: "link", onclick: () => loadPlaylists(true), title: "Refresh the list of playlists" }, "Refresh"))),
            R.pls),
          h("aside", null,
            h("div", { class: "head" },
              h("div", { class: "row" }, h("span", null, "Channels ", R.chanCount),
                h("button", { class: "link", onclick: () => { S.channels.clear(); S.shown = PAGE_SIZE; renderChannels(); renderList(); } }, "Clear")),
              R.chanFilter),
            R.chans),
          h("main", null,
            h("div", { class: "filters" },
              R.search,
              sel([["both", "Title & channel"], ["title", "Title only"]], S.scope, (v) => { S.scope = v; renderList(); }),
              sel([["any", "Any length"], ["short", "Under 4 min"], ["medium", "4–20 min"], ["long", "Over 20 min"], ["vlong", "Over 1 hour"], ["unknown", "Unknown length"]], S.dur, (v) => { S.dur = v; S.shown = PAGE_SIZE; renderList(); }),
              sel([["order", "Playlist order"], ["reverse", "Reverse order"], ["title", "Title A–Z"], ["channel", "Channel A–Z"], ["longest", "Longest first"], ["shortest", "Shortest first"]], S.sort, (v) => { S.sort = v; renderList(); }),
              R.chips, R.fromWrap),
            R.bar,
            R.list)),
        h("footer", null, R.msg));

    GlassUI.isolateKeys(pnl); // keep YouTube's keyboard shortcuts out while typing
    root.append(panel);
    document.addEventListener("keydown", onEsc, true);
    updateLauncher();

    // Opened from a specific playlist page? Start there.
    const lp = pageList();
    if (lp && lp !== S.pl && !S.busy) {
      if (!S.playlists.some((p) => p.id === lp)) S.playlists.push({ id: lp, title: (document.title || "Playlist").replace(/ - YouTube$/, ""), owned: null });
      switchPlaylist(lp);
    } else if (!S.loaded) load();
    else renderAll();
    if (!S.playlistsLoaded) loadPlaylists();
    else renderPlaylists();
    prefsReady.then(() => { renderPlaylists(); if (isRM()) load(); });
  }

  function onEsc(e) {
    if (e.key !== "Escape" || !panel) return;
    if (GlassUI.handleEscape(panel.firstChild)) return; // closes a menu or the top dialog first
    closePanel();
  }

  function closePanel() {
    if (S.busy) {
      setMsg("Something is still running. Use Stop first if you want to close.", true);
      return;
    }
    closeMenu();
    panel && panel.remove();
    panel = null;
    document.removeEventListener("keydown", onEsc, true);
    updateLauncher();
  }

  // ── Playlists column ──

  async function loadPlaylists(force) {
    if (S.playlistsLoading || (S.playlistsLoaded && !force)) return;
    S.playlistsLoading = true;
    renderPlaylists();
    try {
      const sample = (S.pl === "WL" ? S.items : (S.plState.get("WL") || { items: [] }).items).find(canReAdd);
      const list = await fetchPlaylists(sample && sample.videoId);
      const extra = S.playlists.filter((p) => !p.special && !list.some((q) => q.id === p.id) && p.id === S.pl); // keep the open one
      S.playlists = [WL_ENTRY, LL_ENTRY, ...list, ...extra];
      S.playlistsLoaded = true;
    } catch (e) {
      console.error("[Watch Later Manager]", e);
      setMsg("Couldn't load your playlists: " + e.message, true);
    } finally {
      S.playlistsLoading = false;
      renderPlaylists();
      renderHeader();
    }
  }

  function plCount(p) {
    if (p.removed) return S.logLoaded ? S.log.length : null;
    if (p.id === S.pl && S.loaded) return S.items.length;
    const st = S.plState.get(p.id);
    if (st && st.loaded) return st.items.length;
    return p.count;
  }

  function renderPlaylists() {
    if (!panel) return;
    const item = (p, icon) => {
      const ic = icon || (p.owned === false ? "★" : (PRIVACY[p.privacy] || ["▤"])[0]);
      const n = plCount(p);
      return h("div", {
        class: "pl" + (p.id === S.pl ? " on" : "") + (S.busy && p.id !== S.pl ? " dis" : "") + (p.removed ? " rm" : ""),
        title: p.removed ? `Videos you removed with this extension in the last ${KEEP_DAYS} days` : p.title + (p.owned === false ? " (saved from another channel)" : ""),
        onclick: () => switchPlaylist(p.id),
      }, h("span", { class: "ic" }, ic), h("span", { class: "nm" }, p.title), n != null ? h("span", { class: "n" }, n.toLocaleString()) : null);
    };
    const mine = S.playlists.filter((p) => !p.special && p.owned !== false).sort((a, b) => a.title.localeCompare(b.title));
    const saved = S.playlists.filter((p) => !p.special && p.owned === false).sort((a, b) => a.title.localeCompare(b.title));
    R.plCount.textContent = S.playlistsLoaded ? `(${(mine.length + saved.length + 2).toLocaleString()})` : "";
    R.pls.replaceChildren(...[
      h("div", { class: "sec" }, "Library"),
      item(WL_ENTRY, "⏱"),
      item(LL_ENTRY, "♥"),
      mine.length ? h("div", { class: "sec" }, "Your playlists") : null,
      ...mine.map((p) => item(p)),
      saved.length ? h("div", { class: "sec" }, "Saved from others") : null,
      ...saved.map((p) => item(p)),
      S.playlistsLoading ? h("div", { class: "note" }, "Loading playlists…") : null,
      S.playlistsLoaded && !mine.length && !saved.length ? h("div", { class: "note" }, "No other playlists found.") : null,
      h("div", { class: "sec" }, "History"),
      item(RM_ENTRY, "↺"),
    ].filter(Boolean));
  }

  function switchPlaylist(id) {
    if (S.busy || id === S.pl) return;
    stash();
    S.pl = id;
    Object.assign(S, (id !== "__removed" && S.plState.get(id)) || { items: [], loaded: false, selected: new Set(), lastRemoved: [], meta: null });
    S.channels.clear();
    S.fromPl = "";
    S.shown = PAGE_SIZE;
    S.lastClicked = -1;
    setMsg("");
    renderPlaylists();
    if (!S.loaded) load();
    else renderAll();
  }

  function renderHeader() {
    if (!panel) return;
    const p = curPl();
    R.title.textContent = p.title || (S.meta && S.meta.title) || "Playlist";
    R.title.title = R.title.textContent;
    const priv = PRIVACY[(S.meta && S.meta.privacy) || p.privacy];
    R.priv.textContent = p.removed ? `Kept for ${KEEP_DAYS} days` : p.owned === false ? "★ Saved" : priv ? priv.join(" ") : "";
    R.count.textContent = S.loaded ? plural(S.items.length, "video") : "…";
    R.settings.disabled = S.busy || p.special;
    R.settings.style.display = p.special ? "none" : "";
    R.openYT.style.display = p.removed ? "none" : "contents";
    R.openYT.href = "https://www.youtube.com/playlist?list=" + encodeURIComponent(S.pl);
    R.reload.title = p.removed ? "Refresh the history" : "Fetch this playlist again from YouTube";
  }

  async function load() {
    if (S.busy) return;
    if (isRM()) {
      await prefsReady;
      pruneLog();
      S.items = logItems();
      S.loaded = true;
      const keys = new Set(S.items.map((v) => v.key));
      for (const k of [...S.selected]) if (!keys.has(k)) S.selected.delete(k);
      setMsg(S.items.length ? `${plural(S.items.length, "removed video")} from the last ${KEEP_DAYS} days. Restore puts each one back into the playlist it came from.` : "");
      renderAll();
      return;
    }
    const id = S.pl;
    const title = curPl().title;
    setBusy(true);
    setMsg("");
    setProgress(0, null, `Loading “${title}”…`);
    try {
      const res = await fetchPlaylist(id, (n) => setProgress(n, null));
      if (S.pl !== id) return; // switched away (shouldn't happen while busy)
      S.items = res.items;
      S.meta = res.meta;
      S.loaded = true;
      const p = curPl();
      if (!p.title && res.meta.title) p.title = res.meta.title;
      if (res.meta.privacy) p.privacy = res.meta.privacy;
      const keys = new Set(S.items.map((v) => v.key));
      for (const k of [...S.selected]) if (!keys.has(k)) S.selected.delete(k);
      const gone = S.items.filter((v) => v.status !== "available").length;
      if (res.partial) setMsg(`Stopped early — showing the first ${plural(S.items.length, "video")}. Click Reload for the full list.`, true);
      else setMsg(`Loaded ${plural(S.items.length, "video")}${gone ? ` (${gone.toLocaleString()} private/deleted/unavailable)` : ""}.`);
    } catch (e) {
      console.error("[Watch Later Manager]", e);
      setMsg("Couldn't load the playlist: " + e.message, true);
    } finally {
      setProgress(null);
      setBusy(false);
      renderAll();
    }
  }

  function renderAll() {
    if (!panel) return;
    renderHeader();
    renderPlaylists();
    renderChips();
    renderChannels();
    renderList();
  }

  function renderChips() {
    for (const b of R.chips.children) b.classList.toggle("on", b.getAttribute("data-k") === S.status);
    R.chips.style.display = isRM() ? "none" : "";
    if (isRM()) {
      const pls = new Map();
      for (const e of S.log) if (!pls.has(e.playlistId)) pls.set(e.playlistId, e.playlistTitle + (e.playlistDeleted ? " (deleted)" : ""));
      R.fromWrap.replaceChildren(gselect([["", "From any playlist"], ...[...pls.entries()].sort((a, b) => a[1].localeCompare(b[1]))], S.fromPl,
        (v) => { S.fromPl = v; S.shown = PAGE_SIZE; renderList(); }));
    } else R.fromWrap.replaceChildren();
  }

  function renderChannels() {
    const counts = new Map();
    for (const v of S.items) {
      const c = v.channel || "(no channel)";
      counts.set(c, (counts.get(c) || 0) + 1);
    }
    const list = [...counts.entries()]
      .filter(([c]) => !S.chanFilter || c.toLowerCase().includes(S.chanFilter))
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    R.chanCount.textContent = `(${counts.size.toLocaleString()})`;
    R.chans.replaceChildren(
      ...list.map(([c, n]) =>
        h("label", { class: "chan", title: c },
          h("input", { type: "checkbox", checked: S.channels.has(c), onchange: (e) => {
            if (e.target.checked) S.channels.add(c); else S.channels.delete(c);
            S.shown = PAGE_SIZE;
            renderList();
          } }),
          h("span", { class: "name" }, c),
          h("span", { class: "n" }, n.toLocaleString())))
    );
  }

  function renderBar() {
    if (!panel) return;
    const view = S.view;
    const selInView = view.filter((v) => S.selected.has(v.key)).length;
    const nSel = S.selected.size;
    const p = curPl();
    const editable = isEditable(p);
    R.info.textContent =
      `${view.length.toLocaleString()} ${view.length === 1 ? "match" : "matches"}` + (nSel ? ` · ${nSel.toLocaleString()} selected` + (selInView !== nSel ? ` (${selInView.toLocaleString()} visible)` : "") : "");
    const selAll = h("button", { disabled: S.busy || !view.length, onclick: () => { view.forEach((v) => S.selected.add(v.key)); renderList(true); } }, `Select all (${view.length.toLocaleString()})`);
    const clear = h("button", { disabled: S.busy || !nSel, onclick: () => { S.selected.clear(); renderList(true); } }, "Clear");
    const exp = h("button", { disabled: !nSel, onclick: () => download(`${slug(p.title)}-selected-${stamp()}.csv`, toCSV(S.items.filter((v) => S.selected.has(v.key))), "text/csv"), title: "Download the selected videos as CSV" }, "Export");
    if (p.removed) {
      R.bar.replaceChildren(selAll, clear, R.info, h("span", { class: "sp" }), exp,
        h("button", { disabled: S.busy || !nSel, onclick: confirmForget, title: "Delete these entries from the history without restoring them" }, `Forget ${nSel.toLocaleString()}`),
        h("button", { class: "primary", disabled: S.busy || !nSel, onclick: doRestore, title: "Put the selected videos back into the playlists they were removed from" }, `↺ Restore ${nSel.toLocaleString()}`));
      return;
    }
    const dupes = p.liked ? [] : findDuplicates(S.items);
    R.bar.replaceChildren(...[
      selAll, clear,
      dupes.length && editable
        ? h("button", { disabled: S.busy, title: "Select every repeat of a video (keeps the first copy)", onclick: () => { dupes.forEach((v) => S.selected.add(v.key)); renderList(true); } }, `Duplicates (${dupes.length.toLocaleString()})`)
        : null,
      R.info,
      h("span", { class: "sp" }),
      S.lastRemoved.length
        ? h("button", { disabled: S.busy, onclick: undoLast, title: "Put the videos from the last removal back (playlist order will not be restored)" },
            `Undo (${S.lastRemoved.filter(canReAdd).length.toLocaleString()})`)
        : null,
      exp,
      h("button", { disabled: S.busy || !nSel, onclick: openMoveCopy, title: "Copy or move the selected videos into another playlist" }, "Move / copy"),
      editable ? h("button", { class: "danger", disabled: S.busy || !nSel, onclick: confirmRemove }, `${p.liked ? "Unlike" : "Remove"} ${nSel.toLocaleString()}`) : null,
    ].filter(Boolean));
  }

  function fmtMeta(v) {
    if (v.removedAt) {
      const left = daysLeft(v.removedAt);
      return [v.channel, `from “${v.playlistTitle}”${v.playlistDeleted ? " (deleted playlist)" : ""}`, `removed ${ago(v.removedAt)}`, `${left} day${left === 1 ? "" : "s"} left`].filter(Boolean).join(" · ");
    }
    return [v.channel, v.info].filter(Boolean).join(" · ");
  }

  function renderRow(v, idx) {
    const sel = S.selected.has(v.key);
    const cb = h("input", { type: "checkbox", checked: sel });
    cb.addEventListener("click", (e) => {
      const on = cb.checked;
      if (e.shiftKey && S.lastClicked >= 0) {
        const [a, b] = [Math.min(S.lastClicked, idx), Math.max(S.lastClicked, idx)];
        for (let i = a; i <= b; i++) on ? S.selected.add(S.view[i].key) : S.selected.delete(S.view[i].key);
        S.lastClicked = idx;
        renderList(true);
        return;
      }
      on ? S.selected.add(v.key) : S.selected.delete(v.key);
      S.lastClicked = idx;
      row.classList.toggle("sel", on);
      renderBar();
    });
    const url = "https://www.youtube.com/watch?v=" + v.videoId + (isRM() ? "" : "&list=" + encodeURIComponent(S.pl));
    const thumb = canReAdd(v)
      ? h("img", { src: `https://i.ytimg.com/vi/${v.videoId}/mqdefault.jpg`, loading: "lazy", alt: "" })
      : h("div", { class: "noimg" });
    const row = h("div", { class: "row" + (sel ? " sel" : "") },
      cb,
      h("a", { href: url, target: "_blank", rel: "noopener" }, thumb),
      h("div", { style: "min-width:0" },
        h("div", { class: "t" },
          STATUS_LABEL[v.status] ? h("span", { class: "badge" }, STATUS_LABEL[v.status]) : null,
          h("a", { href: url, target: "_blank", rel: "noopener", title: v.title }, v.title)),
        h("div", { class: "m" }, fmtMeta(v))),
      h("div", { class: "d" }, v.lengthText));
    return row;
  }

  function renderList(keepScroll) {
    if (!panel) return;
    const top = R.list.scrollTop;
    const view = computeView();
    if (!keepScroll) S.lastClicked = -1;
    const rows = view.slice(0, S.shown).map(renderRow);
    if (!view.length) rows.push(h("div", { class: "empty" }, S.loaded ? (S.items.length ? "No videos match these filters." : isRM() ? `Nothing removed in the last ${KEEP_DAYS} days.` : "This playlist is empty.") : "Loading…"));
    if (view.length > S.shown)
      rows.push(h("button", { class: "more", onclick: () => { S.shown += PAGE_SIZE; renderList(true); } },
        `Show more (${(view.length - S.shown).toLocaleString()} not shown — "Select all" still includes them)`));
    R.list.replaceChildren(...rows);
    R.list.scrollTop = keepScroll ? top : 0;
    renderBar();
  }

  const modal = (title, body, actions) => GlassUI.modal(panel.firstChild, title, body, actions);

  function stoppedNote(r, verb) {
    return r.stopped ? ` Stopped by you — ${plural(r.skipped, "video")} not ${verb}.` : "";
  }

  // ── Remove ──

  function confirmRemove() {
    const items = S.items.filter((v) => S.selected.has(v.key));
    if (!items.length) return;
    const byChan = new Map();
    for (const v of items) {
      const c = canReAdd(v) ? v.channel : "Private / deleted / unavailable";
      byChan.set(c, (byChan.get(c) || 0) + 1);
    }
    const top = [...byChan.entries()].sort((a, b) => b[1] - a[1]);
    const backup = h("input", { type: "checkbox", checked: true });
    const liked = curPl().liked;
    const gone = items.length - items.filter(canReAdd).length;
    const m = modal(liked ? `Unlike ${plural(items.length, "video")}?` : `Remove ${plural(items.length, "video")} from “${curPl().title}”?`,
      h("div", null,
        h("p", null, `They'll be listed in Recently removed for ${KEEP_DAYS} days, where you can restore them.` +
          (gone ? ` (${plural(gone, "private/deleted video")} can't be re-added, so ${gone === 1 ? "it isn't" : "they aren't"} kept.)` : "")),
        h("div", null, "Breakdown:"),
        h("ul", null, top.slice(0, 8).map(([c, n]) => h("li", null, `${c}: ${n.toLocaleString()}`)),
          top.length > 8 ? h("li", null, `…and ${plural(top.length - 8, "more channel")}`) : null),
        h("label", { class: "inline" }, backup, "Download a CSV backup of these videos first")),
      [
        h("button", { onclick: () => m.remove() }, "Cancel"),
        h("button", { class: "danger", onclick: () => { m.remove(); doRemove(items, backup.checked); } }, liked ? "Unlike" : "Remove"),
      ]);
  }

  async function doRemove(items, backup) {
    if (S.busy) return;
    const pl = curPl();
    const verb = pl.liked ? "Unliking" : "Removing";
    if (backup) download(`${slug(pl.title)}-removed-${stamp()}.csv`, toCSV(items), "text/csv");
    setBusy(true);
    setProgress(0, items.length, `${verb} ${plural(items.length, "video")}…`, true);
    setMsg("You can press Stop at any time. Anything already removed can be restored from Recently removed.");
    try {
      const r = await removeFrom(pl.id, items, (n, total) => setProgress(n, total));
      const doneKeys = new Set(r.done.map((v) => v.key));
      S.items = S.items.filter((v) => !doneKeys.has(v.key));
      r.done.forEach((v) => S.selected.delete(v.key));
      const ids = await logRemoved(r.done, pl);
      S.lastRemoved = r.done.map((v) => Object.assign({}, v, { _logId: ids.get(v.key) }));
      setMsg(`${pl.liked ? "Unliked" : "Removed"} ${plural(r.done.length, "video")}.` + stoppedNote(r, pl.liked ? "unliked" : "removed") +
        (r.failed.length ? ` ${r.failed.length.toLocaleString()} failed and are still selected.` : "") +
        (ids.size ? ` Restorable from Recently removed for ${KEEP_DAYS} days.` : ""), r.failed.length > 0);
    } catch (e) {
      console.error("[Watch Later Manager]", e);
      setMsg("Removal stopped: " + e.message + " — click Reload to see the current state.", true);
    } finally {
      setProgress(null);
      setBusy(false);
      renderAll();
    }
  }

  async function undoLast() {
    const items = S.lastRemoved.filter(canReAdd);
    if (!items.length || S.busy) return;
    setBusy(true);
    setProgress(0, items.length, `Putting ${plural(items.length, "video")} back…`);
    try {
      const r = await addTo(S.pl, items, (n, total) => setProgress(n, total));
      forgetLog(new Set(r.done.map((v) => v._logId).filter(Boolean)));
      S.lastRemoved = [];
      setMsg(`Put ${plural(r.done.length, "video")} back.` + stoppedNote(r, "put back") + (r.failed.length ? ` ${r.failed.length.toLocaleString()} failed.` : ""), r.failed.length > 0);
    } catch (e) {
      setMsg("Undo failed: " + e.message, true);
    } finally {
      setProgress(null);
      setBusy(false);
    }
    load();
  }

  // ── Recently removed: restore / forget ──

  async function doRestore() {
    if (S.busy) return;
    const entries = S.items.filter((v) => S.selected.has(v.key));
    if (!entries.length) return;
    setBusy(true);
    setProgress(0, entries.length, `Restoring ${plural(entries.length, "video")}…`);
    const restored = new Set();
    const created = [];
    let failed = 0;
    let doneN = 0;
    try {
      if (!S.playlistsLoaded) await loadPlaylists();
      const groups = new Map();
      for (const e of entries) {
        if (!groups.has(e.playlistId)) groups.set(e.playlistId, []);
        groups.get(e.playlistId).push(e);
      }
      for (const [plId, list] of groups) {
        if (STOP.requested) break;
        const exists = plId === "WL" || plId === "LL" || S.playlists.some((p) => p.id === plId);
        let target = exists ? plId : S.recreated[plId] || plId;
        let rest = list;
        if (!exists && !S.recreated[plId] && list[0].playlistDeleted && S.playlistsLoaded) {
          // The playlist itself was deleted: re-create it (private) with these videos.
          const first = list.slice(0, BATCH_SIZE);
          target = await createPlaylist(list[0].playlistTitle || "Restored playlist", first.map((e) => e.videoId));
          S.recreated[plId] = target;
          storeSet("wlm:recreated", S.recreated);
          S.playlists.push({ id: target, title: list[0].playlistTitle || "Restored playlist", owned: true, privacy: "PRIVATE" });
          created.push(list[0].playlistTitle);
          first.forEach((e) => restored.add(e.id));
          doneN += first.length;
          setProgress(doneN, entries.length);
          rest = list.slice(BATCH_SIZE);
        }
        if (rest.length) {
          const base = doneN;
          const r = await addTo(target, rest, (n) => setProgress(base + n, entries.length));
          r.done.forEach((e) => restored.add(e.id));
          failed += r.failed.length;
          doneN = base + r.done.length + r.failed.length;
        }
        invalidate(target);
        const tp = S.playlists.find((p) => p.id === target);
        if (tp) tp.count = null;
      }
      setMsg(`Restored ${plural(restored.size, "video")}.` + (created.length ? ` Re-created ${created.map((t) => `“${t}”`).join(", ")} as private.` : "") +
        (STOP.requested && restored.size + failed < entries.length ? ` Stopped by you — ${plural(entries.length - restored.size - failed, "video")} not restored.` : "") +
        (failed ? ` ${failed.toLocaleString()} failed (the video may be gone, or the playlist no longer exists) and are still listed.` : ""), failed > 0);
    } catch (e) {
      console.error("[Watch Later Manager]", e);
      setMsg("Restore stopped: " + e.message, true);
    } finally {
      forgetLog(restored);
      S.items = logItems();
      restored.forEach((id) => S.selected.delete(id));
      setProgress(null);
      setBusy(false);
      renderAll();
    }
  }

  function confirmForget() {
    const ids = new Set(S.items.filter((v) => S.selected.has(v.key)).map((v) => v.id));
    if (!ids.size) return;
    const m = modal(`Forget ${plural(ids.size, "video")}?`,
      h("p", null, "They'll be removed from this history and can't be restored from here afterwards. Nothing changes on YouTube."),
      [
        h("button", { onclick: () => m.remove() }, "Cancel"),
        h("button", { class: "danger", onclick: () => { m.remove(); forgetLog(ids); ids.forEach((id) => S.selected.delete(id)); S.items = logItems(); renderAll(); setMsg(`Forgot ${plural(ids.size, "entry")}.`.replace("entrys", "entries")); } }, "Forget"),
      ]);
  }

  // ── Move / copy ──

  function openMoveCopy() {
    const items = S.items.filter((v) => S.selected.has(v.key));
    const usable = items.filter(canReAdd);
    const targets = S.playlists.filter((p) => p.id !== S.pl && isEditable(p));
    if (!targets.length) {
      const m = modal("No other playlists", h("p", null, S.playlistsLoaded ? "You don't have another playlist to copy into." : "Your playlists are still loading — try again in a moment."),
        [h("button", { onclick: () => m.remove() }, "OK")]);
      return;
    }
    const target = gselect(targets.map((p) => [p.id, (p.id === "WL" ? "⏱ " : p.id === "LL" ? "♥ " : "") + p.title]), targets[0].id);
    const mv = h("input", { type: "radio", name: "mc", checked: isEditable(curPl()), disabled: !isEditable(curPl()) });
    const cp = h("input", { type: "radio", name: "mc", checked: !isEditable(curPl()) });
    const skipped = items.length - usable.length;
    const m = modal(`Move or copy ${plural(usable.length, "video")}`,
      h("div", null,
        h("label", { class: "field" }, h("span", null, "Into playlist"), target),
        h("label", { class: "radio" }, cp, "Copy (keep them here too)"),
        h("label", { class: "radio" }, mv, "Move (remove them from this playlist after copying)"),
        skipped ? h("p", null, `${plural(skipped, "private/deleted/unavailable video")} will be skipped — they can't be added to another playlist.`) : null),
      [
        h("button", { onclick: () => m.remove() }, "Cancel"),
        h("button", { class: "danger", disabled: !usable.length, onclick: () => { m.remove(); doMoveCopy(usable, target.val(), mv.checked); } }, "Go"),
      ]);
  }

  async function doMoveCopy(items, targetId, move) {
    if (S.busy) return;
    const tgt = S.playlists.find((p) => p.id === targetId) || { title: "playlist" };
    setBusy(true);
    setProgress(0, items.length, `Copying ${plural(items.length, "video")} to “${tgt.title}”…`);
    try {
      const r = await addTo(targetId, items, (n, total) => setProgress(n, total));
      invalidate(targetId);
      const tgtState = S.plState.get(targetId);
      if (tgtState) tgtState.loaded = false;
      tgt.count = null;
      let msg = `Copied ${plural(r.done.length, "video")} to “${tgt.title}”.` + stoppedNote(r, "copied") + (r.failed.length ? ` ${r.failed.length.toLocaleString()} failed.` : "");
      if (move && r.done.length && !STOP.requested) {
        setProgress(0, r.done.length, `Removing ${plural(r.done.length, "video")} from “${curPl().title}”…`, true);
        const r2 = await removeFrom(S.pl, r.done, (n, total) => setProgress(n, total));
        const doneKeys = new Set(r2.done.map((v) => v.key));
        S.items = S.items.filter((v) => !doneKeys.has(v.key));
        r2.done.forEach((v) => S.selected.delete(v.key));
        msg = `Moved ${plural(r2.done.length, "video")} to “${tgt.title}”.` + stoppedNote(r2, "removed from here (they were still copied)") + (r2.failed.length || r.failed.length ? ` ${(r.failed.length + r2.failed.length).toLocaleString()} failed.` : "");
      } else if (move && STOP.requested) {
        msg += " Nothing was removed from this playlist.";
      }
      setMsg(msg, r.failed.length > 0);
    } catch (e) {
      console.error("[Watch Later Manager]", e);
      setMsg("Move/copy stopped: " + e.message, true);
    } finally {
      setProgress(null);
      setBusy(false);
      renderAll();
    }
  }

  // ── Playlist settings ──

  function openSettings() {
    const p = curPl();
    if (p.special || S.busy) return;
    if (p.owned === false) {
      const m = modal(`“${p.title}”`,
        h("div", null, h("p", null, "This playlist belongs to another channel, so you can't edit it. You can remove it from your library; the playlist itself isn't affected.")),
        [
          h("button", { onclick: () => m.remove() }, "Cancel"),
          h("button", { class: "danger", onclick: () => { m.remove(); removeFromLibrary(p); } }, "Remove from library"),
        ]);
      return;
    }
    const meta = S.meta || {};
    const dirty = new Set();
    const name = h("input", { type: "text", value: p.title, maxLength: 150, oninput: () => dirty.add("name") });
    const desc = h("textarea", { value: meta.description || "", maxLength: 5000, oninput: () => dirty.add("desc") });
    const curPriv = meta.privacy || p.privacy || "";
    const priv = gselect([...(!curPriv ? [["", "(unchanged)"]] : []), ...["PRIVATE", "UNLISTED", "PUBLIC"].map((k) => [k, PRIVACY[k].join(" ")])],
      curPriv, () => dirty.add("priv"));
    const m = modal("Playlist settings",
      h("div", null,
        h("label", { class: "field" }, h("span", null, "Name"), name),
        h("label", { class: "field" }, h("span", null, "Description"), desc),
        !meta.description ? h("p", null, "YouTube didn't send the current description, so this box may be blank even if the playlist has one. It's only changed if you type in it.") : null,
        h("label", { class: "field" }, h("span", null, "Visibility"), priv),
        h("div", { class: "danger-zone" },
          h("div", null, "Delete the playlist itself. The videos aren't affected."),
          h("button", { class: "danger", onclick: () => { m.remove(); confirmDelete(p); } }, "Delete playlist…"))),
      [
        h("button", { onclick: () => m.remove() }, "Cancel"),
        h("button", { class: "danger", onclick: async (e) => {
          const actions = [];
          if (dirty.has("name") && name.value.trim() && name.value.trim() !== p.title) actions.push({ action: "ACTION_SET_PLAYLIST_NAME", playlistName: name.value.trim() });
          if (dirty.has("desc")) actions.push({ action: "ACTION_SET_PLAYLIST_DESCRIPTION", playlistDescription: desc.value });
          if (dirty.has("priv") && priv.val() && priv.val() !== curPriv) actions.push({ action: "ACTION_SET_PLAYLIST_PRIVACY", playlistPrivacy: priv.val() });
          if (!actions.length) { m.remove(); return; }
          e.target.disabled = true;
          e.target.textContent = "Saving…";
          try {
            await editPlaylist(p.id, actions);
            if (dirty.has("name") && name.value.trim()) p.title = name.value.trim();
            if (dirty.has("priv") && priv.val()) { p.privacy = priv.val(); if (S.meta) S.meta.privacy = priv.val(); }
            if (dirty.has("desc") && S.meta) S.meta.description = desc.value;
            m.remove();
            setMsg("Playlist settings saved.");
            renderHeader();
            renderPlaylists();
          } catch (err) {
            e.target.disabled = false;
            e.target.textContent = "Save";
            setMsg("Couldn't save settings: " + err.message, true);
          }
        } }, "Save"),
      ]);
  }

  function confirmDelete(p) {
    const backup = h("input", { type: "checkbox", checked: S.items.length > 0 });
    const m = modal(`Delete “${p.title}”?`,
      h("div", null,
        h("p", null, `This permanently deletes the playlist${S.loaded ? ` and its list of ${plural(S.items.length, "video")}` : ""}. It can't be undone. The videos themselves aren't deleted.`),
        S.items.length ? h("label", { class: "inline" }, backup, "Download a CSV of its videos first") : null),
      [
        h("button", { onclick: () => m.remove() }, "Cancel"),
        h("button", { class: "danger", onclick: () => { m.remove(); doDelete(p, backup.checked); } }, "Delete playlist"),
      ]);
  }

  function dropPlaylist(p) {
    S.playlists = S.playlists.filter((x) => x.id !== p.id);
    S.plState.delete(p.id);
    S.items = [];
    S.loaded = true;
    S.selected = new Set();
    S.lastRemoved = [];
    S.pl = "";
    switchPlaylist("WL");
  }

  async function doDelete(p, backup) {
    if (backup && S.items.length) download(`${slug(p.title)}-deleted-playlist-${stamp()}.csv`, toCSV(S.items), "text/csv");
    try {
      const items = S.items.slice();
      await innertube("playlist/delete", { playlistId: p.id });
      const ids = await logRemoved(items, p, { playlistDeleted: true });
      setMsg(`Deleted “${p.title}”.` + (ids.size ? ` Its ${plural(ids.size, "video")} can be restored from Recently removed (the playlist is re-created) for ${KEEP_DAYS} days.` : ""));
      dropPlaylist(p);
    } catch (e) {
      setMsg("Couldn't delete the playlist: " + e.message, true);
    }
  }

  async function removeFromLibrary(p) {
    try {
      await innertube("like/removelike", { target: { playlistId: p.id } });
      setMsg(`Removed “${p.title}” from your library.`);
      dropPlaylist(p);
    } catch (e) {
      setMsg("Couldn't remove it from your library: " + e.message, true);
    }
  }

  // ───────────────────────── Boot ─────────────────────────

  function boot() {
    updateLauncher();
    if (location.hash === "#wlm") {
      history.replaceState(null, "", location.pathname + location.search);
      openPanel();
    }
  }
  window.addEventListener("yt-navigate-finish", updateLauncher);
  window.addEventListener("popstate", updateLauncher);
  if (document.body) boot();
  else document.addEventListener("DOMContentLoaded", boot);
})();
