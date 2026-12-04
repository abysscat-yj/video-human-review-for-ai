// Service worker: turns a "fill" request from the review tool into one tab per platform,
// hands each tab its job, and passes progress back to the review tool's tab.
// Jobs live in chrome.storage.session because the worker can be stopped between messages.

const APP_ID = 'video-human-review';
const KNOWN = ['bilibili', 'xiaohongshu', 'channels', 'douyin'];

const load = async () => (await chrome.storage.session.get({ jobs: {}, tabs: {} }));
const save = s => chrome.storage.session.set(s);
const isLocal = u => { try { const x = new URL(u); return x.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(x.hostname); } catch { return false; } };
const base = p => String(p || '').split('/').pop();
const L = (x, lang) => (x && typeof x === 'object') ? (x[lang] || x.zh || x.en || '') : (x || '');

async function start(msg, sender) {
  if (!sender.tab || !isLocal(sender.url)) throw new Error('only the review tool on this computer can start a fill');
  const origin = new URL(sender.url).origin;
  const ping = await (await fetch(origin + '/api/ping')).json().catch(() => ({}));
  if (ping.app !== APP_ID) throw new Error('this page is not Video Human Review');
  const r = await fetch(origin + '/api/publish?v=' + encodeURIComponent(msg.video));
  const d = await r.json();
  if (!r.ok || d.error) throw new Error(d.error || ('HTTP ' + r.status));
  const pub = d.publish, lang = msg.lang || pub.lang || 'zh';
  const want = (msg.platforms && msg.platforms.length ? msg.platforms : d.platforms.map(p => p.id)).filter(id => KNOWN.includes(id));
  const st = await load();
  const opened = [];
  for (const pl of d.platforms) {
    if (!want.includes(pl.id) || !pl.url) continue;
    const files = [{ key: 'video', url: origin + '/video?v=' + encodeURIComponent(d.videoRel), name: base(d.videoRel), type: 'video/mp4' }];
    for (const ratio of pl.covers || []) {
      const p = (pub.covers || {})[ratio];
      if (p) files.push({ key: ratio, url: origin + '/file?p=' + encodeURIComponent(p), name: base(p), type: /\.png$/i.test(p) ? 'image/png' : 'image/jpeg' });
    }
    const token = crypto.randomUUID();
    // a tab already open for this platform and video is reused, so a second click does not
    // leave the stuck or half-filled one behind
    let tab = null;
    for (const [old, j] of Object.entries(st.jobs)) {
      if (j.platform !== pl.id || j.video !== d.videoRel) continue;
      const t = await chrome.tabs.get(j.tab).catch(() => null);
      delete st.jobs[old]; if (st.tabs[j.tab] === old) delete st.tabs[j.tab];
      if (t && !tab) { tab = t; await goTo(t.id, pl.url); if (opened.length === 0) chrome.tabs.update(t.id, { active: true }).catch(() => {}); }
    }
    const reused = !!tab;
    if (!tab) tab = await chrome.tabs.create({ url: pl.url, active: opened.length === 0 });
    st.jobs[token] = {
      token, platform: pl.id, name: L(pl.name, lang), pageUrl: pl.url,
      texts: d.final[pl.id] || {}, files, reviewTab: sender.tab.id, video: d.videoRel,
      tab: tab.id, claimed: false, created: Date.now(),
    };
    st.tabs[tab.id] = token;
    opened.push({ platform: pl.id, tab: tab.id, reused });
  }
  await save(st);
  if (opened.length) {
    try {
      // tabs join the review tab's group when it has one, otherwise get a group of their own
      const own = sender.tab.groupId;
      const fresh = opened.filter(o => !o.reused).map(o => o.tab);
      if (!fresh.length) {}
      else if (own !== undefined && own !== -1) await chrome.tabs.group({ tabIds: fresh, groupId: own });
      else {
        const groupId = await chrome.tabs.group({ tabIds: fresh });
        await chrome.tabGroups.update(groupId, { title: (lang === 'zh' ? '发布 · ' : 'Publish · ') + base(d.videoRel).replace(/\.[^.]+$/, ''), color: 'blue' });
      }
    } catch (e) { /* grouping is only a convenience */ }
  }
  return { ok: true, opened };
}

// Send a tab of ours back to an upload page. Upload pages ask "leave this page?" once a video
// is in, which silently holds back a navigation started from here, so the page's own script
// turns that question off and navigates; a page without our script is navigated from here.
async function goTo(tabId, url) {
  const ok = await chrome.tabs.sendMessage(tabId, { type: 'leave', url }).catch(() => false);
  if (!ok) await chrome.tabs.update(tabId, { url }).catch(() => {});
}

async function claim(sender) {
  const tabId = sender.tab && sender.tab.id;
  const st = await load();
  const token = st.tabs[tabId];
  const job = token && st.jobs[token];
  if (!job || job.claimed) return null;
  job.claimed = true;
  await save(st);
  tell(job, { status: 'page', note: '' });
  return { token, platform: job.platform };
}

// A job's tab that is not on the upload page yet (the platform sent it to sign in first)
async function peek(sender) {
  const st = await load();
  const token = st.tabs[sender.tab && sender.tab.id];
  const job = token && st.jobs[token];
  if (!job || job.claimed || job.done) return null;
  return { token, platform: job.platform, pageUrl: job.pageUrl };
}
async function bounce(sender) {
  const st = await load();
  const token = st.tabs[sender.tab && sender.tab.id];
  const job = token && st.jobs[token];
  if (!job || job.claimed) return false;
  job.bounces = (job.bounces || 0) + 1;
  await save(st);
  return job.bounces <= 3;
}

async function relayJob(token) {
  const st = await load();
  const job = st.jobs[token];
  if (!job) return null;
  return { token, platform: job.platform, texts: job.texts, files: job.files };
}

function tell(job, m) {
  chrome.tabs.sendMessage(job.reviewTab, { type: 'progress', platform: job.platform, name: job.name, video: job.video, tab: job.tab, ...m }).catch(() => {});
}

// Upload pages only load the video and draw their dialogs while the tab is showing, so a page
// asks for the front ('focus') for the steps that need it and gives it back ('release').
// One tab at a time; the others wait their turn.
let focusQueue = [], focusCur = null, focusTimer = null;
function pump() {
  if (focusCur !== null || !focusQueue.length) return;
  focusCur = focusQueue.shift();
  chrome.tabs.get(focusCur).then(t => {
    chrome.tabs.update(t.id, { active: true });
    chrome.windows.update(t.windowId, { focused: true });
  }).catch(() => { focusCur = null; pump(); });
  clearTimeout(focusTimer);
  focusTimer = setTimeout(() => { focusCur = null; pump(); }, 120000);
}
function wantFocus(tabId) {
  if (focusCur === tabId) { chrome.tabs.update(tabId, { active: true }).catch(() => {}); return; }
  if (!focusQueue.includes(tabId)) focusQueue.push(tabId);
  pump();
}
function dropFocus(tabId) {
  focusQueue = focusQueue.filter(t => t !== tabId);
  if (focusCur === tabId) { focusCur = null; clearTimeout(focusTimer); pump(); }
}

async function progress(msg) {
  const st = await load();
  const job = st.jobs[msg.token];
  if (!job) return null;
  if (msg.status === 'focus') { wantFocus(job.tab); return true; }
  if (msg.status === 'release') { dropFocus(job.tab); return true; }
  if (msg.status === 'retry') {
    // start this platform over in the same tab: the reloaded page claims the job again
    dropFocus(job.tab);
    job.claimed = false; job.done = false; job.bounces = 0;
    await save(st);
    tell(job, { status: 'retry' });
    await goTo(job.tab, job.pageUrl);
    return true;
  }
  tell(job, { status: msg.status, step: msg.step, note: msg.note, summary: msg.summary });
  if (msg.status === 'done') { job.done = true; await save(st); }
  return true;
}

chrome.tabs.onRemoved.addListener(async tabId => {
  dropFocus(tabId);
  const st = await load();
  const token = st.tabs[tabId];
  if (!token) return;
  const job = st.jobs[token];
  if (job && !job.done) tell(job, { status: 'closed' });
  delete st.tabs[tabId]; delete st.jobs[token];
  await save(st);
});

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  // after editing the extension's files, the review tool can reload it (no trip to chrome://extensions)
  if (msg.type === 'reload' && sender.tab && isLocal(sender.url)) { reply({ ok: true }); setTimeout(() => chrome.runtime.reload(), 100); return false; }
  const run = msg.type === 'start' ? start(msg, sender)
    : msg.type === 'job' ? claim(sender)
    : msg.type === 'peek' ? peek(sender)
    : msg.type === 'bounce' ? bounce(sender)
    : msg.type === 'relayJob' ? relayJob(msg.token)
    : msg.type === 'progress' ? progress(msg)
    : Promise.resolve(null);
  run.then(reply, e => reply({ error: String((e && e.message) || e) }));
  return true;
});
