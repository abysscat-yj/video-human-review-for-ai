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
      const b = await res.blob();
      files[f.key] = new File([b], f.name, { type: b.type || f.type });
    } catch (e) {
      errors[f.key] = String((e && e.message) || e);
    }
  }
  post({ hcvFill: 'job', job: { platform: job.platform, texts: job.texts }, files, errors });
})();
