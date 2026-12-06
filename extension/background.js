/* Фоновый рабочий: достаёт список CDN-хостов из конфига самой Wildberries,
 * выполняет JSON-запросы от content-скрипта и держит счётчик фото на иконке.
 *
 * WB сама отдаёт актуальные зеркала: https://cdn.wbbasket.ru/api/v3/upstreams
 * (секция mediabasket_route_map). Кэш — 6 часов, при неудаче контент-скрипт
 * просит свежий список (refresh: true).
 */
'use strict';

var CONFIG_URL = 'https://cdn.wbbasket.ru/api/v3/upstreams';
var CACHE_KEY = 'hostsCache';
var TTL = 6 * 3600 * 1000;
var FETCH_TIMEOUT_MS = 6000;
var MAX_JSON_BYTES = 8 * 1024 * 1024;
var MAX_REDIRECTS = 3;

var ALLOWED_CDN_HOST_SUFFIXES = ['wbbasket.ru', 'geobasket.net'];
var ALLOWED_PAGE_HOSTS = ['wildberries.by', 'www.wildberries.by', 'm.wildberries.by'];

function isAllowedHost(host) {
  if (typeof host !== 'string' || !/^[a-z0-9.-]+$/i.test(host)) return false;
  host = host.toLowerCase();
  for (var i = 0; i < ALLOWED_CDN_HOST_SUFFIXES.length; i++) {
    var suffix = ALLOWED_CDN_HOST_SUFFIXES[i];
    if (host === suffix || host.endsWith('.' + suffix)) return true;
  }
  return false;
}

function isAllowedCdnUrl(value) {
  try {
    var url = new URL(value);
    return url.protocol === 'https:' && url.port === '' && isAllowedHost(url.hostname);
  } catch (e) {
    return false;
  }
}

function isWbPageUrl(value) {
  try {
    return ALLOWED_PAGE_HOSTS.indexOf(new URL(value).hostname.toLowerCase()) !== -1;
  } catch (e) {
    return false;
  }
}

function allowedSender(sender) {
  return !!(sender && sender.tab && typeof sender.url === 'string' && isWbPageUrl(sender.url));
}

function readLimitedText(response) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    return response.text().then(function (text) {
      return text.length > MAX_JSON_BYTES ? null : text;
    });
  }

  var reader = response.body.getReader();
  var decoder = new TextDecoder('utf-8');
  var total = 0;
  var chunks = [];

  function read() {
    return reader.read().then(function (part) {
      if (part.done) {
        var tail = decoder.decode();
        if (tail) chunks.push(tail);
        var text = chunks.join('');
        return text.length > MAX_JSON_BYTES ? null : text;
      }

      total += part.value.byteLength;
      if (total > MAX_JSON_BYTES) {
        reader.cancel();
        return null;
      }

      chunks.push(decoder.decode(part.value, { stream: true }));
      return read();
    }, function () {
      return null;
    });
  }

  return read();
}

function fetchWithAllowedRedirect(url, depth) {
  if (depth > MAX_REDIRECTS || !isAllowedCdnUrl(url)) return Promise.resolve(null);

  var controller = new AbortController();
  var timer = setTimeout(function () { controller.abort(); }, FETCH_TIMEOUT_MS);

  return fetch(url, {
    method: 'GET',
    mode: 'cors',
    credentials: 'omit',
    cache: 'no-store',
    redirect: 'manual',
    referrerPolicy: 'no-referrer',
    signal: controller.signal
  }).then(function (response) {
    if (response.status >= 300 && response.status < 400) {
      var location = response.headers.get('location');
      if (!location) return null;
      return fetchWithAllowedRedirect(new URL(location, url).href, depth + 1);
    }

    if (!response.ok) return null;

    var declared = Number(response.headers.get('content-length') || '0');
    if (declared > MAX_JSON_BYTES) return null;

    return readLimitedText(response).then(function (text) {
      if (text === null || text.length > MAX_JSON_BYTES) return null;
      return JSON.parse(text);
    });
  }, function () {
    return null;
  }).catch(function () {
    return null;
  }).finally(function () {
    clearTimeout(timer);
  });
}

function fromConfig() {
  return fetchWithAllowedRedirect(CONFIG_URL, 0).then(function (json) {
    if (!json) throw new Error('http or cdn error');
    var maps = (json.recommend && json.recommend.mediabasket_route_map) || [];
    var out = [];
    maps.forEach(function (m) {
      (m.hosts || []).forEach(function (h) {
        if (h && h.host && isAllowedHost(h.host) && out.indexOf(h.host) === -1) {
          out.push(h.host.toLowerCase());
        }
      });
    });
    if (!out.length) throw new Error('пустой конфиг CDN');
    return out;
  });
}

function hosts(refresh) {
  return chrome.storage.local.get(CACHE_KEY).then(function (data) {
    var c = data && data[CACHE_KEY];
    if (!refresh && c && Array.isArray(c.hosts) && c.hosts.length && Date.now() - c.ts < TTL) {
      return { hosts: c.hosts, ts: c.ts, source: 'cache' };
    }

    return fromConfig().then(function (hostsList) {
      var value = { hosts: hostsList, ts: Date.now() };
      return chrome.storage.local.set({ hostsCache: value }).then(function () {
        return { hosts: hostsList, ts: value.ts, source: 'config' };
      });
    }, function () {
      return { hosts: (c && c.hosts) || [], ts: c && c.ts, source: 'stale' };
    });
  });
}

function callAction(promiseOrUndefined) {
  if (promiseOrUndefined && typeof promiseOrUndefined.catch === 'function') {
    promiseOrUndefined.catch(function () {});
  }
}

function setBadge(tabId, stats) {
  var text = !stats.enabled ? 'off' : (stats.restored ? String(stats.restored) : '');
  try {
    if (chrome.action.setBadgeTextColor) {
      callAction(chrome.action.setBadgeTextColor({ tabId: tabId, color: '#ffffff' }));
    }
    callAction(chrome.action.setBadgeBackgroundColor({ tabId: tabId, color: stats.enabled ? '#8b3ff5' : '#777777' }));
    callAction(chrome.action.setBadgeText({ tabId: tabId, text: text }));
  } catch (e) {
    void chrome.runtime.lastError;
  }
}

function clearBadge(tabId) {
  try {
    callAction(chrome.action.setBadgeText({ tabId: tabId, text: '' }));
  } catch (e) {
    void chrome.runtime.lastError;
  }
}

chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
  if (!msg || typeof msg.type !== 'string') return false;

  if (msg.type === 'hosts') {
    if (!allowedSender(sender)) {
      sendResponse({ hosts: [], source: 'blocked' });
      return false;
    }
    var refresh = !!msg.refresh;
    if (refresh) Promise.resolve(chrome.storage.local.remove(CACHE_KEY)).catch(function () {});
    hosts(refresh).then(sendResponse, function () {
      sendResponse({ hosts: [], source: 'error' });
    });
    return true;
  }

  if (msg.type === 'json') {
    if (!allowedSender(sender) || !isAllowedCdnUrl(msg.url)) {
      sendResponse(null);
      return false;
    }
    fetchWithAllowedRedirect(msg.url, 0).then(sendResponse, function () {
      sendResponse(null);
    });
    return true;
  }

  if (msg.type === 'count' && sender.tab && typeof sender.tab.id === 'number') {
    if (!allowedSender(sender)) return false;
    setBadge(sender.tab.id, msg.stats || {});
    return false;
  }

  return false;
});

chrome.tabs.onRemoved.addListener(function (tabId) {
  clearBadge(tabId);
});

chrome.tabs.onUpdated.addListener(function (tabId, changeInfo) {
  if (changeInfo && changeInfo.status === 'complete') clearBadge(tabId);
});
