/**
 * Relays the latest extracted job and injects content scripts
 * after LinkedIn or Workday client-side navigations.
 */

importScripts('lib/page-fetch.js', 'lib/api-base.js');

let currentJob = null;

function filesForUrl(rawUrl) {
  let page = null;

  try {
    const url = new URL(rawUrl);
    const host = url.hostname.toLowerCase();

    if (host === 'linkedin.com' || host.endsWith('.linkedin.com')) {
      if (url.pathname.includes('/company/')) {
        page = 'linkedin-company';
      } else if (url.pathname.includes('/jobs/')) {
        page = 'linkedin';
      }
    } else if (host.endsWith('.myworkdayjobs.com')) {
      page = 'workday';
    }
  } catch {
    return null;
  }

  if (page === 'linkedin-company') {
    return ['lib/company-headcount.js', 'content/linkedin-company.js'];
  }

  if (page === 'linkedin') {
    return ['lib/company-headcount.js', 'lib/job-page.js', 'lib/heuristics.js', 'lib/pay.js', 'lib/widget.js', 'content.js'];
  }

  if (page === 'workday') {
    return ['lib/company-headcount.js', 'lib/job-page.js', 'lib/heuristics.js', 'lib/pay.js', 'lib/widget.js', 'content/workday.js'];
  }

  return null;
}

const INJECT_DEBUG_KEY = 'ghd_inject_debug';
// Content scripts run in the isolated world. The probe has to use that same
// world: the page's main world shares the DOM but not __GHD_COPY_LIVE__.
const SCRIPT_WORLD = 'ISOLATED';

function errorText(error) {
  return String(error?.message || error || 'unknown error');
}

async function clearInjectDebug() {
  try {
    await chrome.storage.local.remove(INJECT_DEBUG_KEY);
  } catch {
    // A missing storage area should not stop injection.
  }
}

async function targetedFrames(tabId) {
  const frameIds = [0];

  try {
    if (typeof chrome.webNavigation?.getAllFrames !== 'function') {
      return { frameIds, pageFrameIds: frameIds, frameError: '' };
    }

    const frames = await chrome.webNavigation.getAllFrames({ tabId });
    const pageFrameIds = (frames || [])
      .map((frame) => frame.frameId)
      .filter((id) => Number.isInteger(id));
    return { frameIds, pageFrameIds, frameError: '' };
  } catch (error) {
    return { frameIds, pageFrameIds: [], frameError: errorText(error) };
  }
}

function inject(tabId, rawUrl) {
  const files = filesForUrl(rawUrl);

  if (!files || !tabId) {
    return;
  }

  chrome.scripting.executeScript({
    target: { tabId, frameIds: [0] },
    world: SCRIPT_WORLD,
    files
  }).catch(() => {
    // The page can reject injection during discard or navigation.
  });
}

// Same match patterns as manifest.content_scripts. chrome.tabs.query uses them
// to find tabs that were already open when this worker started.
const OPEN_TAB_URLS = [
  '*://*.linkedin.com/jobs/*',
  '*://*.linkedin.com/jobs/search*',
  '*://*.linkedin.com/jobs/search?*',
  '*://linkedin.com/jobs/*',
  '*://*.myworkdayjobs.com/*',
  '*://*.linkedin.com/company/*',
  '*://linkedin.com/company/*'
];

// Runs in the tab. A reload leaves the old copy's chrome dead, so that tab is
// injected again. A live job page also has a widget host stamped with this
// copy's instance. Leftover DOM from an orphaned copy is not enough.
function extensionCopyIsHealthy() {
  try {
    let runtimeId = '';

    try {
      runtimeId = chrome.runtime?.id || '';
    } catch (error) {
      return { healthy: false, reason: `runtime-threw: ${errorText(error)}` };
    }

    if (!runtimeId) {
      return { healthy: false, reason: 'no-runtime' };
    }

    let copyLive = false;

    try {
      copyLive = typeof globalThis.__GHD_COPY_LIVE__ === 'function' && globalThis.__GHD_COPY_LIVE__() === true;
    } catch (error) {
      return { healthy: false, reason: `live-check-threw: ${errorText(error)}` };
    }

    if (!copyLive) {
      return { healthy: false, reason: 'no-live-copy' };
    }

    if (globalThis.__GHD_LINKEDIN_COMPANY__ === true) {
      return { healthy: true, reason: 'company-live' };
    }

    const instance = globalThis.__GHD_INSTANCE__ || '';
    const host = document.getElementById('ghd-widget-host');
    const stamped = host?.getAttribute?.('data-ghd-instance') || '';

    if (!instance) {
      return { healthy: false, reason: 'no-instance' };
    }

    if (!host) {
      return { healthy: false, reason: 'host-missing' };
    }

    if (stamped !== instance) {
      return { healthy: false, reason: 'host-instance-mismatch' };
    }

    return { healthy: true, reason: 'host-instance-match' };
  } catch (error) {
    return { healthy: false, reason: `probe-threw: ${errorText(error)}` };
  }
}

async function injectOpenTab(tab) {
  const files = filesForUrl(tab?.url);
  const frames = await targetedFrames(tab?.id);

  if (!files || !tab?.id) {
    return;
  }

  let healthy = false;

  try {
    const probed = await chrome.scripting.executeScript({
      target: { tabId: tab.id, frameIds: frames.frameIds },
      world: SCRIPT_WORLD,
      func: extensionCopyIsHealthy
    });
    const verdict = probed?.[0]?.result;

    if (verdict && typeof verdict === 'object') {
      healthy = verdict.healthy === true;
    }
  } catch {
    healthy = false;
  }

  if (healthy) {
    return;
  }

  try {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id, frameIds: frames.frameIds },
      world: SCRIPT_WORLD,
      files
    });
  } catch {
    // The page can reject injection during discard or navigation.
  }
}

async function injectMatchingTabs(reason) {
  const event = reason || 'startup';

  if (event === 'install' || event === 'update' || event === 'startup') {
    await clearInjectDebug();
  }

  let tabs = [];

  try {
    tabs = await chrome.tabs.query({ url: OPEN_TAB_URLS });
  } catch {
    return;
  }

  await Promise.all((tabs || []).map((tab) => injectOpenTab(tab)));
}

let openTabsInjection = null;

function injectOpenTabs(reason) {
  const event = reason || 'startup';

  if (!openTabsInjection) {
    openTabsInjection = injectMatchingTabs(event).finally(() => {
      openTabsInjection = null;
    });
    return openTabsInjection;
  }

  return openTabsInjection;
}

function usableSearchHtml(url, html) {
  return self.GhdFetch.usablePageHtml(url, html);
}

const tabReadQueues = new Map();
let lastLinkedInTabAt = 0;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function abortedError() {
  return new Error('TAB_ABORTED');
}

function readHtmlInTab(url, options = {}) {
  const signal = options.signal || null;
  let host = 'unknown';

  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    host = 'unknown';
  }

  const linkedIn = host === 'linkedin.com' || host.endsWith('.linkedin.com');
  const previous = tabReadQueues.get(host) || Promise.resolve();
  const run = previous.then(async () => {
    // A read given up while it waited in the queue never opens its tab.
    if (signal?.aborted) {
      throw abortedError();
    }

    if (linkedIn && lastLinkedInTabAt) {
      const wait = 1500 - (Date.now() - lastLinkedInTabAt);

      if (wait > 0) {
        await sleep(wait);
      }
    }

    try {
      return await readHtmlInTabNow(url, signal);
    } finally {
      if (linkedIn) {
        lastLinkedInTabAt = Date.now();
      }
    }
  });

  tabReadQueues.set(host, run.then(() => undefined, () => undefined));
  return run;
}

// With a signal, aborting closes the hidden tab at once instead of leaving it
// open until its own timeout, where it would hold up the next read of the
// same host.
function readHtmlInTabNow(url, signal = null) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let tabId = null;
    const onAbort = () => finish(abortedError());

    const finish = (error, html) => {
      if (settled) {
        return;
      }

      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      chrome.tabs.onUpdated.removeListener(onUpdated);

      if (tabId != null) {
        chrome.tabs.remove(tabId, () => {
          // The tab may already be gone.
          chrome.runtime.lastError;
        });
      }

      if (error) {
        reject(error);
        return;
      }

      resolve(html);
    };

    const finishPage = (error, html) => {
      chrome.tabs.get(tabId, (tab) => {
        const finalUrl = tab?.url || url;

        if (error) {
          error.finalUrl = finalUrl;
        }

        finish(error, { html, finalUrl });
      });
    };

    const timer = setTimeout(() => finish(new Error('TAB_TIMEOUT')), 8000);

    function scrape() {
      chrome.scripting.executeScript({
        target: { tabId },
        func: (mode) => {
          const html = () => document.documentElement?.outerHTML || '';

          if (!mode) {
            return html();
          }

          const ready = () => /employees|followers|open jobs|\d[\d,]*\s+jobs\b/i.test(document.body?.innerText || '');
          const reveal = () => {
            if (mode !== 'company') {
              return;
            }

            const button = [...document.querySelectorAll('button, a')].find((element) => (
              /show more|see more/i.test(element.textContent || '')
            ));
            button?.click();
          };

          if (ready()) {
            reveal();
            return html();
          }

          return new Promise((resolve) => {
            const observer = new MutationObserver(() => {
              if (!ready()) {
                return;
              }

              observer.disconnect();
              reveal();
              setTimeout(() => resolve(html()), 400);
            });
            observer.observe(document.documentElement, { childList: true, subtree: true });
            setTimeout(() => {
              observer.disconnect();
              resolve(html());
            }, 4000);
          });
        },
        args: [/\/company\//i.test(url) ? 'company' : '']
      }).then((results) => {
        const html = results?.[0]?.result || '';

        if (self.GhdFetch.isLinkedInBlocked(html)) {
          finishPage(new Error('LINKEDIN_BLOCKED'), html);
          return;
        }

        if (!usableSearchHtml(url, html)) {
          finishPage(new Error('SEARCH_BLOCKED'), html);
          return;
        }

        finishPage(null, html);
      }).catch((error) => finish(error));
    }

    function onUpdated(updatedId, info) {
      if (updatedId !== tabId || info.status !== 'complete') {
        return;
      }

      scrape();
    }

    if (signal?.aborted) {
      finish(abortedError());
      return;
    }

    signal?.addEventListener?.('abort', onAbort, { once: true });
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.create({ url, active: false }, (tab) => {
      if (chrome.runtime.lastError || !tab?.id) {
        finish(new Error(chrome.runtime.lastError?.message || 'TAB_FAILED'));
        return;
      }

      // Given up before the tab existed: close it now.
      if (settled) {
        chrome.tabs.remove(tab.id, () => {
          chrome.runtime.lastError;
        });
        return;
      }

      tabId = tab.id;

      if (tab.status === 'complete') {
        scrape();
      }
    });
  });
}

async function loadAllowedText(url, options = {}) {
  let sawBlocked = false;
  let fetched = '';
  let status = 0;
  let finalUrl = url;

  const timeout = AbortSignal.timeout(8000);
  const fetchSignal = options.signal && typeof AbortSignal.any === 'function'
    ? AbortSignal.any([timeout, options.signal])
    : timeout;

  try {
    const response = await fetch(url, { signal: fetchSignal });
    status = response.status;
    finalUrl = response.url || url;
    fetched = await response.text();
  } catch {
    // DuckDuckGo answers extension fetch() with 403. A real tab navigation is the fallback.
  }

  if (/duckduckgo\.com/i.test(url) && fetched && self.GhdFetch.hasBotBlock(fetched)) {
    // A refused or captcha page is not a result. A real tab still can be, which is how
    // Glassdoor ratings were loaded when anonymous fetch was blocked.
    fetched = '';

    if (options.skipTab) {
      throw new Error('SEARCH_BLOCKED');
    }
  }

  if (fetched && self.GhdFetch.isLinkedInBlocked(fetched)) {
    sawBlocked = true;
  } else if (fetched && status >= 200 && status < 300 && usableSearchHtml(url, fetched)) {
    console.info('[GHD] fetch', {
      url,
      status,
      finalUrl,
      bytes: fetched.length,
      blocked: false,
      tab: false
    });
    return { text: fetched, status, finalUrl };
  }

  if (options.skipTab) {
    throw new Error(sawBlocked ? 'LINKEDIN_BLOCKED' : 'FETCH_FAILED');
  }

  if (options.signal?.aborted) {
    throw abortedError();
  }

  try {
    const page = await readHtmlInTab(url, { signal: options.signal });
    console.info('[GHD] fetch', {
      url,
      status: 200,
      finalUrl: page.finalUrl,
      bytes: page.html.length,
      ...self.GhdFetch.htmlMarkers(page.html)
    });
    return { text: page.html, status: 200, finalUrl: page.finalUrl || url };
  } catch (error) {
    console.info('[GHD] fetch failed', {
      url,
      error: error.message,
      finalUrl: error.finalUrl || ''
    });

    if (sawBlocked && error.message === 'SEARCH_BLOCKED') {
      throw new Error('LINKEDIN_BLOCKED');
    }

    throw error;
  }
}

const API_BASE_KEY = 'ghd_api_base';
const DEVELOPER_MODE_KEY = 'ghd_developer_mode';
const INVITE_KEY_STORAGE = 'ghd_invite_key';
const DEFAULT_API_BASE = 'https://ghost-job-detector-nine.vercel.app';

function storageAdapter() {
  return {
    async get(key) {
      const stored = await chrome.storage.local.get(key);
      return stored[key] || null;
    },
    async set(key, value) {
      await chrome.storage.local.set({ [key]: value });
    },
    async remove(key) {
      await chrome.storage.local.remove(key);
    }
  };
}

async function apiBase() {
  const stored = await chrome.storage.local.get([API_BASE_KEY, DEVELOPER_MODE_KEY]);
  const api = self.GhdApiBase;

  if (!api) {
    return DEFAULT_API_BASE;
  }

  return api.resolveStoredApiBase(stored[API_BASE_KEY], {
    developerMode: stored[DEVELOPER_MODE_KEY] === true
  });
}

async function backendHeaders(base) {
  const stored = await chrome.storage.local.get([INVITE_KEY_STORAGE, DEVELOPER_MODE_KEY]);
  const api = self.GhdApiBase;
  const keyHeader = api?.inviteKeyHeader
    ? api.inviteKeyHeader(stored[INVITE_KEY_STORAGE], base, stored[DEVELOPER_MODE_KEY] === true)
    : {};

  return {
    'Content-Type': 'application/json',
    'X-GHD-Client': 'ghost-job-detector',
    ...keyHeader
  };
}

async function inviteFailure(response) {
  if (response.status !== 401) {
    return '';
  }

  try {
    const payload = await response.json();

    if (payload?.error === 'invite_required' || payload?.error === 'invite_invalid') {
      return payload.error;
    }
  } catch {
    // A 401 without that body is still an invite rejection.
  }

  return 'invite_invalid';
}

async function cachedSearchHtml(query, key, ttlMs, options = {}) {
  const tools = self.GhdFetch;
  const cache = tools.createHtmlCache(storageAdapter(), ttlMs);
  const cached = await cache.get(key);

  if (cached) {
    return cached;
  }

  for (const engine of tools.searchEngines(query)) {
    if (options.signal?.aborted) {
      return '';
    }

    try {
      const page = await loadAllowedText(engine.url, { skipTab: false, signal: options.signal });

      if (page?.text && engine.validator(page.text)) {
        const html = page.text.slice(0, 80000);
        await cache.set(key, html);
        return html;
      }
    } catch (error) {
      console.info('[GHD] search fetch miss', { engine: engine.name, error: error.message });
    }
  }

  return '';
}

function repostStorageKey(body) {
  const slug = (value) => String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 80) || 'unknown';

  return `linkedin_repost_v2_${slug(body.company)}_${slug(body.title)}_${slug(body.locationNormalized || body.location)}`;
}

// How long one browser repost search may run. When it is over, the search
// stops and its hidden DuckDuckGo tab is closed.
const REPOST_SEARCH_LIMIT_MS = 4000;
// How long the repost request waits for that search. Past this it is sent
// without HTML and the server searches with Tavily. The browser search keeps
// running to its own limit, and a page it finds late is cached for the next
// check of the same job.
const REPOST_HTML_WAIT_MS = 1000;
// Repost searches running now, by storage key. A rerun of the same job joins
// the running search instead of queueing a second tab behind it.
const repostSearches = new Map();

function repostSearchRequest(body) {
  const title = String(body.title || '').replace(/["<>]/g, '').trim();
  const company = String(body.company || '').replace(/["<>]/g, '').trim();

  if (!title || !company) {
    return null;
  }

  let location = String(body.locationNormalized || body.location || '').replace(/["<>]/g, '').trim();
  const escapedCompany = company.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  if (escapedCompany) {
    location = location.replace(new RegExp(`^${escapedCompany}(?![A-Za-z0-9])[\\s·•|–—-]*`, 'i'), '').trim();
  }

  // Same query as repostQuery() in lib/server/reposts.js. Unquoted title,
  // company, and city. The service worker cannot import that module.
  return {
    query: [title, company, location].filter(Boolean).join(' '),
    key: repostStorageKey({ ...body, locationNormalized: location })
  };
}

function repostHtml(body) {
  const request = repostSearchRequest(body);

  if (!request) {
    return Promise.resolve('');
  }

  const running = repostSearches.get(request.key);

  if (running) {
    return running;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REPOST_SEARCH_LIMIT_MS);
  const search = cachedSearchHtml(request.query, request.key, self.GhdFetch.SEARCH_TTL_MS, {
    signal: controller.signal
  })
    .catch(() => '')
    .finally(() => {
      clearTimeout(timer);
      repostSearches.delete(request.key);
    });

  repostSearches.set(request.key, search);
  return search;
}

function capHtml(work, limitMs) {
  return Promise.race([
    work,
    new Promise((resolve) => setTimeout(() => resolve(''), limitMs))
  ]);
}

async function enrichJob(message) {
  const body = message.body || {};
  const started = performance.now();
  const base = await apiBase();
  const response = await fetch(`${base}/api/analyze-job`, {
    method: 'POST',
    headers: await backendHeaders(base),
    body: JSON.stringify({
      ...body,
      deferReposts: true
    }),
    // This abort ends the main check. Reposts are a second request, so this
    // no longer waits on a search-page prefetch. vercel.json maxDuration for
    // api/analyze-job.js is 15s, above this abort. If you raise this number,
    // raise that maxDuration too.
    signal: AbortSignal.timeout(12000)
  });

  if (!response.ok) {
    const invite = await inviteFailure(response);
    throw new Error(invite || `API_${response.status}`);
  }

  const analysis = await response.json();
  return {
    ...analysis,
    clientTiming: {
      apiMs: Math.round(performance.now() - started),
      enrichMs: Math.round(performance.now() - started)
    }
  };
}

async function enrichReposts(message) {
  const body = message.body || {};
  const started = performance.now();
  const prefetchStarted = performance.now();
  const reposts = await capHtml(repostHtml(body), REPOST_HTML_WAIT_MS).catch(() => '');
  const prefetchMs = Math.round(performance.now() - prefetchStarted);
  const apiStarted = performance.now();
  const base = await apiBase();
  const response = await fetch(`${base}/api/job-reposts`, {
    method: 'POST',
    headers: await backendHeaders(base),
    body: JSON.stringify({
      ...body,
      clientHtml: { reposts }
    }),
    signal: AbortSignal.timeout(10000)
  });

  if (!response.ok) {
    const invite = await inviteFailure(response);
    throw new Error(invite || `API_${response.status}`);
  }

  const payload = await response.json();
  return {
    reposts: payload.reposts,
    clientTiming: {
      prefetchReposts: { ms: prefetchMs, bytes: String(reposts || '').length },
      apiMs: Math.round(performance.now() - apiStarted),
      enrichMs: Math.round(performance.now() - started)
    }
  };
}

async function enrichPay(message) {
  const body = message.body || {};
  const base = await apiBase();
  const response = await fetch(`${base}/api/pay-vs-market`, {
    method: 'POST',
    headers: await backendHeaders(base),
    body: JSON.stringify({
      title: body.title || '',
      location: body.locationNormalized || body.location || '',
      salary: body.salary || ''
    }),
    signal: AbortSignal.timeout(10000)
  });

  if (!response.ok) {
    const invite = await inviteFailure(response);
    throw new Error(invite || `API_${response.status}`);
  }

  return response.json();
}

async function enrichCareers(message) {
  const body = message.body || {};
  const base = await apiBase();
  const response = await fetch(`${base}/api/careers-check`, {
    method: 'POST',
    headers: await backendHeaders(base),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000)
  });

  if (!response.ok) {
    const invite = await inviteFailure(response);
    throw new Error(invite || `API_${response.status}`);
  }

  const payload = await response.json();
  return payload.careers || null;
}

async function resolveCompanyIdentity(body) {
  const base = await apiBase();
  const response = await fetch(`${base}/api/company-identity`, {
    method: 'POST',
    headers: await backendHeaders(base),
    body: JSON.stringify(body || {}),
    signal: AbortSignal.timeout(15000)
  });

  if (!response.ok) {
    const invite = await inviteFailure(response);
    throw new Error(invite || `API_${response.status}`);
  }

  return response.json();
}

async function wikidataJson(url) {
  const response = await fetch(url, {
    headers: {
      Accept: 'application/json',
      // Wikimedia asks browser clients to identify themselves with this header.
      'Api-User-Agent': 'GhostJobDetector/1.1 (https://ghost-job-detector-nine.vercel.app)'
    },
    signal: AbortSignal.timeout(8000)
  });

  return {
    status: response.status,
    payload: response.ok ? await response.json() : null
  };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'WIKIDATA_JSON') {
    if (!self.GhdFetch.allowedWikidataUrl(message.url)) {
      sendResponse({ ok: false, error: 'BLOCKED_URL' });
      return true;
    }

    wikidataJson(message.url)
      .then((result) => sendResponse({ ok: result.status >= 200 && result.status < 300, ...result }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'JOB_DATA_AVAILABLE') {
    currentJob = message.job;
    sendResponse({ success: true });
    return true;
  }

  if (message.type === 'GET_CURRENT_JOB') {
    sendResponse(currentJob);
    return true;
  }

  if (message.type === 'ENRICH_JOB') {
    enrichJob(message)
      .then((analysis) => sendResponse({ ok: true, analysis }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'CAREERS_JOB') {
    enrichCareers(message)
      .then((careers) => sendResponse({ ok: true, careers }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'PAY_MARKET') {
    enrichPay(message)
      .then((pay) => sendResponse({ ok: true, pay }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'REPOST_JOB') {
    enrichReposts(message)
      .then((result) => sendResponse({ ok: true, reposts: result.reposts, clientTiming: result.clientTiming }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'RESOLVE_COMPANY_IDENTITY') {
    resolveCompanyIdentity(message.body)
      .then((payload) => sendResponse({ ok: true, payload }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  return false;
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  const url = changeInfo.url || (changeInfo.status === 'complete' ? tab.url : '');

  if (url) {
    inject(tabId, url);
  }
});

chrome.webNavigation.onHistoryStateUpdated.addListener((details) => {
  if (details.frameId !== 0) {
    return;
  }

  inject(details.tabId, details.url);
});

chrome.runtime.onSuspend.addListener(() => {
  currentJob = null;
});

chrome.runtime.onInstalled.addListener((details) => {
  const reason = details?.reason || 'installed';

  if (reason === 'install' || reason === 'update') {
    return injectOpenTabs(reason);
  }
});

injectOpenTabs('startup');
