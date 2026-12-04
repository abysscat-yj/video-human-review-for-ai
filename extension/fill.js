// Page (MAIN) world on the four upload pages. Waits for a job from relay.html, then puts the
// video and covers into the page's own file inputs and types the texts in, step by step.
// It never presses publish / save draft; a panel in the corner shows what was and was not done.
(() => {
  if (window.__hcvFillLoaded) return;
  window.__hcvFillLoaded = true;

  let token = null, extOrigin = null, platform = null, running = false;
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const vis = e => { if (!e) return false; const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const leafText = (root, re, sel = '*') => [...root.querySelectorAll(sel)].filter(e => e.children.length === 0 && re.test((e.textContent || '').trim()) && vis(e));
  async function waitFor(fn, ms = 15000, every = 300) {
    const end = Date.now() + ms;
    for (;;) {
      let v; try { v = fn(); } catch { v = null; }
      if (v) return v;
      if (Date.now() > end) return null;
      await sleep(every);
    }
  }

  // ---------- page helpers (all checked on the live pages, 2026-12-02)
  function setVal(el, v) {
    const W = el.ownerDocument.defaultView;
    const proto = el.tagName === 'TEXTAREA' ? W.HTMLTextAreaElement.prototype : W.HTMLInputElement.prototype;
    el.focus();
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
  function caretEnd(ed) {
    ed.focus();
    const s = document.getSelection();
    s.selectAllChildren(ed); s.collapseToEnd();
  }
  function typeEnd(ed, text) { caretEnd(ed); document.execCommand('insertText', false, text); }
  function paste(ed, text) {
    ed.focus();
    const dt = new DataTransfer(); dt.setData('text/plain', text);
    ed.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
  }
  function press(el) {
    const r = el.getBoundingClientRect();
    const o = { bubbles: true, cancelable: true, view: window, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2 };
    for (const t of ['pointerover', 'mouseover', 'pointerenter', 'mouseenter', 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      el.dispatchEvent(new (t.startsWith('pointer') ? PointerEvent : MouseEvent)(t, o));
    }
  }
  // Some pages run their code in another frame and check `file instanceof File` against that
  // frame's File, so the file is rebuilt with the constructors of the frame that will read it.
  function putFile(input, file, W = window) {
    const f = new W.File([file], file.name, { type: file.type, lastModified: Date.now() });
    const dt = new W.DataTransfer(); dt.items.add(f);
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }
  const empty = ed => !(ed.innerText || '').replace(/[​\s]/g, '');
  // a trailing line made only of #topics becomes the topic list; the rest is the text
  function splitTags(text) {
    const lines = String(text || '').replace(/\s+$/, '').split('\n');
    let tags = [];
    while (lines.length && /^\s*(#[^\s#]+\s*)+$/.test(lines[lines.length - 1])) {
      tags = [...lines.pop().matchAll(/#([^\s#]+)/g)].map(m => m[1]).concat(tags);
      while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    }
    return { text: lines.join('\n'), tags };
  }

  // ---------- panel + progress
  const steps = [];
  function send(m) { window.postMessage({ hcvFill: 'progress', token, ...m }, location.origin); }
  function panelEl() {
    if (panel && panel.isConnected) return panel;
    panel = document.createElement('div');
    panel.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;width:300px;max-height:60vh;overflow:auto;background:#1d1f24;color:#eee;font:13px/1.6 -apple-system,system-ui,sans-serif;border-radius:10px;box-shadow:0 6px 24px rgba(0,0,0,.35);padding:10px 12px';
    document.documentElement.appendChild(panel);
    return panel;
  }
  let panel = null, finalNote = '';
  const ICON = { run: '…', ok: '✓', skip: '–', fail: '✗', wait: '⏳' };
  const COLOR = { run: '#9ab', ok: '#6c6', skip: '#999', fail: '#f76', wait: '#e0b04a' };
  function render() {
    const p = panelEl();
    p.replaceChildren();
    const h = document.createElement('div');
    h.style.cssText = 'display:flex;align-items:center;gap:6px;font-weight:600;margin-bottom:4px';
    h.textContent = '审片工具 · 自动填写';
    const x = document.createElement('span');
    x.textContent = '×'; x.style.cssText = 'margin-left:auto;cursor:pointer;font-size:16px;color:#999';
    x.onclick = () => p.remove();
    h.append(x); p.append(h);
    for (const s of steps) {
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;gap:6px';
      const i = document.createElement('span'); i.textContent = ICON[s.status]; i.style.cssText = 'width:14px;color:' + COLOR[s.status];
      const t = document.createElement('span'); t.textContent = s.name + (s.note ? '：' + s.note : '');
      row.append(i, t); p.append(row);
    }
    const foot = document.createElement('div');
    foot.style.cssText = 'margin-top:6px;color:#e0b04a';
    foot.textContent = finalNote || '不会点发布，填完请你检查后自己发。';
    p.append(foot);
    // something failed and nothing is running: offer to start this platform over in this tab
    if (!running && steps.some(s => s.status === 'fail')) {
      const b = document.createElement('button');
      b.textContent = '重试这个平台';
      b.title = '重新打开这个发布页，从读视频开始再填一遍（页面问是否离开时选「离开」）';
      b.style.cssText = 'margin-top:8px;padding:5px 12px;border:0;border-radius:6px;background:#3b7cff;color:#fff;font:inherit;cursor:pointer';
      b.onclick = () => { b.disabled = true; b.textContent = '正在重来…'; send({ status: 'retry' }); };
      p.append(b);
    }
  }
  function mark(name, status, note = '') {
    let s = steps.find(x => x.name === name);
    if (!s) { s = { name }; steps.push(s); }
    s.status = status; s.note = note;
    render();
    send({ status: 'step', step: name, note: (ICON[status] + ' ' + note).trim() });
  }
  async function step(name, fn) {
    mark(name, 'run');
    try {
      const note = await fn(n => mark(name, 'wait', n));
      mark(name, note === false ? 'skip' : 'ok', typeof note === 'string' ? note : '');
    } catch (e) {
      mark(name, 'fail', String((e && e.message) || e));
    }
  }
  const need = (v, what) => { if (!v) throw new Error('没找到' + what); return v; };
  // the page only loads the video and draws dialogs while it is the visible tab
  let holding = false;
  async function front() {
    holding = true;
    if (document.visibilityState === 'visible') return;
    send({ status: 'focus' });
    await waitFor(() => document.visibilityState === 'visible', 15 * 60 * 1000, 300);
    await sleep(400);
  }
  function back() { if (holding) { holding = false; send({ status: 'release' }); } }
  // Put the video in once the page's uploader is ready; if the page does not start uploading
  // (its component mounted after we found the input), put it in again.
  async function putVideo(file, find, started, W = window) {
    await sleep(2500);
    for (let k = 0; k < 4; k++) {
      const inp = need(await waitFor(find, 30000), '视频上传框');
      putFile(inp, file, W);
      if (await waitFor(started, 12000, 300)) return k ? `第 ${k + 1} 次才接住` : '';
      await sleep(1500);
    }
    throw new Error('放进去了，但页面没开始上传');
  }
  const LONG = 60 * 60 * 1000; // covers wait for the upload; a big file can take a while

  // ---------- Bilibili
  async function bilibili(T, F) {
    await front();
    await step('视频', async () => {
      return putVideo(F.video, () => document.querySelector('.bcc-upload-wrapper input[type=file]') || [...document.querySelectorAll('input[type=file]')].find(i => /\.mp4/.test(i.accept)),
        () => document.querySelector('input[placeholder="请输入稿件标题"]'));
    });
    await step('标题', async () => {
      const inp = need(await waitFor(() => document.querySelector('input[placeholder="请输入稿件标题"]'), 120000), '标题框');
      await waitFor(() => inp.value, 8000); // the page puts the file name in first
      await sleep(500);
      setVal(inp, T.title || '');
      await sleep(2500);
      if (inp.value !== (T.title || '')) setVal(inp, T.title || '');
      return `${inp.value.length}/80`;
    });
    if (T.category) await step('分区', async () => {
      const box = need(await waitFor(() => document.querySelector('.video-human-type')), '分区');
      const now = () => (box.querySelector('.select-item-cont') || {}).innerText;
      if ((now() || '').trim() === T.category.trim()) return T.category;
      box.querySelector('.select-controller').click();
      const it = need(await waitFor(() => [...box.querySelectorAll('p.item-cont-main')].find(p => p.innerText.trim() === T.category.trim()), 4000), '「' + T.category + '」这个分区');
      (it.closest('[class*=item]') || it).click();
      await sleep(600);
      return (now() || '').trim();
    });
    await step('标签', async () => {
      const want = String(T.tags || '').split(/\s+/).filter(Boolean).slice(0, 10);
      if (!want.length) return false;
      const inp = need(await waitFor(() => document.querySelector('input[placeholder="按回车键Enter创建标签"]'), 30000), '标签框');
      const have = () => [...document.querySelectorAll('.tag-pre-wrp .label-item-v2-content')].map(e => e.innerText.trim());
      await sleep(1500); // the page adds its own suggested tags shortly after the upload starts
      for (let n = 0; n < 15; n++) {
        const c = [...document.querySelectorAll('.tag-pre-wrp .label-item-v2-container')].find(x => !want.includes(x.innerText.trim()));
        if (!c) break;
        c.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true })); await sleep(120);
        const close = c.querySelector('svg'); if (!close) break;
        press(close); await sleep(350);
      }
      const missed = [];
      for (const t of want) {
        for (let k = 0; k < 3 && !have().includes(t); k++) {
          setVal(inp, t); await sleep(150);
          for (const ty of ['keydown', 'keypress', 'keyup']) inp.dispatchEvent(new KeyboardEvent(ty, { bubbles: true, cancelable: true, key: 'Enter', code: 'Enter', keyCode: 13, which: 13 }));
          await waitFor(() => have().includes(t), 3000, 200);
        }
        if (!have().includes(t)) missed.push(t);
      }
      return missed.length ? `${have().length} 个，没加上：${missed.join(' ')}` : `${have().length} 个`;
    });
    await step('简介', async () => {
      if (!T.desc) return false;
      const ed = need(await waitFor(() => [...document.querySelectorAll('.ql-editor')].find(e => /填写更全面/.test(e.dataset.placeholder || '')) || document.querySelector('.ql-editor'), 30000), '简介框');
      if (!empty(ed)) return '框里已有字，没覆盖';
      typeEnd(ed, T.desc);
      await sleep(300);
    });
    if (F['4:3'] || F['16:9']) await step('封面', async wait => {
      wait('等视频传完'); back();
      need(await waitFor(() => leafText(document, /^上传完成$/).length, LONG, 2000), '「上传完成」');
      await front();
      const open = need(await waitFor(() => document.querySelector('.cover-main .cover-empty-pill') || document.querySelector('.cover-main .edit-text'), 30000), '封面入口');
      open.click();
      const canvas = need(await waitFor(() => { const c = document.querySelector('.cover-editor-panel-canvas'); return vis(c) && c; }, 15000), '封面弹窗');
      const sync = [...document.querySelectorAll('.sync-checkbox-wrapper')].find(vis);
      const box = sync && sync.querySelector('input[type=checkbox]');
      if (box && (box.checked || sync.querySelector('.bcc-checkbox-checked'))) { sync.querySelector('label').click(); await sleep(400); }
      const done = [];
      for (const ratio of ['4:3', '16:9']) {
        if (!F[ratio]) continue;
        const sec = [...canvas.children].find(c => (c.innerText || '').includes(ratio));
        if (!sec) continue;
        press(sec.querySelector('canvas.upper-canvas') || sec.querySelector('canvas') || sec);
        await sleep(700);
        putFile(need(document.querySelector('.cover-upload input[type=file]'), '封面上传框'), F[ratio]);
        await sleep(3500);
        done.push(ratio);
      }
      const ok = need([...document.querySelectorAll('.bcc-dialog div.submit, .bcc-dialog button')].find(b => b.innerText.trim() === '完成'), '「完成」');
      ok.click();
      await sleep(1500);
      return done.join(' + ');
    });
  }

  // ---------- Xiaohongshu
  async function xiaohongshu(T, F) {
    await front();
    await step('视频', async () => {
      return putVideo(F.video, () => [...document.querySelectorAll('input[type=file]')].find(i => /\.mp4/.test(i.accept)),
        () => document.querySelector('input[placeholder^="填写标题"]'));
    });
    await step('标题', async () => {
      const inp = need(await waitFor(() => document.querySelector('input[placeholder^="填写标题"]'), 120000), '标题框');
      setVal(inp, T.title || '');
      return `${inp.value.length}/20`;
    });
    const { text, tags } = splitTags(T.body);
    await step('正文', async () => {
      const ed = need(await waitFor(() => document.querySelector('.tiptap.ProseMirror'), 30000), '正文框');
      if (!empty(ed)) return '框里已有字，没覆盖';
      if (text) typeEnd(ed, text + (tags.length ? '\n\n' : ''));
      await sleep(400);
    });
    if (tags.length) await step('话题', async () => {
      const ed = document.querySelector('.tiptap.ProseMirror');
      if (ed.querySelector('.tiptap-topic')) return '已有话题，没动';
      const miss = [];
      for (const t of tags) {
        typeEnd(ed, '#' + t);
        const item = await waitFor(() => [...document.querySelectorAll('div.item')].filter(vis).find(e => ((e.innerText || '').trim().match(/^#(\S+)/) || [])[1] === t), 5000, 250);
        if (item) { item.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })); item.click(); await sleep(700); }
        else { typeEnd(ed, ' '); miss.push(t); }
      }
      return miss.length ? `没变成话题：${miss.join(' ')}` : `${tags.length} 个`;
    });
    if (F['4:3']) await step('封面', async wait => {
      wait('等视频处理完'); back();
      const entry = need(await waitFor(() => { const e = document.querySelector('.cover-edit-entry-text'); return e && e.isConnected && e; }, LONG, 2000), '「编辑封面」');
      await front();
      for (let k = 0; k < 3; k++) {
        press(entry);
        if (await waitFor(() => [...document.querySelectorAll('input[type=file]')].find(i => /image/.test(i.accept)), 4000)) break;
      }
      const inp = need([...document.querySelectorAll('input[type=file]')].find(i => /image/.test(i.accept)), '封面上传框');
      putFile(inp, F['4:3']);
      await sleep(3000);
      const ok = need(await waitFor(() => [...document.querySelectorAll('button')].find(b => vis(b) && b.innerText.trim() === '完成'), 10000), '「完成」');
      ok.click();
      await sleep(1500);
      return '4:3';
    });
  }

  // ---------- Douyin
  async function douyin(T, F) {
    await front();
    await step('视频', async () => {
      return putVideo(F.video, () => [...document.querySelectorAll('input[type=file]')].find(i => /video\/mp4/.test(i.accept)),
        () => document.querySelector('input[placeholder^="填写作品标题"]'));
    });
    await step('标题', async () => {
      const inp = need(await waitFor(() => document.querySelector('input[placeholder^="填写作品标题"]'), 120000), '标题框');
      setVal(inp, T.title || '');
      return `${inp.value.length}/30`;
    });
    const { text, tags } = splitTags(T.body);
    await step('简介', async () => {
      const ed = need(await waitFor(() => document.querySelector('.editor-comp-publish[contenteditable=true]'), 30000), '简介框');
      if (!empty(ed)) return '框里已有字，没覆盖';
      if (text) paste(ed, text + (tags.length ? '\n\n\n' : ''));
      await sleep(500);
    });
    if (tags.length) await step('话题', async () => {
      // this editor keeps its own cursor: type where the paste left it, never move it by hand
      const ed = document.querySelector('.editor-comp-publish[contenteditable=true]');
      const typeHere = x => { ed.focus(); document.execCommand('insertText', false, x); };
      const miss = [];
      for (const t of tags.slice(0, 5)) {
        typeHere('#' + t);
        const name = await waitFor(() => [...document.querySelectorAll('[class*=tag-hash-view-name]')].find(e => vis(e) && !ed.contains(e) && e.innerText.trim() === t), 5000, 250);
        if (name) { press(name.closest('[class*=tag-hash]') || name); await sleep(800); }
        else { typeHere(' '); miss.push(t); }
      }
      return (miss.length ? `没变成话题：${miss.join(' ')}` : `${Math.min(5, tags.length)} 个`) + (tags.length > 5 ? '（网页版最多 5 个）' : '');
    });
    if (F['4:3'] || F['3:4']) await step('封面', async wait => {
      wait('等封面入口'); back();
      const pick = need(await waitFor(() => leafText(document, /^选择封面$/, 'div')[0], LONG, 2000), '「选择封面」');
      await front();
      const upBtn = () => leafText(document, /^上传封面$/, 'div')[0];
      for (let k = 0; k < 3 && !upBtn(); k++) { press(pick); await waitFor(upBtn, 5000); }
      need(upBtn(), '封面弹窗');
      const near = el => { for (let x = el; x; x = x.parentElement) { const i = [...x.querySelectorAll('input[type=file][accept*=image]')].filter(i => !/replace/.test(i.className)); if (i.length) return i[0]; } return null; };
      const done = [];
      for (const [tab, ratio] of [['设置横封面', '4:3'], ['设置竖封面', '3:4']]) {
        if (!F[ratio]) continue;
        const t = [...document.querySelectorAll('span,div')].find(e => e.children.length === 0 && e.textContent.trim() === tab && vis(e) && !e.closest('button'));
        if (t) { press(t); await sleep(1200); }
        putFile(need(near(need(upBtn(), '「上传封面」')), '封面上传框'), F[ratio]);
        await sleep(3500);
        done.push(ratio);
      }
      const ok = need([...document.querySelectorAll('button')].find(b => vis(b) && b.innerText.trim() === '完成'), '「完成」');
      ok.click();
      await sleep(1500);
      return done.join(' + ');
    });
  }

  // ---------- WeChat Channels (the page lives in <wujie-app>'s shadow root, its code in an iframe)
  async function channels(T, F) {
    const R = await waitFor(() => { const a = document.querySelector('wujie-app'); return a && a.shadowRoot; }, 30000);
    const W = [...document.querySelectorAll('iframe')].map(f => { try { return f.contentWindow; } catch { return null; } }).find(w => { try { return w && w.__WUJIE && w.File; } catch { return false; } }) || window;
    await front();
    await step('视频', async () => {
      need(R, '页面');
      return putVideo(F.video, () => [...R.querySelectorAll('input[type=file]')].find(i => /video/.test(i.accept)),
        // a big file shows "7%" and "取消上传" while it uploads; putting it in again breaks the upload
        () => leafText(R, /^(删除|取消上传|\d+%|正在处理文件.*|上传中.*)$/).length);
    });
    const { text, tags } = splitTags(T.body);
    await step('描述', async () => {
      const ed = need(await waitFor(() => R.querySelector('.input-editor[contenteditable]'), 120000), '描述框');
      if (!empty(ed)) return '框里已有字，没覆盖';
      if (text) paste(ed, text + (tags.length ? '\n\n' : ''));
      await sleep(500);
    });
    if (tags.length) await step('话题', async () => {
      const ed = R.querySelector('.input-editor[contenteditable]');
      if (ed.querySelector('.topic')) return '已有话题，没动';
      for (const t of tags) { typeEnd(ed, '#' + t); await sleep(250); typeEnd(ed, ' '); await sleep(350); }
      const n = ed.querySelectorAll('.topic').length;
      return n < tags.length ? `${n}/${tags.length} 个变成了话题` : `${n} 个`;
    });
    if (T.shortTitle) await step('短标题', async () => {
      const inp = need(await waitFor(() => R.querySelector('input[placeholder^="填写短标题"]'), 30000), '短标题框');
      setVal(inp, T.shortTitle);
      return `${inp.value.length} 字`;
    });
    if (F['3:4'] || F['4:3']) await step('封面', async wait => {
      wait('等视频传完'); back();
      // while the video uploads, a mask covers the cover cards; if the upload fails the page only
      // flashes "网络出错" and the mask stays for good, so watch for that instead of waiting an hour
      const busy = () => R.querySelector('.vertical-mask-layer') || leafText(R, /^正在处理文件/).length;
      const findVideoInput = () => [...R.querySelectorAll('input[type=file]')].find(i => /video/.test(i.accept));
      // what you would do by hand after a failed upload: 删除, confirm, put the video in again
      const reupload = async () => {
        await front();
        const del = need(await waitFor(() => leafText(R, /^删除$/).find(e => e.closest('.media-opr')) || leafText(R, /^(删除|取消上传)$/)[0], 10000), '「删除」');
        press(del); del.click();
        const yes = await waitFor(() => [...R.querySelectorAll('.confirm-del, .dialog-wrap, .weui-desktop-popover, .weui-desktop-dialog')].filter(vis)
          .flatMap(d => [...d.querySelectorAll('button')]).find(b => vis(b) && /^(删除|确定|确认|取消上传)$/.test(b.innerText.trim())), 5000);
        if (yes) yes.click();
        need(await waitFor(() => findVideoInput() && !leafText(R, /^(删除|取消上传)$/).length, 15000), '删掉后的视频上传框');
        await putVideo(F.video, findVideoInput, () => leafText(R, /^(删除|取消上传|\d+%|正在处理文件.*|上传中.*)$/).length, W);
        back();
      };
      let ready = null;
      for (let attempt = 0; ; attempt++) {
        let failed = false, lastPct = '', lastMove = Date.now();
        ready = await waitFor(() => {
          if (leafText(R, /网络出错|上传失败/).length) failed = true;
          const pct = (leafText(R, /^\d+%$/)[0] || {}).textContent || '';
          const working = pct || leafText(R, /^(取消上传|正在处理文件.*|上传中.*)$/).length;
          if (pct !== lastPct || working) { lastPct = pct; lastMove = Date.now(); if (pct) wait('等视频传完 ' + pct + (attempt ? `（第 ${attempt + 1} 次上传）` : '')); }
          // a background tab may check only once a minute and miss the flash, so also: mask on, nothing moving for 3 minutes
          if (busy() && !working && Date.now() - lastMove > 180000) failed = true;
          return failed || (R.querySelector('.vertical-cover-wrap .edit-btn') && !busy());
        }, LONG, 2000);
        if (!failed) break;
        // several big uploads at once can make this one fail at the very end ("网络出错")
        if (attempt >= 2) throw new Error('视频号那边视频传了 3 次都没传上（页面报网络出错），请删掉视频自己重新上传，或少开几个平台后点「重试这个平台」');
        wait(`视频号报上传失败，删掉视频重传（第 ${attempt + 2} 次）`);
        await reupload();
      }
      need(ready, '封面入口');
      // right after processing the page swaps in its own default covers once more, which would
      // overwrite ours: wait until the card pictures stop changing
      const CARDS = { '3:4': ['.vertical-cover-wrap', '编辑个人主页卡片'], '4:3': ['.horizon-cover-wrap', '编辑分享卡片'] };
      const pic = ratio => { const i = R.querySelector(CARDS[ratio][0] + ' img[class*=-img-size]'); return (i && i.src) || ''; };
      const sig = () => pic('3:4') + '|' + pic('4:3');
      wait('等页面换好默认封面');
      let s0 = sig(), since = Date.now();
      await waitFor(() => { const s = sig(); if (s !== s0) { s0 = s; since = Date.now(); } return s && Date.now() - since > 8000; }, 60000, 1000);
      await front();
      const dlg = title => [...R.querySelectorAll('.weui-desktop-dialog')].filter(vis).find(d => ((d.querySelector('.weui-desktop-dialog__title') || {}).innerText || '').trim() === title);
      const setOne = async ratio => {
        const [wrap, title] = CARDS[ratio];
        R.querySelector(wrap + ' .edit-btn').click();
        // the share card first asks "use this material?" in a popover; take "直接编辑" (edit directly)
        const directBtn = () => [...R.querySelectorAll('button')].find(b => vis(b) && b.innerText.trim() === '直接编辑');
        let d = await waitFor(() => dlg(title) || directBtn(), 8000);
        for (let k = 0; k < 4 && d && d.tagName === 'BUTTON'; k++) {
          await sleep(700); // the popover fades in; a click during the animation is ignored
          const b = directBtn(); if (b) b.click();
          d = await waitFor(() => dlg(title), 3000) || directBtn();
        }
        d = need(dlg(title), '「' + title + '」');
        // With a long video the dialog loads a strip of video frames and then shows the first one,
        // replacing a picture put in before that. Wait for the strip, and check afterwards that the
        // crop area holds our picture (its canvas takes the picture's proportions).
        await waitFor(() => { const k = [...d.querySelectorAll('img.key-frames')]; return k.length && k.every(i => i.complete); }, 10000, 300);
        await sleep(800);
        const aspect = await createImageBitmap(F[ratio]).then(b => b.width / b.height).catch(() => 0);
        const shown = () => { const c = [...d.querySelectorAll('canvas.cr-image')].find(vis); return c && c.width && c.height ? c.width / c.height : 0; };
        const isOurs = () => !aspect || !shown() || Math.abs(shown() - aspect) / aspect < 0.03;
        for (let k = 0; k < 3; k++) {
          const inp = need([...d.querySelectorAll('input[type=file][accept*=image]')][0] || [...R.querySelectorAll('input[type=file][accept*=image]')].find(i => vis(i.parentElement)), '封面上传框');
          putFile(inp, F[ratio], W);
          await sleep(2500);
          const crop = await waitFor(() => dlg('裁剪封面图'), 1500);
          if (crop) { const b = [...crop.querySelectorAll('button')].find(b => /^确[定认]$/.test(b.innerText.trim())); if (b) { b.click(); await sleep(2000); } }
          await sleep(1000);
          if (isOurs()) break;
        }
        if (!isOurs()) throw new Error(ratio + ' 的弹窗里选中的还是视频画面，请手动换');
        const ok = need([...d.querySelectorAll('button')].find(b => vis(b) && b.innerText.trim() === '确认'), '「确认」');
        ok.click();
        await waitFor(() => !dlg(title), 6000);
        await sleep(800);
      };
      const want = ['3:4', '4:3'].filter(r => F[r]);
      const mine = {};
      for (const ratio of want) {
        const before = pic(ratio);
        for (let k = 0; k < 2; k++) {
          await setOne(ratio);
          if (await waitFor(() => pic(ratio) && pic(ratio) !== before, 8000, 300)) break;
        }
        if (pic(ratio) === before) throw new Error(`${ratio} 放进去了，但卡片没变，请手动换`);
        mine[ratio] = pic(ratio);
      }
      // check again a little later; put back any card the page changed after us
      const redone = [];
      for (let k = 0; k < 2; k++) {
        await sleep(6000);
        const lost = want.filter(r => pic(r) !== mine[r]);
        if (!lost.length) break;
        for (const ratio of lost) { await setOne(ratio); await sleep(1500); mine[ratio] = pic(ratio); redone.push(ratio); }
      }
      const lost = want.filter(r => pic(r) !== mine[r]);
      if (lost.length) throw new Error(`${lost.join(' + ')} 被页面换回去了，请手动换`);
      return want.join(' + ') + (redone.length ? `（${[...new Set(redone)].join(' + ')} 被页面换回去过，重放了）` : '');
    });
  }

  const RUN = { bilibili, xiaohongshu, douyin, channels };

  async function run(job, files, errors) {
    if (running) return;
    running = true;
    send({ status: 'running' });
    const F = files || {};
    for (const [k, e] of Object.entries(errors || {})) mark(k === 'video' ? '读取视频' : '读取封面 ' + k, 'fail', e);
    // without the video the upload page never shows its form, so there is nothing else to fill
    if (!F.video) mark('视频', 'fail', '没读到视频，后面的都没填');
    else {
      try { await RUN[job.platform](job.texts || {}, F); }
      catch (e) { mark('出错', 'fail', String((e && e.message) || e)); }
    }
    back();
    running = false;
    const bad = steps.filter(s => s.status === 'fail').map(s => s.name);
    finalNote = !bad.length ? '都填好了。请检查后自己点发布。'
      : !F.video ? `没填上：${bad.join('、')}。处理好后点下面的「重试这个平台」。`
      : `没填上：${bad.join('、')}。请手动补上，或点下面的「重试这个平台」重来；检查后自己点发布。`;
    render();
    send({ status: 'done', summary: finalNote, note: bad.join('、') });
  }

  addEventListener('message', e => {
    const d = e.data;
    if (!d || typeof d !== 'object' || !d.hcvFill) return;
    if (d.hcvFill === 'expect' && e.source === window && !token) {
      token = d.token; extOrigin = d.extOrigin; platform = d.platform;
      steps.length = 0; mark('读取文件', 'run');
    }
    if (d.hcvFill === 'expect' && e.source === window && d.token === token) window.postMessage({ hcvFill: 'ack', token }, location.origin);
    if (d.hcvFill === 'leave' && e.source === window && token && d.token === token) {
      // start over: drop the page's "leave this page?" question, then go to the upload page
      let u; try { u = new URL(d.url); } catch { return; }
      if (u.origin !== location.origin) return;
      window.onbeforeunload = null;
      addEventListener('beforeunload', ev => ev.stopImmediatePropagation(), true);
      location.replace(u.href);
      return;
    }
    if (!token || d.token !== token || e.origin !== extOrigin) return;
    if (d.hcvFill === 'loading') mark('读取文件', 'run', d.key === 'video' ? '视频' : '封面 ' + d.key);
    if (d.hcvFill === 'job') {
      if (d.error) { mark('读取文件', 'fail', d.error); return; }
      mark('读取文件', 'ok', Object.keys(d.files || {}).map(k => k === 'video' ? '视频' : k).join(' '));
      run(d.job, d.files, d.errors);
    }
  });
})();
