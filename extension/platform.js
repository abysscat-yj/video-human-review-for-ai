// Isolated world on the four upload pages. If the extension opened this tab for a fill job,
// load a hidden extension frame (relay.html) that reads the video and covers from the review
// tool and posts them, with the texts, to fill.js in the page. Progress goes back to the worker.
(async () => {
  let r;
  try { r = await chrome.runtime.sendMessage({ type: 'job' }); } catch { return; }
  if (!r || !r.token) return;
  const token = r.token;
  // the worker asks this tab to start over (retry, or a second click on the publish page)
  chrome.runtime.onMessage.addListener((m, _s, reply) => {
    if (!m || m.type !== 'leave') return;
    window.postMessage({ hcvFill: 'leave', token, url: m.url }, location.origin);
    reply(true);
  });
  const extOrigin = new URL(chrome.runtime.getURL('')).origin;
  let acked = false;
  addEventListener('message', e => {
    const d = e.data;
    if (e.source !== window || !d || typeof d !== 'object' || d.token !== token) return;
    if (d.hcvFill === 'ack') acked = true;
    if (d.hcvFill === 'progress') {
      chrome.runtime.sendMessage({ type: 'progress', token, status: d.status, step: d.step, note: d.note, summary: d.summary }).catch(() => {});
    }
  });
  for (let i = 0; i < 100 && !acked; i++) {
    window.postMessage({ hcvFill: 'expect', token, extOrigin, platform: r.platform }, location.origin);
    await new Promise(res => setTimeout(res, 150));
  }
  const f = document.createElement('iframe');
  f.src = chrome.runtime.getURL('relay.html') + '#' + token;
  f.style.cssText = 'position:fixed;width:1px;height:1px;left:-10px;top:-10px;border:0;opacity:0;pointer-events:none';
  f.setAttribute('aria-hidden', 'true');
  document.documentElement.appendChild(f);
})();
