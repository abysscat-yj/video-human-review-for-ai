// Runs on http://127.0.0.1 / localhost pages. Lets the review tool's publish page know the
// extension is installed and carries its "fill" request to the extension and progress back.
document.documentElement.dataset.hcvFill = chrome.runtime.getManifest().version;

addEventListener('message', e => {
  const d = e.data;
  if (e.source !== window || !d) return;
  if (d.hcvFill === 'reload') { chrome.runtime.sendMessage({ type: 'reload' }).catch(() => {}); return; }
  if (d.hcvFill !== 'start') return;
  try {
    chrome.runtime.sendMessage({ type: 'start', video: d.video, platforms: d.platforms, lang: d.lang }, r => {
      const err = chrome.runtime.lastError;
      window.postMessage({ hcvFill: 'started', req: d.req, ...(r || {}), error: (r && r.error) || (err && err.message) || undefined }, location.origin);
    });
  } catch (e) {
    // the extension was reloaded since this page opened: this copy of the script is cut off
    window.postMessage({ hcvFill: 'started', req: d.req, error: 'extension was reloaded, refresh this page and click again', reloaded: true }, location.origin);
  }
});

chrome.runtime.onMessage.addListener(m => {
  if (m && m.type === 'progress') window.postMessage({ ...m, hcvFill: 'progress' }, location.origin);
});
