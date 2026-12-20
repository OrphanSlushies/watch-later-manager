// Storage bridge (runs in the extension's isolated world).
// wlm.js runs inside the YouTube page and can't use chrome.storage directly, so it asks
// this script via window.postMessage. Only keys starting with "wlm:" are readable or writable.
// "installUpdate" asks background.js to install a downloaded update (Firefox auto-update).
// Stored: your theme choice, the 90-day "Recently removed" history, and re-created playlist ids.
window.addEventListener("message", async (e) => {
  if (e.source !== window || !e.data || e.data.__wlm !== "req") return;
  const { id, op, key, value } = e.data;
  if (typeof key !== "string" || !key.startsWith("wlm:")) return;
  let result = null;
  let error = null;
  try {
    if (op === "get") {
      const got = await chrome.storage.local.get(key);
      result = got[key] === undefined ? null : got[key];
    } else if (op === "set") {
      await chrome.storage.local.set({ [key]: value });
    } else if (op === "installUpdate") {
      chrome.runtime.sendMessage({ type: "wlm:installUpdate" });
    }
  } catch (err) {
    error = String(err && err.message || err);
  }
  window.postMessage({ __wlm: "res", id, result, error }, location.origin);
});
