/* Мост между ядром (engine.js) и настройками расширения.
 * Настройка одна — «возвращать фото и описание». Она лежит в chrome.storage.local,
 * поэтому переключатель в тулбаре и кнопка на странице действуют во всех вкладках
 * wildberries.by, в том числе после перезагрузки страницы.
 */
(function () {
  'use strict';

  var KEY = 'wb18';

  var hasStorage = typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local;
  var canMessage = typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage;

  // Метка версии прямо в DOM: видно, какая сборка реально стоит на вкладке
  // (после правок файла нужно нажать «Обновить» у расширения в chrome://extensions).
  try {
    document.documentElement.setAttribute('data-wb18-ext', chrome.runtime.getManifest().version);
  } catch (e) { /* не расширение — просто скрипт в консоли */ }

  function getEnabled() {
    if (!hasStorage) return Promise.resolve(true);
    return new Promise(function (resolve) {
      chrome.storage.local.get(KEY, function (data) {
        var v = (data && data[KEY]) || {};
        resolve(v.enabled !== false);            // настроек нет = включено
      });
    });
  }

  function saveEnabled(on) {
    if (!hasStorage) return;
    var patch = {};
    patch[KEY] = { enabled: !!on };
    chrome.storage.local.set(patch);
  }

  function askHosts(refresh) {
    if (!canMessage) return Promise.resolve(null);
    return new Promise(function (resolve) {
      try {
        chrome.runtime.sendMessage({ type: 'hosts', refresh: !!refresh }, function (answer) {
          if (chrome.runtime.lastError || !answer || !Array.isArray(answer.hosts)) resolve(null);
          else resolve(answer.hosts);
        });
      } catch (e) {
        resolve(null);
      }
    });
  }

  function askJson(url) {
    if (!canMessage) return Promise.resolve(null);
    return new Promise(function (resolve) {
      try {
        chrome.runtime.sendMessage({ type: 'json', url: url }, function (answer) {
          if (chrome.runtime.lastError || !answer || typeof answer !== 'object') resolve(null);
          else resolve(answer);
        });
      } catch (e) {
        resolve(null);
      }
    });
  }

  function sendStats(s) {
    if (!canMessage) return;
    try {
      chrome.runtime.sendMessage({ type: 'count', stats: s }, function () {
        void chrome.runtime.lastError;
      });
    } catch (e) { /* вкладка уже закрыта */ }
  }

  getEnabled().then(function (enabled) {
    var api = window.WB18.start({
      enabled: enabled,
      ui: true,
      resolveHosts: askHosts,
      fetchJson: askJson,
      onCount: sendStats,
      onToggle: saveEnabled
    });

    // Ответ попапу: сколько фото возвращено на этой вкладке.
    if (canMessage) {
      chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
        if (!msg || msg.type !== 'stats') return;
        sendResponse(window.WB18.stats());
      });
    }

    // Ответ на изменение настройки в попапе или в другой вкладке.
    if (hasStorage) {
      chrome.storage.onChanged.addListener(function (changes, area) {
        if (area !== 'local' || !changes[KEY]) return;
        window.WB18.setEnabled(((changes[KEY].newValue) || {}).enabled !== false);
      });
    }

    window.__wb18api = api;
  });
})();
