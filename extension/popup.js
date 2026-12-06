'use strict';

/* Попап: одна настройка — «возвращать фото и описание» (enabled),
 * плюс счётчик фото на активной вкладке. Настройка лежит в chrome.storage.local,
 * поэтому действует сразу во всех вкладках wildberries.by.
 */

var KEY = 'wb18';

var $enabled = document.getElementById('enabled');
var $count = document.getElementById('count');
var $note = document.getElementById('note');

function read() {
  return new Promise(function (resolve) {
    chrome.storage.local.get(KEY, function (data) {
      var v = (data && data[KEY]) || {};
      resolve(v.enabled !== false);          // пусто = включено
    });
  });
}

function paint(on) {
  $enabled.checked = !!on;
}

function save(on) {
  var patch = {};
  patch[KEY] = { enabled: !!on };
  chrome.storage.local.set(patch);
}

function askTab(tabId) {
  return new Promise(function (resolve) {
    try {
      chrome.tabs.sendMessage(tabId, { type: 'stats' }, function (answer) {
        if (chrome.runtime.lastError) { resolve(null); return; }
        resolve(answer || null);
      });
    } catch (e) {
      resolve(null);
    }
  });
}

function init() {
  try {
    document.getElementById('brand').textContent =
      'wildberries.by · v' + chrome.runtime.getManifest().version;
  } catch (e) { /* не расширение */ }

  read().then(paint);

  chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
    var tab = tabs && tabs[0];
    if (!tab) return;

    askTab(tab.id).then(function (s) {
      if (!s) {
        $count.textContent = '—';
        $note.textContent = 'Работает на wildberries.by. Если вкладка открыта давно — обновите её: расширение ставится при загрузке страницы.';
        return;
      }
      $count.textContent = s.enabled
        ? (s.restored + ' шт.' + (s.missing ? ' · нет ' + s.missing : ''))
        : 'скрыты';
      // Галочку не перекрашиваем по состоянию вкладки: настройка живёт в хранилище,
      // и именно её надо показывать (вкладка может быть открыта с другой настройкой).
    });
  });
}

$enabled.addEventListener('change', function () {
  save($enabled.checked);
});

// Если настройку поменяли в другом окне или кнопкой на странице — обновляем галочку.
chrome.storage.onChanged.addListener(function (changes, area) {
  if (area !== 'local' || !changes[KEY]) return;
  paint((changes[KEY].newValue || {}).enabled !== false);
});

init();
