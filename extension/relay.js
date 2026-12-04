// Hidden extension frame inside an upload page. Extension pages may read the review tool on
// 127.0.0.1 (host permission), web pages may not, so this frame fetches the files and hands
// them to the page as File objects with postMessage (no copy of the bytes).
(async () => {
  const token = location.hash.slice(1);
  const target = (location.ancestorOrigins && location.ancestorOrigins[0]) || '*';
  const post = m => parent.postMessage({ token, ...m }, target);
  let job;
  try { job = await chrome.runtime.sendMessage({ type: 'relayJob', token }); } catch (e) { job = null; }
  if (!job || job.error) return post({ hcvFill: 'job', error: (job && job.error) || 'no job' });
  const files = {}, errors = {};
  for (const f of job.files) {
    post({ hcvFill: 'loading', key: f.key });
    try {
      const res = await fetch(f.url);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      // Read the body in pieces and build the file from them. res.blob() has Chrome spool a big
      // download to disk, and that fails outright ("Failed to fetch") once the disk is nearly full.
      const rd = res.body.getReader(), parts = [];
      for (;;) { const { done, value } = await rd.read(); if (done) break; parts.push(value); }
      const file = new File(parts, f.name, { type: res.headers.get('content-type') || f.type });
      // a Blob that Chrome could not store only fails when read; read its last bytes now
      if (file.size) await file.slice(file.size - 1).arrayBuffer();
      files[f.key] = file;
    } catch (e) {
      const m = String((e && e.message) || e);
      errors[f.key] = /could not be read|Failed to fetch|quota|NotReadable/i.test(m) && f.key === 'video'
        ? 'Chrome 存不下这个视频，多半是电脑磁盘快满了（每个平台各要一份视频大小的空间）。清出空间后点下面的「重试这个平台」'
        : m;
    }
  }
  post({ hcvFill: 'job', job: { platform: job.platform, texts: job.texts }, files, errors });
})();
