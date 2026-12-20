// Clicking the toolbar icon opens your Watch Later page with the manager open.
// chrome.tabs.create needs no extra permission.
chrome.action.onClicked.addListener(() => {
  chrome.tabs.create({ url: "https://www.youtube.com/playlist?list=WL#wlm" });
});

// ── Updates (Firefox) ──
// Firefox reads updates.json from the manifest's update_url (github.com/OrphanSlushies/watch-later-manager)
// on its own schedule (about:config extensions.update.interval, in seconds). Because we listen for
// onUpdateAvailable, Firefox downloads a new version but waits for us to install it, so we can ask first:
// a green ↑ on the toolbar icon and an "Install update" bar in the manager.
// (Chrome never fires this for an unpacked extension, so in Chrome nothing changes.)
const UPD_KEY = "wlm:pendingUpdate";
const showBadge = (on) => {
  try {
    chrome.action.setBadgeText({ text: on ? "↑" : "" });
    if (on) chrome.action.setBadgeBackgroundColor({ color: "#16a34a" });
  } catch (e) { /* badge is best effort */ }
};
chrome.runtime.onUpdateAvailable.addListener(async (d) => {
  await chrome.storage.local.set({ [UPD_KEY]: (d && d.version) || "new" });
  showBadge(true);
});
chrome.runtime.onMessage.addListener((m, sender) => {
  if (!m || m.type !== "wlm:installUpdate") return;
  // Remember the YouTube tab so it can be reloaded with the new version once it's installed.
  const tabId = sender && sender.tab ? sender.tab.id : null;
  chrome.storage.local.set({ "wlm:reloadTab": tabId }).finally(() => chrome.runtime.reload());
});
chrome.runtime.onInstalled.addListener(async (d) => {
  const { "wlm:reloadTab": tabId } = await chrome.storage.local.get("wlm:reloadTab");
  await chrome.storage.local.remove([UPD_KEY, "wlm:reloadTab"]);
  showBadge(false);
  if (d && d.reason === "update" && tabId != null) chrome.tabs.reload(tabId).catch(() => {});
});
chrome.runtime.onStartup.addListener(async () => {
  const { [UPD_KEY]: v } = await chrome.storage.local.get(UPD_KEY);
  showBadge(!!v && v !== chrome.runtime.getManifest().version);
});
