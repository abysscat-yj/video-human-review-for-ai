// Isolated world on the rest of the four platforms' sites (not the upload pages). When a fill
// job's tab lands somewhere else -- the platform sent it to its login page, and after signing in
// to the creator home page -- wait while it is a login page, then take the tab back to the
// upload page so the fill can start there.
(async () => {
  let r;
  try { r = await chrome.runtime.sendMessage({ type: 'peek' }); } catch { return; }
  if (!r || !r.pageUrl) return;
  chrome.runtime.onMessage.addListener((m, _s, reply) => {
    if (!m || m.type !== 'leave') return;
    location.replace(m.url); reply(true);
  });

  const isLogin = () => {
    const u = new URL(location.href);
    if (/login|passport|signin/i.test(u.hostname + u.pathname + u.hash)) return true;
    // Douyin's creator site shows its sign-in on the bare root page
    if (u.hostname === 'creator.douyin.com' && (u.pathname === '/' || u.pathname === '')) return true;
    return false;
  };

  let note = null;
  const showNote = text => {
    if (!note) {
      note = document.createElement('div');
      note.style.cssText = 'position:fixed;left:16px;bottom:16px;z-index:2147483647;max-width:280px;padding:10px 12px;border-radius:8px;background:rgba(20,20,24,.92);color:#fff;font:13px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.3)';
      (document.body || document.documentElement).appendChild(note);
    }
    note.textContent = text;
  };

  let saidLogin = false, lastUrl = '', stableSince = Date.now();
  for (;;) {
    if (location.href !== lastUrl) { lastUrl = location.href; stableSince = Date.now(); }
    if (isLogin()) {
      showNote('审片工具：请先在这里登录，登录后会自动回到发布页接着填。');
      if (!saidLogin) { saidLogin = true; chrome.runtime.sendMessage({ type: 'progress', token: r.token, status: 'login' }).catch(() => {}); }
    } else if (Date.now() - stableSince > 1500) {
      // signed in (or sent somewhere else): go back to the upload page, a few times at most
      const ok = await chrome.runtime.sendMessage({ type: 'bounce' }).catch(() => false);
      if (!ok) { showNote('审片工具：没能回到发布页，请自己打开发布页再点一次「只填这个」。'); return; }
      showNote('审片工具：已登录，正在回到发布页…');
      location.replace(r.pageUrl);
      return;
    }
    await new Promise(res => setTimeout(res, 1000));
  }
})();
