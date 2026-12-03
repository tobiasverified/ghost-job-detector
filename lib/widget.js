(function (root, factory) {
  function widgetCopyIsLive() {
    try {
      return typeof root.__GHD_WIDGET_LIVE__ === 'function' && root.__GHD_WIDGET_LIVE__() === true;
    } catch {
      return false;
    }
  }

  // A second injection into a copy whose chrome still works keeps that widget.
  // A reload leaves the old copy's chrome dead, so this copy takes the page.
  if (root.GhdWidget?.analyze && widgetCopyIsLive()) {
    const instance = root.__GHD_INSTANCE__;
    let nodes = [];

    try {
      nodes = typeof document !== 'undefined' ? [...document.querySelectorAll('#ghd-widget-host')] : [];
    } catch {
      nodes = [];
    }

    nodes.forEach((node) => {
      if (node.getAttribute?.('data-ghd-instance') !== instance) {
        try {
          node.remove();
        } catch {
          // Already detached.
        }
      }
    });

    return;
  }

  const INSTANCE_ID = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`.replace(/[^a-z0-9]/gi, '');
  root.__GHD_INSTANCE__ = INSTANCE_ID;

  function thisCopyIsLive() {
    try {
      return Boolean(chrome.runtime?.id) && root.__GHD_INSTANCE__ === INSTANCE_ID;
    } catch {
      return false;
    }
  }

  root.__GHD_WIDGET_LIVE__ = thisCopyIsLive;
  root.__GHD_COPY_LIVE__ = thisCopyIsLive;

  function sweepForeignElements() {
    let nodes = [];

    try {
      nodes = document.querySelectorAll('#ghd-widget-host, .ghd-badge, style[data-ghd-instance], [data-ghd-instance]');
    } catch {
      return;
    }

    for (const node of nodes) {
      if (node.getAttribute?.('data-ghd-instance') !== INSTANCE_ID) {
        try {
          node.remove();
        } catch {
          // Already detached.
        }
      }
    }
  }

  sweepForeignElements();

  const api = factory(INSTANCE_ID);

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }

  root.GhdWidget = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (INSTANCE_ID) {
  const POSITION_KEY = 'ghd_widget_pos';
  const EXPANDED_KEY = 'ghd_widget_expanded';
  const JOB_AGE_KEY = 'ghd_job_id_ages';
  // Main check. analyze-job starts immediately and aborts at 12s. vercel.json
  // maxDuration is 15s, above that abort. Reposts are a second request: up to
  // 1s waiting for DuckDuckGo HTML, then job-reposts aborts at 10s.
  const ENRICH_WAIT_MS = 18000;
  const REPOST_WAIT_MS = 16000;
  const IDENTITY_WAIT_MS = 10000;
  let host = null;
  let shadow = null;
  let requestId = 0;
  let expanded = true;
  let expandedTouched = false;
  let shown = '';
  let latest = null;
  let checking = false;
  let localJob = null;
  let pendingCompany = '';
  let identityFlight = null;
  let localRequest = 0;
  let localNote = '';
  // Full checks by job, so moving to another posting does not throw away a
  // check that is still running; its result is shown on coming back.
  const CHECKS_KEPT = 30;
  const checks = new Map();
  let currentKey = '';
  // A check whose reviews timed out is rerun once, about 5s later. The server
  // keeps that result only 30s, so the rerun asks Glassdoor again.
  const REVIEWS_RERUN_MS = 5000;
  const reviewsRerunKeys = new Set();
  // A reload or update leaves this script running after chrome.* starts failing.
  const CONTEXT_CHECK_MS = 2000;
  let contextTornDown = false;
  const pendingTimers = new Set();
  const removeListeners = [];
  const nativeSetTimeout = globalThis.setTimeout.bind(globalThis);
  const nativeSetInterval = globalThis.setInterval.bind(globalThis);
  const nativeClearTimeout = globalThis.clearTimeout.bind(globalThis);
  const nativeClearInterval = globalThis.clearInterval.bind(globalThis);

  function extensionContextInvalidated(error) {
    return /extension context invalidated/i.test(String(error?.message || error || ''));
  }

  function extensionContextAlive() {
    try {
      return Boolean(chrome.runtime?.id);
    } catch {
      return false;
    }
  }

  function setTimeout(fn, delay, ...args) {
    if (contextTornDown) {
      return 0;
    }

    const id = nativeSetTimeout(() => {
      pendingTimers.delete(id);

      if (!contextTornDown) {
        fn(...args);
      }
    }, delay);
    pendingTimers.add(id);

    if (typeof id?.unref === 'function') {
      id.unref();
    }

    return id;
  }

  function clearTimeout(id) {
    pendingTimers.delete(id);

    try {
      nativeClearTimeout(id);
    } catch {
      // The timer already fired.
    }
  }

  function setInterval(fn, delay, ...args) {
    if (contextTornDown) {
      return 0;
    }

    const id = nativeSetInterval(() => {
      if (!contextTornDown) {
        fn(...args);
      }
    }, delay);
    pendingTimers.add(id);

    if (typeof id?.unref === 'function') {
      id.unref();
    }

    return id;
  }

  function clearInterval(id) {
    pendingTimers.delete(id);

    try {
      nativeClearInterval(id);
    } catch {
      // The timer is already cleared.
    }
  }

  function listen(target, type, handler, options) {
    if (!target || typeof target.addEventListener !== 'function') {
      return;
    }

    try {
      target.addEventListener(type, handler, options);
      removeListeners.push(() => {
        try {
          target.removeEventListener(type, handler, options);
        } catch {
          // The node is already gone.
        }
      });
    } catch {
      // The page still works without this listener.
    }
  }

  function stamp(node) {
    if (typeof node?.setAttribute === 'function') {
      node.setAttribute('data-ghd-instance', INSTANCE_ID);
    }
  }

  function removeOwnElements() {
    let nodes = [];

    try {
      nodes = document.querySelectorAll(`[data-ghd-instance="${INSTANCE_ID}"]`);
    } catch {
      return;
    }

    for (const node of nodes) {
      try {
        node.remove();
      } catch {
        // Already detached.
      }
    }
  }

  function teardownExtensionContext() {
    if (contextTornDown) {
      return;
    }

    contextTornDown = true;

    try {
      removeOwnElements();
    } catch {
      // Removal is best-effort.
    }

    try {
      for (const id of [...pendingTimers]) {
        try {
          nativeClearTimeout(id);
        } catch {
          // Not a timeout.
        }

        try {
          nativeClearInterval(id);
        } catch {
          // Not an interval.
        }
      }

      pendingTimers.clear();
    } catch {
      // Timers are abandoned with the dead context.
    }

    try {
      for (const remove of [...removeListeners]) {
        try {
          remove();
        } catch {
          // The listener is already gone.
        }
      }

      removeListeners.length = 0;
    } catch {
      // Listeners are abandoned with the dead context.
    }
  }

  function callChrome(fn) {
    try {
      const result = fn();

      if (result && typeof result.then === 'function') {
        return result.then(
          (value) => value,
          (error) => {
          if (extensionContextInvalidated(error)) {
            teardownExtensionContext();
            return undefined;
          }

          throw error;
        }
      );
    }

    return result;
  } catch (error) {
    if (extensionContextInvalidated(error)) {
      teardownExtensionContext();
      return undefined;
    }

    throw error;
  }
}

  function watchExtensionContext() {
    setInterval(() => {
      if (!extensionContextAlive()) {
        teardownExtensionContext();
      }
    }, CONTEXT_CHECK_MS);
  }

  function jobKey(job) {
    return String(job?.jobId || job?.url || `${job?.title || ''}|${job?.company || ''}`);
  }

  function rememberCheck(key, entry) {
    checks.delete(key);
    checks.set(key, entry);

    while (checks.size > CHECKS_KEPT) {
      checks.delete(checks.keys().next().value);
    }
  }

  function heuristics() {
    return globalThis.GhostJobHeuristics;
  }

  function positiveCount(value) {
    const count = Number(value);
    return Number.isFinite(count) && count > 0 ? count : null;
  }

  function selectWorkforce(remoteHiring, localWorkforce) {
    const remote = remoteHiring || {};
    const local = localWorkforce || {};
    const employees = positiveCount(remote.employees) || positiveCount(local.employees);
    const openRoles = positiveCount(local.openRoles) || positiveCount(remote.openRoles);
    const source = positiveCount(remote.employees) ? (remote.employeeSource || 'search') : (local.employeeSource || null);

    if (remote.available !== true && remote.openRoles == null && remote.label && remote.label !== 'Unavailable') {
      return { ...remote, score: 0 };
    }

    if (!positiveCount(local.openRoles) && remote.openJobsLowerBound && employees && openRoles) {
      return {
        available: true,
        score: 0,
        ratio: remote.ratio ?? null,
        employees,
        openRoles,
        label: remote.label || '',
        detail: remote.detail || '',
        tooltip: remote.tooltip || remote.detail || '',
        lowerBound: Boolean(remote.lowerBound),
        openJobsLowerBound: true,
        estimated: Boolean(remote.estimated),
        employeeLabel: remote.employeeLabel || null,
        employeeSource: remote.employeeSource || source,
        openJobsEstimated: Boolean(remote.openJobsEstimated),
        openJobsSourceUrl: remote.openJobsSourceUrl || '',
        employeeDiscrepancy: remote.employeeDiscrepancy || '',
        employeeSourceUrl: remote.employeeSourceUrl || ''
      };
    }

    if (employees && openRoles) {
      const signal = heuristics().analyzeWorkforceSignal({
        employeeCountEstimate: employees,
        openJobsCount: openRoles,
        employeeSource: source,
        employeeLabel: remote.employeeLabel,
        employeesLowerBound: remote.employeeSource === 'wikidata'
          ? false
          : Boolean(remote.employeesLowerBound || remote.lowerBound)
      });
      const label = remote.openJobsEstimated
        ? String(signal.label || '').replace(' open roles', ' open roles (estimated)')
        : signal.label;

      return {
        ...signal,
        label,
        estimated: remote.employeeSource === 'wikidata' ? false : Boolean(remote.estimated),
        employeeLabel: remote.employeeLabel || null,
        employeeSource: remote.employeeSource || source,
        openJobsEstimated: Boolean(remote.openJobsEstimated),
        openJobsSourceUrl: remote.openJobsSourceUrl || '',
        employeeDiscrepancy: remote.employeeDiscrepancy || '',
        employeeSourceUrl: remote.employeeSourceUrl || ''
      };
    }

    if (local.available) {
      return local;
    }

    return remote.employees ? remote : local;
  }

  async function jobAgePairs(job) {
    const stored = await storageGet([JOB_AGE_KEY]);
    const saved = Array.isArray(stored?.[JOB_AGE_KEY]) ? stored[JOB_AGE_KEY] : [];
    const api = heuristics();

    if (!api?.rememberJobAge || !job?.jobId || !job?.postedLabel) {
      return saved;
    }

    const next = api.rememberJobAge(saved, job.jobId, job.postedLabel, Date.now());

    try {
      await callChrome(() => chrome.storage.local.set({ [JOB_AGE_KEY]: next }));
    } catch {
      // The row can still use the in-memory pairs.
    }

    return next;
  }

  // A factor the deadline cut off is shown as unavailable, with the server's
  // own explanation. It is not fed into a local score.
  function timedOutFactor(factor) {
    if (!factor?.timedOut) {
      return factor;
    }

    return {
      ...factor,
      unavailable: true,
      available: false,
      detected: false,
      pending: false,
      score: 0,
      employees: null,
      openRoles: null,
      ratio: null,
      rating: null,
      detail: factor.detail || ''
    };
  }

  const CHECKING_ROWS = [
    ['layoffs', 'Recent Layoffs'],
    ['reviews', 'Company Reviews'],
    ['hiringRatio', 'Company size'],
    ['reposts', 'Reposts']
  ];

  function markStillCheckingRows(factors, remote) {
    const pending = new Set(
      CHECKING_ROWS
        .filter(([key]) => remote?.factors?.[key]?.timedOut)
        .map(([, label]) => label)
    );

    return (factors || []).map((factor) => (pending.has(factor.label)
      ? { ...factor, value: 'Still checking, try again in a few seconds', detail: '', entries: [], href: '', indicator: null }
      : factor));
  }

  function mergeRemote(local, remote, idDates, job) {
    const withheld = remote.scoreWithheld === true;
    const partial = remote.partial === true;
    const vagueness = remote.factors?.vagueness || local.evidence.vagueness;
    const layoffRaw = remote.factors?.layoffs || local.evidence.layoff;
    const reviewsRaw = remote.factors?.reviews || local.evidence.reviews;
    const repostsRaw = heuristics().withoutSelfMatches({
      ...(remote.factors?.reposts || local.evidence.reposts),
      idDates: Array.isArray(idDates) ? idDates : [],
      jobId: job?.jobId || '',
      url: job?.url || '',
      jobTitle: job?.title || ''
    });
    const hiring = remote.factors?.hiringRatio;
    const workforceRaw = selectWorkforce(hiring, local.evidence?.workforce);
    const serverScore = Number(remote.ghostScore);
    const scoredPartial = partial && !withheld && Number.isFinite(serverScore);
    const blankUnfinished = withheld || (partial && !scoredPartial);
    const layoff = blankUnfinished ? timedOutFactor(layoffRaw) : layoffRaw;
    const reviews = blankUnfinished ? timedOutFactor(reviewsRaw) : reviewsRaw;
    const reposts = blankUnfinished ? timedOutFactor(repostsRaw) : repostsRaw;
    const workforce = blankUnfinished && hiring?.timedOut
      ? timedOutFactor({ ...workforceRaw, timedOut: true, detail: hiring.detail || workforceRaw?.detail || '' })
      : workforceRaw;
    // A withheld check has no score. A partial check shows the server's number.
    // Neither one is rebuilt from the factors that happened to arrive.
    const score = withheld
      ? { score: null, label: '' }
      : partial
        ? {
          score: Number.isFinite(serverScore) ? serverScore : null,
          label: Number.isFinite(serverScore) ? heuristics().classifyScore(serverScore).label : (remote.label || '')
        }
        : heuristics().calculateGhostScore({
          vagueness,
          layoff,
          workforce,
          reviews,
          reposts
        });
    const built = heuristics().buildFactors(vagueness, layoff, workforce, reviews, reposts);
    const rows = scoredPartial ? markStillCheckingRows(built, remote) : built;

    return {
      score,
      scoreWithheld: withheld,
      partial,
      informativeCount: heuristics().informativeFactorCount({ layoff, reviews, workforce, reposts }),
      hasScoreEvidence: heuristics().hasScoreEvidence({ layoff, reviews, workforce, reposts }),
      factors: remote.payCompareEnabled === true
        ? appendPay(rows, job)
        : rows.filter((factor) => factor.label !== 'Pay vs market'),
      payCompareEnabled: remote.payCompareEnabled === true,
      careers: remote.careers?.show ? remote.careers : null,
      careersChecked: remote.careersChecked !== false
    };
  }

  function colorFor(score) {
    if (score <= 34) return '#10b981';
    if (score <= 49) return '#f59e0b';
    return '#ef4444';
  }

  function ensureHost() {
    if (contextTornDown) {
      return;
    }

    if (host?.isConnected) {
      document.querySelectorAll('#ghd-widget-host').forEach((node) => {
        if (node !== host) {
          node.remove();
        }
      });
      return;
    }

    document.querySelectorAll('#ghd-widget-host').forEach((node) => node.remove());

    host = document.createElement('div');
    host.id = 'ghd-widget-host';
    stamp(host);
    Object.assign(host.style, {
      position: 'fixed',
      bottom: '16px',
      right: '16px',
      zIndex: '999999',
      width: '280px'
    });
    shadow = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    stamp(style);
    style.textContent = `
      :host { all: initial; }
      .panel {
        font: 13px/1.4 system-ui, sans-serif;
        color: #e2e8f0;
        background: #1e293b;
        border: 1px solid #334155;
        border-radius: 12px;
        padding: 12px;
        max-height: 70vh;
        overflow-y: auto;
      }
      .bar { display: flex; align-items: center; gap: 8px; cursor: grab; }
      .bar svg { width: 16px; height: 16px; flex: none; display: block; }
      .title { font-weight: 650; flex: 1; }
      a { color: #93c5fd; }
      button {
        font: inherit;
        color: #e2e8f0;
        background: #334155;
        border: 0;
        border-radius: 8px;
        padding: 4px 8px;
        cursor: pointer;
      }
      .score-row { display: flex; align-items: center; flex-wrap: wrap; gap: 12px; margin-top: 10px; }
      .note { display: block; color: #94a3b8; font-size: 12px; margin-top: 2px; }
      .pending { color: #94a3b8; }
      .ring { width: 72px; height: 72px; }
      .number { font-size: 22px; font-weight: 700; }
      .label { color: #94a3b8; }
      .repost-ages, .repost-note { display: block; }
      .spinner {
        width: 22px; height: 22px; margin: 12px auto;
        border: 3px solid #334155; border-top-color: #94a3b8;
        border-radius: 50%; animation: spin .8s linear infinite;
      }
      @keyframes spin { to { transform: rotate(360deg); } }
      ul { list-style: none; margin: 10px 0 0; padding: 0; }
      li { padding: 6px 0; border-top: 1px solid #334155; }
      .factor-label { display: block; color: #94a3b8; }
      .factor-head { display: flex; align-items: flex-start; gap: 8px; }
      .factor-head > span { flex: 1; }
      .why { margin-left: auto; background: transparent; color: #94a3b8; padding: 0 2px; }
      .explain { display: none; }
      .explain.open { display: block; }
      .explain .label { display: block; }
    `;
    shadow.append(style, document.createElement('div'));
    document.documentElement.appendChild(host);
    setupDrag();
    loadPosition();
  }

  function panel() {
    return shadow.querySelector('div');
  }

  function rememberExpanded(next) {
    expanded = next;
    expandedTouched = true;

    try {
      const write = callChrome(() => chrome.storage.local.set({ [EXPANDED_KEY]: expanded }));

      if (write && typeof write.catch === 'function') {
        write.catch((error) => {
          console.error('[GHD] widget preference was not saved', error);
        });
      }
    } catch {
      // The choice still applies for this page view.
    }
  }

  async function loadPosition() {
    try {
      const stored = await callChrome(() => chrome.storage.local.get([POSITION_KEY, EXPANDED_KEY]));
      const pos = stored[POSITION_KEY];

      if (Number.isFinite(pos?.left) && Number.isFinite(pos?.top)) {
        host.style.left = `${pos.left}px`;
        host.style.top = `${pos.top}px`;
        host.style.right = 'auto';
        host.style.bottom = 'auto';
      }

      if (!expandedTouched && typeof stored[EXPANDED_KEY] === 'boolean' && stored[EXPANDED_KEY] !== expanded) {
        expanded = stored[EXPANDED_KEY];

        if (shown === 'score') {
          renderScore(latest);
        } else if (shown === 'local') {
          renderLocal(localJob, latest, localRequest, localNote);
        }
      }
    } catch {
      // The widget still opens at the default corner, expanded.
    }
  }

  function escapeHtml(value) {
    return String(value || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function setupDrag() {
    let origin = null;

    listen(host, 'pointerdown', (event) => {
      const path = event.composedPath();

      if (!path.some((node) => node?.classList?.contains('bar'))) {
        return;
      }

      const rect = host.getBoundingClientRect();
      origin = { x: event.clientX, y: event.clientY, left: rect.left, top: rect.top };
      host.setPointerCapture(event.pointerId);
    });

    listen(host, 'pointermove', (event) => {
      if (!origin) {
        return;
      }

      host.style.left = `${origin.left + event.clientX - origin.x}px`;
      host.style.top = `${origin.top + event.clientY - origin.y}px`;
      host.style.right = 'auto';
      host.style.bottom = 'auto';
    });

    listen(host, 'pointerup', async () => {
      if (!origin) {
        return;
      }

      origin = null;
      const rect = host.getBoundingClientRect();

      try {
        await callChrome(() => chrome.storage.local.set({
          [POSITION_KEY]: { left: rect.left, top: rect.top }
        }));
      } catch {
        // Position is kept for this page view.
      }
    });
  }

  const GHOST_BODY = 'M12 2.2c-4.2 0-7.4 3.3-7.4 7.4V20.8c0 .7.8 1 1.3.5l1.8-1.8c.4-.4 1.1-.4 1.5 0l1.6 1.6c.4.4 1 .4 1.4 0l1.6-1.6c.4-.4 1.1-.4 1.5 0l1.6 1.6c.4.4 1 .4 1.4 0l1.8-1.8c.5-.5 1.3-.2 1.3.5V9.6c0-4.1-3.2-7.4-7.4-7.4z';

  function ghostSvg(size) {
    return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" aria-hidden="true"><path fill="#ffffff" d="${GHOST_BODY}"></path><circle cx="9" cy="10" r="1.25" fill="#1e293b"></circle><circle cx="15" cy="10" r="1.25" fill="#1e293b"></circle></svg>`;
  }

  function titleBar() {
    return `<div class="bar">${ghostSvg(16)}<span class="title">Ghost Job Detector</span></div>`;
  }

  function renderLoading() {
    ensureHost();
    shown = 'loading';
    panel().innerHTML = `
      <div class="panel">
        ${titleBar()}
        <div class="spinner" role="status" aria-label="Analyzing this job"></div>
        <p class="label">Analyzing this job…</p>
      </div>
    `;
  }

  function explainLines(factor) {
    return (Array.isArray(factor?.explain) ? factor.explain : []).filter(Boolean).slice(0, 3);
  }

  function whyControl(lines) {
    if (!lines.length) {
      return { button: '', notes: '' };
    }

    return {
      button: '<button type="button" class="why" id="ghd-why" aria-expanded="false" aria-label="Why this description score">▸</button>',
      notes: `<div class="explain">${lines.map((line) => `<span class="label">${escapeHtml(line)}</span>`).join('')}</div>`
    };
  }

  function bindWhy() {
    listen(shadow.getElementById('ghd-why'), 'click', (event) => {
      const button = event.currentTarget;
      const open = button.getAttribute('aria-expanded') !== 'true';
      button.setAttribute('aria-expanded', open ? 'true' : 'false');
      button.textContent = open ? '▾' : '▸';
      button.parentElement?.nextElementSibling?.classList.toggle('open', open);
    });
  }

  function factorMarkup(factor) {
    const tooltip = factor.tooltip ? ` title="${escapeHtml(factor.tooltip)}"` : '';
    const entries = Array.isArray(factor.entries) ? factor.entries : [];
    const entryMarkup = entries.length
      ? `<span class="label repost-ages">${entries.map((entry) => {
        const link = entry.href
          ? ` <a href="${escapeHtml(entry.href)}" target="_blank" rel="noreferrer" title="${escapeHtml(entry.title || 'This posting may have been removed.')}">${escapeHtml(entry.linkLabel || 'source')}</a>`
          : '';

        return `${escapeHtml(entry.text || '')}${link}`;
      }).join(', ')}</span>`
      : '';
    const detail = factor.detail
      ? `<span class="label repost-note">${escapeHtml(factor.detail)}</span>`
      : '';
    const link = !entries.length && factor.href
      ? ` <a href="${escapeHtml(factor.href)}" target="_blank" rel="noreferrer">${escapeHtml(factor.linkLabel || 'source')}</a>`
      : '';
    const why = whyControl(explainLines(factor));

    return `<li${tooltip}><div class="factor-head"><span><span class="factor-label">${escapeHtml(factor.label)}</span>${escapeHtml(factor.value || '')}${entryMarkup}${detail}${link}</span>${why.button}</div>${why.notes}</li>`;
  }

  function scoreMarkup(analysis, { note = '', action = '' } = {}) {
    const rawScore = Number(analysis?.score?.score);
    const score = Number.isFinite(rawScore) ? rawScore : 0;
    const classified = Number.isFinite(rawScore) ? heuristics().classifyScore(score) : null;
    const label = String(classified?.label || analysis?.score?.label || '').split(': ').pop();
    const color = colorFor(score);
    const radius = 28;
    const circumference = 2 * Math.PI * radius;
    const offset = circumference - (score / 100) * circumference;
    const withheld = analysis?.scoreWithheld === true;
    const waiting = analysis?.scorePending === true;
    const enough = !waiting && !withheld && analysis?.hasScoreEvidence === true;
    const careers = analysis?.careers?.show
      ? `<li title="${escapeHtml(analysis.careers.tooltip || '')}"><div class="factor-head"><span>${escapeHtml(analysis.careers.text || '⚠️ Not found on the company\'s careers board')}</span></div></li>`
      : '';
    const factors = expanded
      ? `<ul>${(analysis.factors || []).map(factorMarkup).join('')}${careers}</ul>`
      : '';
    const ring = enough
      ? `<circle cx="36" cy="36" r="${radius}" fill="none" stroke="#334155" stroke-width="6"></circle>
            <circle cx="36" cy="36" r="${radius}" fill="none" stroke="${color}" stroke-width="6"
              stroke-dasharray="${circumference}" stroke-dashoffset="${offset}"
              stroke-linecap="round" transform="rotate(-90 36 36)"></circle>`
      : '<circle cx="36" cy="36" r="28" fill="none" stroke="#334155" stroke-width="6"></circle>';
    const scoreLine = `<div class="number">${score}</div><div class="label">${escapeHtml(label)}</div>`;
    const readout = withheld
      ? '<div class="label">Some checks took too long</div>'
      : waiting
        ? '<div class="label">Checking...</div>'
        : enough
          ? scoreLine
          : '<div class="label">Not enough data to score</div>';
    const retry = (withheld || analysis?.partial === true) && !waiting && !analysis?.retrying
      ? '<button type="button" id="ghd-retry">Try again</button>'
      : '';

    return `
      <div class="panel">
        ${titleBar()}
        <div class="score-row">
          <svg class="ring" viewBox="0 0 72 72" aria-hidden="true">
            ${ring}
          </svg>
          <div>
            ${readout}
            ${note}
          </div>
          <button type="button" id="ghd-expand">${expanded ? 'Hide' : 'Expand'}</button>
          ${retry}
          ${action}
        </div>
        ${factors}
      </div>
    `;
  }

  function renderUnread() {
    ensureHost();
    shown = 'unread';
    latest = null;
    panel().innerHTML = `
      <div class="panel">
        ${titleBar()}
        <p class="label">Unable to read this posting</p>
      </div>
    `;
  }

  // Shown when the page reader found no job after its last retry.
  function showReadFailure() {
    ensureHost();
    requestId += 1;
    shown = 'readFailed';
    latest = null;
    panel().innerHTML = `
      <div class="panel">
        ${titleBar()}
        <p class="label" role="status">Couldn't read this job. Try reloading the page.</p>
      </div>
    `;
  }

  function renderScore(analysis) {
    ensureHost();
    shown = 'score';
    checking = analysis?.scorePending === true || analysis?.retrying === true;
    latest = analysis;
    panel().innerHTML = scoreMarkup(analysis);
    bindWhy();
    listen(shadow.getElementById('ghd-expand'), 'click', () => {
      rememberExpanded(!expanded);
      renderScore(latest);
    });
    listen(shadow.getElementById('ghd-retry'), 'click', () => {
      const state = checks.get(currentKey);

      if (!state?.job || state.analysis?.retrying || state.analysis?.scorePending) {
        return;
      }

      const next = { ...state.analysis, retrying: true };
      rememberCheck(currentKey, { ...state, analysis: next });
      renderScore(next);
      runFullCheck(state.job, state.local, true);
    });
  }

  function factorItem(label, value, detail, pending, tooltip = '', explain = []) {
    const title = tooltip ? ` title="${escapeHtml(tooltip)}"` : '';
    const extra = detail ? ` <span class="label">${escapeHtml(detail)}</span>` : '';
    const why = whyControl(explainLines({ explain }));
    return `<li class="${pending ? 'pending' : ''}"${title}><div class="factor-head"><span><span class="factor-label">${escapeHtml(label)}</span>${escapeHtml(value)}${extra}</span>${why.button}</div>${why.notes}</li>`;
  }

  function readPostedPay(job) {
    const snippet = heuristics()?.salarySnippet?.(job?.description, job?.salary) || '';
    const parsed = globalThis.GhdPay?.parsePostedPay?.(snippet) || { ok: false, comparable: false, listed: '' };

    return { ...parsed, snippet };
  }

  // Display only. The score functions never receive this row.
  function payFactor(job, result) {
    const posted = readPostedPay(job);

    if (!posted.ok) {
      return { label: 'Pay vs market', value: 'Salary not listed', detail: '', score: 0 };
    }

    if (result?.compared && result.text) {
      return {
        label: 'Pay vs market',
        value: result.text,
        detail: result.note || '',
        score: 0
      };
    }

    return { label: 'Pay vs market', value: posted.listed, detail: '', score: 0 };
  }

  function appendPay(factors, job) {
    const row = payFactor(job, checks.get(jobKey(job))?.payResult);

    return [...(factors || []).filter((factor) => factor.label !== 'Pay vs market'), row];
  }

  function localFactorList(local, job) {
    const evidence = local?.evidence || {};
    const built = heuristics().buildFactors(
      evidence.vagueness,
      { unavailable: true, detected: false, score: 0 },
      evidence.workforce,
      { unavailable: true, rating: null, score: 0 },
      { unavailable: true, available: false, score: 0 }
    );
    const clarity = built.find((factor) => factor.label === 'Description Clarity');
    const workforce = evidence.workforce?.available
      ? built.find((factor) => factor.label === 'Company size')
      : null;
    const pending = (label) => factorItem(label, 'Not checked yet', '', true);

    return [
      factorItem(clarity?.label || 'Description Clarity', clarity?.value || 'Unknown', clarity?.detail || '', false, '', clarity?.explain),
      workforce
        ? factorItem(workforce.label, workforce.value, workforce.detail, false, workforce.tooltip)
        : pending('Company size'),
      pending('Recent Layoffs'),
      pending('Company Reviews'),
      pending('Reposts')
    ].join('');
  }

  function inviteFailureNote(error) {
    const code = String(error?.message || error || '');

    if (code === 'invite_required') {
      return 'An invite key is required. Add it in the extension popup.';
    }

    if (code === 'invite_invalid') {
      return 'That invite key was not accepted. Check it in the extension popup.';
    }

    return '';
  }

  function renderLocal(job, local, id, note = '') {
    ensureHost();
    shown = 'local';
    latest = local;
    localJob = job;
    localRequest = id;
    localNote = note;
    const action = checking
      ? '<span class="label">Checking…</span>'
      : '<button type="button" id="ghd-full">Run full check</button>';
    const factors = expanded ? `<ul>${localFactorList(local, job)}</ul>` : '';
    const retry = note ? `<span class="note">${escapeHtml(note)}</span>` : '';

    panel().innerHTML = `
      <div class="panel">
        ${titleBar()}
        <div class="score-row">
          <svg class="ring" viewBox="0 0 72 72" aria-hidden="true">
            <circle cx="36" cy="36" r="28" fill="none" stroke="#334155" stroke-width="6"></circle>
          </svg>
          <div>
            <div class="number pending">—</div>
            <div class="label">Not yet checked</div>
            ${retry}
          </div>
          <button type="button" id="ghd-expand">${expanded ? 'Hide' : 'Expand'}</button>
          ${action}
        </div>
        ${factors}
      </div>
    `;
    bindWhy();
    listen(shadow.getElementById('ghd-expand'), 'click', () => {
      rememberExpanded(!expanded);
      renderLocal(localJob, latest, localRequest, localNote);
    });
    listen(shadow.getElementById('ghd-full'), 'click', () => {
      const button = shadow.getElementById('ghd-full');

      if (!button || checking) {
        return;
      }

      checking = true;
      button.disabled = true;
      const pending = document.createElement('span');
      pending.className = 'label';
      pending.textContent = 'Checking…';
      button.replaceWith(pending);
      runFullCheck(localJob || job, local);
    });
  }

  function trackIdentity(promise) {
    const flight = Promise.resolve(promise).then((value) => value, () => null);
    identityFlight = flight;
    flight.finally(() => {
      if (identityFlight === flight) {
        identityFlight = null;
      }
    });
    return flight;
  }

  function awaitIdentity(flight) {
    if (!flight) {
      return Promise.resolve();
    }

    return Promise.race([
      flight,
      new Promise((resolve) => setTimeout(resolve, IDENTITY_WAIT_MS))
    ]);
  }

  // Reviews hit the server's deadline, or the Glassdoor call timed out and
  // the fallback found nothing.
  function reviewsTimedOut(remoteAnalysis) {
    const reviews = remoteAnalysis?.factors?.reviews;
    const listed = Array.isArray(remoteAnalysis?.timedOut) && remoteAnalysis.timedOut.includes('reviews');
    return Boolean(reviews?.timedOut || reviews?.glassdoorTimedOut || listed);
  }

  // One automatic rerun per job, as a refresh, the same as "Try again". It
  // runs only if that job is still on screen and no check is running for it.
  function scheduleReviewsRerun(key) {
    if (reviewsRerunKeys.has(key)) {
      return;
    }

    reviewsRerunKeys.add(key);
    setTimeout(() => {
      const state = checks.get(key);

      if (key !== currentKey || state?.status !== 'done' || !state.job) {
        return;
      }

      if (state.analysis?.retrying || state.analysis?.scorePending) {
        return;
      }

      console.info('[GHD] reviews timed out, rerunning check', { company: state.job.company });
      // autoRerun keeps this analysis on screen if the rerun itself fails.
      const next = state.analysis ? { ...state.analysis, retrying: true, autoRerun: true } : state.analysis;
      rememberCheck(key, { ...state, analysis: next });

      if (next) {
        renderScore(next);
      }

      runFullCheck(state.job, state.local, true);
    }, REVIEWS_RERUN_MS);
  }

  // The check belongs to the job it was started on. It always finishes and is
  // remembered; it is drawn only while that job is the one on screen.
  async function runFullCheck(job, local, refresh = false) {
    const key = jobKey(job);
    const clicked = performance.now();
    // Taken now: by the time it settles, identityFlight may belong to another job.
    const flight = identityFlight;
    const identityPending = Boolean(flight);
    const previous = checks.get(key);
    const kept = previous?.analysis;
    rememberCheck(key, { status: 'running', job, local, analysis: kept });

    try {
      const identity = await awaitIdentity(flight);
      const identityWaitMs = Math.round(performance.now() - clicked);
      const current = key === currentKey && localJob ? localJob : job;
      const named = identity?.ready && identity.company
        ? { ...current, company: identity.company }
        : current;

      if (key === currentKey && named !== localJob) {
        localJob = named;
      }

      const capturedHeadcount = await capturedHeadcountFor(named);
      const remotePromise = sendEnrichment(named, capturedHeadcount, refresh);
      const repostPromise = requestReposts(named);
      const remote = await remotePromise;

      if (!remote?.ok || !remote.analysis) {
        throw new Error(remote?.error || 'ENRICH_FAILED');
      }

      const idDates = await jobAgePairs(named);
      let careersNotice = remote.analysis.careers?.show ? remote.analysis.careers : null;
      const partial = withPendingReposts(mergeRemote(local, {
        ...remote.analysis,
        factors: {
          ...(remote.analysis.factors || {}),
          reposts: { pending: true, score: 0, unavailable: true, available: false, matches: [] }
        }
      }, idDates, named));
      rememberCheck(key, { status: 'partial', job: named, local, analysis: partial });

      if (key === currentKey) {
        renderScore(partial);
      }

      if (remote.analysis.careersChecked === false) {
        requestCareers(named).then((notice) => {
          if (!notice?.show) {
            return;
          }

          careersNotice = notice;
          const state = checks.get(key);

          if (!state?.analysis) {
            return;
          }

          const next = { ...state.analysis, careers: notice, careersChecked: true };
          rememberCheck(key, { ...state, analysis: next });

          if (key === currentKey) {
            renderScore(next);
          }
        }).catch(() => {});
      }

      if (remote.analysis.payCompareEnabled === true) {
        beginPayComparison(key, named);
      }

      const serverReposts = remote.analysis.factors?.reposts;
      const unfinished = { unavailable: true, available: false, score: 0, detail: 'Repost check did not finish.' };
      let reposts = serverReposts?.pending ? unfinished : (serverReposts || unfinished);
      let repostTiming = {};

      try {
        const repostRemote = await repostPromise;
        const repostsFactor = repostRemote?.reposts || repostRemote?.analysis?.factors?.reposts;

        if (repostRemote?.ok && repostsFactor) {
          reposts = repostsFactor;
          repostTiming = repostRemote.clientTiming || repostRemote.analysis?.clientTiming || {};
        }
      } catch {
        reposts = serverReposts?.pending ? unfinished : (serverReposts || unfinished);
      }

      const analysis = {
        ...mergeRemote(local, {
          ...remote.analysis,
          careers: careersNotice,
          careersChecked: true,
          factors: {
            ...(remote.analysis.factors || {}),
            reposts
          }
        }, idDates, named),
        careers: careersNotice
      };
      console.info('[GHD] full check timing', {
        company: named.company,
        totalMs: Math.round(performance.now() - clicked),
        identityPending,
        identityWaitMs,
        serverCached: Boolean(remote.analysis.cached),
        shownOnFinish: key === currentKey,
        main: remote.analysis.clientTiming || {},
        reposts: repostTiming
      });
      const keptPay = checks.get(key);
      rememberCheck(key, {
        status: 'done',
        job: named,
        local,
        analysis,
        payStarted: keptPay?.payStarted === true,
        payResult: keptPay?.payResult || null
      });

      if (key === currentKey) {
        renderScore(analysis);
      }

      if (reviewsTimedOut(remote.analysis)) {
        scheduleReviewsRerun(key);
      }
    } catch (error) {
      const inviteNote = inviteFailureNote(error);

      if (inviteNote) {
        rememberCheck(key, { status: 'invite', job, local, note: inviteNote });

        if (key === currentKey) {
          checking = false;
          renderLocal(job, local, localRequest, inviteNote);
        }

        return;
      }

      const current = checks.get(key);
      const keptAnalysis = current?.analysis;

      if (keptAnalysis?.scoreWithheld || keptAnalysis?.partial || keptAnalysis?.autoRerun) {
        const next = { ...keptAnalysis, retrying: false, autoRerun: false };
        rememberCheck(key, {
          status: 'done',
          job: current?.job || job,
          local,
          analysis: next
        });

        if (key === currentKey) {
          checking = false;
          renderScore(next);
        }

        return;
      }

      rememberCheck(key, { status: 'failed', job, local });

      if (key === currentKey) {
        checking = false;
        renderLocal(job, local, localRequest, 'Full check unavailable — try again');
      }
    }
  }

  function storageGet(keys) {
    return new Promise((resolve) => {
      const storage = globalThis.chrome?.storage?.local;

      if (!storage?.get) {
        resolve({});
        return;
      }

      let settled = false;
      const finish = (items) => {
        if (!settled) {
          settled = true;
          resolve(items || {});
        }
      };
      let result;

      try {
        result = callChrome(() => storage.get(keys, finish));
      } catch {
        finish({});
        return;
      }

      if (result && typeof result.then === 'function') {
        result.then(finish).catch((error) => {
          console.error('[GHD] stored widget position was not read', error);
          finish({});
        });
      }
    });
  }

  async function capturedHeadcountFor(job) {
    const api = globalThis.GhdHeadcount;

    if (!api) {
      return null;
    }

    const slugs = api.lookupSlugs(job?.companySlug || job?.slug, job?.company);
    const keys = slugs.map((slug) => api.storageKey(slug)).filter(Boolean);

    if (!keys.length) {
      return null;
    }

    const stored = await storageGet(keys);
    const found = api.freshHeadcount(stored, slugs);
    console.info('[GHD] captured headcount', found
      ? { company: job?.company || '', slug: found.slug, employees: found.employees }
      : { company: job?.company || '', slug: job?.companySlug || job?.slug || '', found: false });
    return found;
  }

  function sendEnrichment(job, capturedHeadcount, refresh = false) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('ENRICH_TIMEOUT')), ENRICH_WAIT_MS);
      let sent;

      try {
        sent = callChrome(() => chrome.runtime.sendMessage({
        type: 'ENRICH_JOB',
        body: {
          title: job.title,
          company: job.company,
          description: job.description || '',
          salary: job.salary || '',
          deferReposts: true,
          url: job.url || '',
          hostname: globalThis.location?.hostname || '',
          platform: job.platform || '',
          jobId: job.jobId || '',
          postedLabel: job.postedLabel || '',
          location: job.jobLocation || '',
          locationNormalized: job.locationNormalized || '',
          companySlug: job.companySlug || job.slug || '',
          openJobsCount: job.openJobsCount || null,
          openJobsPageUrl: job.openJobsPageUrl || '',
          openJobsCompanyId: job.openJobsCompanyId || '',
          openJobsAllMatch: job.openJobsAllMatch === true,
          capturedHeadcount,
          ...(refresh ? { refresh: true } : {})
        }
      }));
      } catch (error) {
        clearTimeout(timer);
        reject(error);
        return;
      }

      Promise.resolve(sent).then((remote) => {
        clearTimeout(timer);
        resolve(remote);
      }).catch((error) => {
        clearTimeout(timer);
        console.error('[GHD] enrichment failed', error);
        reject(error);
      });
    });
  }

  function requestCareers(job) {
    return new Promise((resolve, reject) => {
      let sent;

      try {
        sent = callChrome(() => chrome.runtime.sendMessage({
        type: 'CAREERS_JOB',
        body: {
          title: job.title,
          company: job.company,
          url: job.url || '',
          hostname: globalThis.location?.hostname || '',
          platform: job.platform || ''
        }
      }));
      } catch (error) {
        reject(error);
        return;
      }

      Promise.resolve(sent).then((remote) => {
        if (!remote?.ok) {
          resolve(null);
          return;
        }

        resolve(remote.careers || remote.analysis?.careers || (remote.analysis?.show ? remote.analysis : null));
      }).catch((error) => {
        console.error('[GHD] careers check failed', error);
        reject(error);
      });
    });
  }

  function requestPay(job, posted) {
    return new Promise((resolve) => {
      let sent;

      try {
        sent = callChrome(() => chrome.runtime.sendMessage({
        type: 'PAY_MARKET',
        body: {
          title: job.title || '',
          company: job.company || '',
          location: job.jobLocation || '',
          locationNormalized: job.locationNormalized || '',
          salary: posted?.snippet || '',
          description: job.description || ''
        }
      }));
      } catch {
        resolve({ ok: false });
        return;
      }

      Promise.resolve(sent).then((remote) => {
        resolve(remote);
      }).catch((error) => {
        console.error('[GHD] pay comparison failed', error);
        resolve({ ok: false });
      });
    });
  }

  function beginPayComparison(key, job) {
    const state = checks.get(key);

    if (!state || state.payStarted) {
      return;
    }

    const posted = readPostedPay(job);
    const experience = globalThis.GhdPay?.experienceChoice?.(
      job?.title,
      `${job?.description || ''}\n${job?.salary || ''}`
    );

    if (!posted.comparable || experience?.skip) {
      return;
    }

    rememberCheck(key, { ...state, payStarted: true });
    requestPay(job, posted).then((remote) => {
      const body = remote?.ok ? (remote.pay || remote.analysis) : null;

      if (!body?.compared || !body.text) {
        return;
      }

      const current = checks.get(key);

      if (!current) {
        return;
      }

      rememberCheck(key, { ...current, payResult: body });
      const stored = checks.get(key);
      const next = stored?.analysis
        ? { ...stored.analysis, factors: appendPay(stored.analysis.factors, stored.job || job) }
        : null;

      if (next) {
        rememberCheck(key, { ...stored, analysis: next });
      }

      if (next && key === currentKey) {
        renderScore(next);
      }
    }).catch(() => {});
  }

  function requestReposts(job) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('REPOST_TIMEOUT')), REPOST_WAIT_MS);
      let sent;

      try {
        sent = callChrome(() => chrome.runtime.sendMessage({
        type: 'REPOST_JOB',
        body: {
          title: job.title,
          company: job.company,
          description: job.description || '',
          url: job.url || '',
          hostname: globalThis.location?.hostname || '',
          platform: job.platform || '',
          jobId: job.jobId || '',
          postedLabel: job.postedLabel || '',
          location: job.jobLocation || '',
          locationNormalized: job.locationNormalized || '',
          companySlug: job.companySlug || job.slug || ''
        }
      }));
      } catch (error) {
        clearTimeout(timer);
        reject(error);
        return;
      }

      Promise.resolve(sent).then((remote) => {
        clearTimeout(timer);
        resolve(remote);
      }).catch((error) => {
        clearTimeout(timer);
        console.error('[GHD] repost check failed', error);
        reject(error);
      });
    });
  }

  function withPendingReposts(analysis) {
    return {
      ...analysis,
      scorePending: true,
      factors: (analysis.factors || []).map((factor) => (factor.label === 'Reposts'
        ? { ...factor, value: 'Checking...', detail: '', entries: [], href: '', indicator: null }
        : factor))
    };
  }

  async function analyze(job) {
    if (!job?.title || !job?.company || !heuristics()) {
      return;
    }

    const id = requestId + 1;
    requestId = id;
    const key = jobKey(job);
    currentKey = key;
    const previous = checks.get(key);

    if (previous?.analysis && (previous.status === 'done' || previous.status === 'partial' || previous.status === 'running')) {
      // Coming back to a job whose check finished, whose rows are up while
      // reposts are in flight, or whose retry is still running. Finished rows
      // stay on screen.
      localJob = previous.job;
      renderScore(previous.analysis);
      return;
    }

    checking = previous?.status === 'running';
    renderLoading();

    let local;

    try {
      local = await heuristics().analyzeJob(job);
    } catch {
      local = null;
    }

    if (id !== requestId) {
      return;
    }

    if (!local) {
      renderUnread();
      return;
    }

    const company = pendingCompany || job.company;
    const resolved = company === job.company ? job : { ...job, company };
    pendingCompany = '';
    const state = checks.get(key);
    // The check may have finished while the local analysis was running.
    if (state?.status === 'done') {
      checking = false;
      localJob = state.job;
      renderScore(state.analysis);
      return;
    }

    checking = state?.status === 'running';
    const failedNote = state?.status === 'invite'
      ? (state.note || 'An invite key is required. Add it in the extension popup.')
      : state?.status === 'failed'
        ? 'Full check unavailable — try again'
        : '';
    renderLocal(resolved, local, id, failedNote);
  }

  function setCompany(company) {
    const name = String(company || '').trim();

    if (!name) {
      return;
    }

    if (localJob) {
      localJob = { ...localJob, company: name };
      return;
    }

    pendingCompany = name;
  }

  watchExtensionContext();

  return { analyze, setCompany, showReadFailure, trackIdentity };
});
