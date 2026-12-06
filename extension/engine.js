/* Ядро восстановления фото 18+ на wildberries.by.
 *
 * Как это работает (проверено на живом сайте 01.12.2026):
 *   фронтенд .by вместо фото товаров 18+ подставляет jpg-заглушку
 *     https://static-basket-01.wbbasket.ru/vol2/site/i/product/unavailable/<размер>.jpg
 *   а настоящие файлы остаются на CDN и отдаются из Беларуси:
 *     https://<cdn-хост>/vol<NM/100000>/part<NM/1000>/<NM>/images/<размер>/<номер>.webp
 *   Поэтому нужно только найти артикул (NM) картинки и подставить рабочий URL.
 *
 * Файл не использует chrome.* — его запускает content.js, но тот же код можно
 * выполнить и просто в консоли страницы (так он проверяется в браузере).
 * Мост к настройкам и списку CDN-хостов передаётся в start({...}).
 */
(function (global) {
  'use strict';

  var PLACEHOLDER = /\/vol2\/site\/i\/product\/unavailable\/([a-z0-9x]+)\.(?:jpg|webp|png)/i;
  var REAL_IMG = /^https?:\/\/([^/]+)\/vol\d+\/part\d+\//;
  var NM_IN_HREF = /\/catalog\/(\d{5,})/;

  // Если WB отдаст свой конфиг — хосты возьмутся из него; это запасной список.
  var FALLBACK_HOSTS = [
    'mns-basket-cdn-03.geobasket.net',
    'mns-basket-cdn-04.geobasket.net',
    'mns-basket-cdn-02.geobasket.net'
  ];

  // Фиксальный allowlist CDN. Динамические хосты из страницы/конфига проходят
  // только через эту проверку, чтобы расширение не ходило на произвольные домены.
  var ALLOWED_CDN_SUFFIXES = ['wbbasket.ru', 'geobasket.net'];

  var ATTR = 'data-wb18';
  var NUM_ATTR = 'data-wb18-n';   // какой номер фото мы подставили
  var ORIG_ATTR = 'data-wb18-orig';

  /* Окна WB висят на <body> и своего артикула не имеют: «быстрый просмотр»
     с карточки каталога и галерея на весь экран по клику по кадру. */
  var MODAL = '.mo-modal__paper, .mo-modal__wrapper';
  var PAPER = '.mo-modal__paper';
  var QUICK_VIEW = 'productPreview--';                // класс окна «быстрый просмотр»
  var FULLSCREEN = 'productGalleryPopup';             // галерея WB на весь экран
  var ART_TEXT = /Арт[а-яё]*\s*:?\s*(\d{5,})/i;      // «Арт: 388845917» в тексте окна

  /* Предпросмотр при наведении на плитку модели (свой цвет/размер, «другие
     модели», соседний размер). WB рисует его порталом на <body>:
     .tooltip.tooltipMiniCarousel--… → .miniCard--… → свой swiper с одним слайдом.
     Артикула в этом портале нет вовсе: ни ссылок, ни data-nm-id, ни цифры «Арт:».
     Какой товар показать, подсказывает только то, на какую плитку навели курсор. */
  var PREVIEW = '[class*="miniCard--"][class*="tooltip--"], [class*="tooltipMiniCarousel"]';
  var PREVIEW_NM = 'data-wb18-nm';    // товар превью, запоминаем на самом портале
  var HOVER_TTL = 15000;              // сколько помнить плитку: WB показывает превью
                                      // не сразу, и человек держит курсор на ней дольше
  var PROBE_TIMEOUT = 7000;   // зависшее соединение с зеркалом не должно вешать проход
  var CHAIN_LIMIT = 12;       // сколько адресов перебираем на одну картинку
  var MAX_PHOTO = 25;         // сколько фото ищем у товара (встречается и 18, и больше)
  var PICK_TTL = 600000;      // сколько держать выбранное пользователем фото (10 минут)
  var MAX_RICH = 20;          // сколько инфографик «О товаре» достаём с CDN
  var MAX_CDN_TRIES = 5;      // сколько раз на товар просим фото/описание при неудачах
  var CDN_RETRY_MS = 2500;    // пауза перед такой повторной попыткой

  // Наш собственный URL картинки: по нему видно, для какого товара он поставлен.
  var PATCHED_URL = /^https?:\/\/[^/]+\/vol\d+\/part\d+\/(\d{5,})\/images\/([a-z0-9x]+)\/(\d+)\.webp$/i;

  var state = {
    enabled: true,
    ui: true,
    pageNm: null,           // артикул, под который сейчас собраны наши блоки
    galleryDone: null,      // артикул, для которого галерея уже собрана
    richDone: null,         // «О товаре» уже собран для этого артикула
    notAdult: null,         // артикул, для которого точно известно: товар не 18+
    picked: null,           // фото, выбранное пользователем: {nm, index, until}
    win: null,              // кадр окна «быстрый просмотр»: {nm, index, until}
    winPending: null,       // nm, по которому для окна уже запрошен список фото
    winTries: {},           // nm -> сколько раз список фото для окна не удалось получить
    hover: null,            // плитка, на которую навели курсор: {nm, until}
    strip: null,            // собранная полоса фото: {nm, photos, row}
    stripScroll: null,      // прокрутка полосы: {nm, top} — возвращаем после пересборки
    photoCache: {},         // nm -> [{host,size,index}] — только точный список
    infoCache: {},          // 'card:nm' / 'rich:nm' -> данные с CDN (удачи; неудачи не кэшируем)
    cdnTries: {},           // nm -> сколько раз подряд CDN/блоки не удалось получить
    lastCard: null,         // {nm, ok, adult} — чем закончилась последняя проверка карточки
    galleryPending: null,   // nm, по которому запрос фото уже идёт
    richPending: null,      // 'nm:'+nm, по которому блок «О товаре» уже строится
    retryTimer: 0,          // отложенный повтор для случая «CDN не ответил»
    patched: [],            // <img> с подменённым src
    probes: new Map(),      // url -> Promise<boolean> (держим только удачные ответы)
    goodHost: null,
    hostsPromise: null,
    hostsRefreshed: false,
    running: false,
    observer: null,         // MutationObserver (чтобы повторный start() не плодил наблюдатели)
    pageListeners: false,   // popstate/visibility: подписываемся один раз на вкладку
    gen: 0,                 // номер настроек: если его изменили — результаты прошлого прохода выбрасываем
    resolveHosts: null,     // async (refresh:boolean) -> string[]
    fetchJson: null,        // async (url) -> object | null
    onCount: null,          // (stats) -> void
    button: null
  };

  /* ---------------- адреса CDN ---------------- */

  function allowedCdnHost(host) {
    if (typeof host !== 'string' || !/^[a-z0-9.-]+$/i.test(host)) return false;
    host = host.toLowerCase();
    for (var i = 0; i < ALLOWED_CDN_SUFFIXES.length; i++) {
      var suffix = ALLOWED_CDN_SUFFIXES[i];
      if (host === suffix || host.endsWith('.' + suffix)) return true;
    }
    return false;
  }

  function isAllowedImageUrl(value) {
    try {
      var url = new URL(value);
      return url.protocol === 'https:' && url.port === '' && allowedCdnHost(url.hostname);
    } catch (e) {
      return false;
    }
  }

  function normalizeHosts(values) {
    var out = [];
    for (var i = 0; i < (values || []).length; i++) {
      var host = typeof values[i] === 'string' ? values[i].trim().toLowerCase() : '';
      if (allowedCdnHost(host) && out.indexOf(host) === -1) out.push(host);
    }
    return out;
  }

  function rememberOriginal(img) {
    if (img.hasAttribute(ORIG_ATTR)) return;
    var original = {
      src: img.currentSrc || img.src || '',
      srcset: img.getAttribute('srcset'),
      sizes: img.getAttribute('sizes'),
      filter: img.style ? img.style.filter : '',
      title: img.getAttribute('title')
    };
    try {
      img.setAttribute(ORIG_ATTR, JSON.stringify(original));
    } catch (e) {
      /* атрибут не влез — просто не будет полной отмены правки */
    }
  }

  function restoreOriginal(img) {
    var raw = img.getAttribute(ORIG_ATTR);
    img.removeAttribute(ORIG_ATTR);
    if (!raw) return;

    var original;
    try {
      original = JSON.parse(raw);
    } catch (e) {
      return;
    }

    if (typeof original.src === 'string') img.src = original.src;

    if (original.srcset === null || original.srcset === undefined) img.removeAttribute('srcset');
    else img.setAttribute('srcset', original.srcset);

    if (original.sizes === null || original.sizes === undefined) img.removeAttribute('sizes');
    else img.setAttribute('sizes', original.sizes);

    if (original.title === null || original.title === undefined) img.removeAttribute('title');
    else img.setAttribute('title', original.title);

    if (img.style) img.style.filter = original.filter || '';
  }

  function hostsFromPage() {
    var out = [];
    for (var i = 0; i < document.images.length; i++) {
      var img = document.images[i];
      var m = (img.currentSrc || img.src || '').match(REAL_IMG);
      if (m && allowedCdnHost(m[1]) && out.indexOf(m[1].toLowerCase()) === -1) out.push(m[1].toLowerCase());
    }
    return out;
  }

  function hostList(refresh) {
    var fromDom = normalizeHosts(hostsFromPage());
    if (fromDom.length && !refresh) return Promise.resolve(fromDom);

    var resolve = state.resolveHosts;
    if (!resolve) return Promise.resolve(FALLBACK_HOSTS.slice());

    if (!refresh && state.hostsPromise) return state.hostsPromise;

    var p = resolve(!!refresh).then(function (hosts) {
      var list = normalizeHosts(hosts);
      for (var i = 0; i < FALLBACK_HOSTS.length; i++) {
        if (allowedCdnHost(FALLBACK_HOSTS[i]) && list.indexOf(FALLBACK_HOSTS[i]) === -1) {
          list.push(FALLBACK_HOSTS[i]);
        }
      }
      return list;
    }, function () { return normalizeHosts(FALLBACK_HOSTS); });

    if (!refresh) state.hostsPromise = p;
    return p;
  }

  function orderedHosts(hosts) {
    if (!state.goodHost) return hosts.slice();
    return [state.goodHost].concat(hosts.filter(function (h) { return h !== state.goodHost; }));
  }

  /* ---------------- поиск файла на CDN ---------------- */

  function probe(url) {
    if (!isAllowedImageUrl(url)) return Promise.resolve(false);
    if (state.probes.has(url)) return state.probes.get(url);
    var p = new Promise(function (resolve) {
      var done = false;
      var timedOut = false;
      var im = new Image();

      function finish(ok) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        im.onload = im.onerror = null;
        if (timedOut) {
          // зависание не кэшируем: следующий проход должен попробовать другое зеркало
          state.probes.delete(url);
          resolve(false);
          return;
        }
        resolve(ok);
      }

      var timer = setTimeout(function () { timedOut = true; finish(false); }, PROBE_TIMEOUT);
      im.referrerPolicy = 'no-referrer';
      im.decoding = 'async';
      im.onload = function () { finish(im.naturalWidth > 1); };
      im.onerror = function () { finish(false); };
      im.src = url;
    });
    state.probes.set(url, p);
    /* Неудачу не запоминаем: зеркало могло ответить 404 один раз (или страница
       в этот момент только дорисовывалась), а на следующем проходе кадр отдать.
       Кэш нужен, чтобы один и тот же запрос не шёл параллельно из двух проходов;
       удачные адреса фото неизменны, их держим. */
    p.then(function (ok) { if (!ok) state.probes.delete(url); });
    return p;
  }

  function realUrl(host, nm, size, index) {
    return 'https://' + host +
      '/vol' + Math.floor(nm / 100000) +
      '/part' + Math.floor(nm / 1000) +
      '/' + nm + '/images/' + size + '/' + index + '.webp';
  }

  /* Размер берём максимальный: big (до 900×1200), если его нет — c516x688,
     и в самом крайнем случае тот размер, который стоит в заглушке. */
  function sizeChain(token) {
    var chain = ['big', 'c516x688', token];
    var out = [];
    for (var i = 0; i < chain.length; i++) {
      if (chain[i] && out.indexOf(chain[i]) === -1) out.push(chain[i]);
    }
    return out;
  }

  function findRealUrl(nm, sizes, indexes, hosts, alive) {
    var ordered = orderedHosts(hosts);
    var chain = [];
    for (var a = 0; a < ordered.length; a++) {
      for (var b = 0; b < indexes.length; b++) {
        for (var c = 0; c < sizes.length; c++) {
          chain.push({ host: ordered[a], size: sizes[c], index: indexes[b] });
        }
      }
    }
    if (chain.length > CHAIN_LIMIT) chain = chain.slice(0, CHAIN_LIMIT);

    var i = 0;
    function next() {
      if (i >= chain.length) return Promise.resolve(null);
      if (alive && !alive()) return Promise.resolve(null);   // настройки сменились — не ждём CDN дальше
      var c = chain[i++];
      return probe(realUrl(c.host, nm, c.size, c.index)).then(function (ok) {
        if (ok) {
          state.goodHost = c.host;
          return realUrl(c.host, nm, c.size, c.index);
        }
        return next();
      });
    }
    return next();
  }

  /* ---------------- артикул и порядковый номер картинки ---------------- */

  function pageNm() {
    var m = location.href.match(NM_IN_HREF);
    return m ? m[1] : null;
  }

  /* Плитка, на которую навели курсор: «другие модели» в окне, цвета/размеры на
     странице товара. Именно она говорит, о каком товаре превью. Берём артикул
     из data-nm-id плитки или из её ссылки. */
  function noteHover(target) {
    if (!target || !target.closest) return;
    var tile = target.closest('[data-nm-id], [data-popup-nm-id], a[href*="/catalog/"]');
    if (!tile) return;
    var direct = tile.getAttribute('data-nm-id') || tile.getAttribute('data-popup-nm-id');
    var nm = (direct && /^\d{5,}$/.test(direct) ? direct : null) ||
      ((tile.getAttribute('href') || '').match(NM_IN_HREF) || [])[1];
    if (!nm) return;
    var h = state.hover;
    if (h && h.nm === nm) { h.until = Date.now() + HOVER_TTL; return; }   // та же плитка — продлеваем
    state.hover = { nm: nm, until: Date.now() + HOVER_TTL };
    /* Портал превью WB может быть один и тот же для разных плиток: перевешиваем
       ярлык, иначе превью другой модели останется с фото предыдущей. */
    [].slice.call(document.querySelectorAll('[' + PREVIEW_NM + ']')).forEach(function (el) {
      if (!el.querySelector('img')) el.removeAttribute(PREVIEW_NM);
      else el.setAttribute(PREVIEW_NM, nm);
    });
    schedule();                    // превью WB рисует с задержкой — проход нужен сразу
  }

  function hoverNm() {
    var h = state.hover;
    return h && Date.now() < h.until ? h.nm : null;
  }

  /* Превью-портал, в котором лежит картинка (свой артикул мы вешаем на него
     сами: WB перерисовывает слайды превью, а портал тот же). */
  function previewOf(img) {
    return img.closest ? img.closest(PREVIEW) : null;
  }

  function nmOf(img) {
    /* Превью при наведении на плитку модели: портал WB, где якорей артикула нет
       никаких (ни ссылок, ни data-nm-id, ни «Арт:»). Такой картинке не указ ни
       контейнер, в который портал попал, ни страница: на странице товара превью
       другой модели показывало первое фото самого этого товара. Верный товар
       подсказывает только плитка, на которую навели курсор. */
    var pv = previewOf(img);
    if (pv) {
      var stamped = pv.getAttribute(PREVIEW_NM);
      if (stamped) return stamped;
      var hv = hoverNm();
      if (hv) pv.setAttribute(PREVIEW_NM, hv);
      return hv;
    }

    var node = img;
    while (node && node !== document.body) {
      var direct = node.getAttribute && (node.getAttribute('data-nm-id') || node.getAttribute('data-popup-nm-id'));
      if (direct && /^\d{5,}$/.test(direct)) return direct;
      var href = node.getAttribute && node.getAttribute('href');
      var m = href && href.match(NM_IN_HREF);
      if (m) return m[1];
      node = node.parentElement;
    }
    var link = img.closest && img.closest('a[href*="/catalog/"]');
    if (link) {
      var m2 = (link.getAttribute('href') || '').match(NM_IN_HREF);
      if (m2) return m2[1];
    }
    /* «Быстрый просмотр» в каталоге: окно с галереей висит на <body>, карточка,
       с которой его открыли, — в другом месте дерева, артикула у окна нет.
       Адрес страницы каталога артикул тоже не даёт. Берём артикул текущего
       товара окна по его собственным якорям (см. windowNm). Только для модалки
       WB (.mo-modal__*) и только если картинка не внутри карточки: в остальном
       гадать по ссылкам нельзя, иначе чужой артикул приедет из соседней карточки. */
    var win = windowOf(img);
    if (win && !cardOf(img)) {
      var nmWin = windowNm(win);
      if (nmWin) return nmWin;
    }
    return pageNm();
  }

  function cardOf(img) {
    return img.closest(
      '[data-nm-id], [data-popup-nm-id], [class*="catalogCard"], [class*="product-card"], [class*="search-item"], [class*="tile"]'
    );
  }

  /* Номер фотографии: 1-я, 2-я, 3-я ... у этого товара.

     Надёжнее всего номер в alt: WB сама подписывает кадры галереи товара
     («Product image 3»), и именно этот номер остаётся правильным, когда
     пользователь листает галерею — WB тогда держит в разметке только активный
     слайд, и «позиция» у него всегда первая. Если WB сама назвала номер,
     подставлять вместо него первое фото нельзя — получился бы дубль.

     Второй источник — позиция картинки среди картинок ЭТОГО ЖЕ ТОВАРА внутри
     одного контейнера (swiper или карточка). Считать надо именно среди своих:
     карусель «похожие товары» — тоже swiper, но там каждый слайд другой товар,
     и позиция слайда дала бы номер вроде «фото №13» у товара с тремя фото. */
  var ALT_NUM = /^(?:product image|image|фото(?:графия)?|изображение)\s*[№#]?\s*(\d{1,2})\b/i;
  var ALT_RATIO = /^(\d{1,2})\s*\/\s*\d{1,2}$/;

  function altIndexOf(img) {
    var alt = (img.getAttribute('alt') || '').trim();
    if (!alt) return null;
    var m = alt.match(ALT_NUM) || alt.match(ALT_RATIO);
    if (!m) return null;
    var n = parseInt(m[1], 10);
    return n > 0 && n <= 30 ? n : null;
  }

  /* Контейнер, внутри которого картинки относятся к одному товару. */
  function unitOf(img) {
    return (img.closest && img.closest('.swiper-wrapper')) || cardOf(img);
  }

  /* Картинки, которые обязаны показывать ТОТ ЖЕ кадр, что выбрал человек:
     главный слайд галереи, главный слайд окна WB на весь экран (по клику по
     кадру WB создаёт окно со СВОИМ mainSlider-- и одним слайдом) и единственная
     миниатюра взрослого товара. У 18+ товара WB везде оставляет один слайд с
     alt «Product image 1», поэтому номер из alt там ничего не значит: окно на
     весь экран раскрывало бы фото №1, даже человек уже листнул до №5.
     Миниатюры нормальной галереи (их несколько) не трогаем — у каждой свой
     номер, и замена дала бы дубли. */
  function followsPicked(img, nm) {
    var slide = img.closest && img.closest('[class*="mainSlider--"]');
    if (!slide) {
      var rail = img.closest && img.closest('[class*="miniaturesWrapper"]');
      if (!rail) return false;
      var own = 0;
      [].slice.call(rail.querySelectorAll('img')).forEach(function (el) {
        if (nmOf(el) === String(nm)) own++;
      });
      return own <= 1;                   // миниатюра одна — это обложка того же кадра
    }
    /* Кадр страницы — подсказка только для показа ЭТОГО ЖЕ товара: окно на весь
       экран, открытое от кадра страницы, обязано показать тот же кадр. Окно
       «быстрый просмотр» в каталоге показывает ДРУГОЙ товар — чужой кадр №4
       подставлять нельзя, там правильный номер приходит из alt. Если главного
       кадра страницы вообще нет (в каталоге) или он про другое, окно стартует
       со своего первого фото. */
    var page = mainPhoto();
    return !!page && nmOf(page) === String(nm) && shownFrame(nm) > 0;
  }

  /* Какой НАШ кадр сейчас стоит в главный слайд галереи (0 — если главного
     кадра нет или он не наш). Артикул берём из подставленного нами адреса, а
     не из контейнера: при смене варианта WB меняет артикул в разметке, а в
     <img> ещё висит наш URL старого товара, и номер старого товара новым не
     подсказка — у них разное число фото. */
  function shownFrame(nm) {
    var img = mainPhoto();
    if (!img || img.getAttribute(ATTR) !== 'ok') return 0;
    var mine = (img.getAttribute('data-wb18-url') || '').match(PATCHED_URL);
    if (!mine || mine[1] !== String(nm)) return 0;
    return indexOfImg(img) || 0;
  }

  function wantedIndexes(img, nm) {
    /* Кадр окна «быстрый просмотр»: свой шаг в окне держим, только пока товар в
       окне тот же (в окне свой список кадров, и кадр страницы ему не указ).
       Открыли другую модель — окно начинает с первого фото (номер подскажет
       alt WB), фото предыдущей модели оставлять нельзя. */
    var win = windowOf(img);
    if (win && isQuickView(win)) {
      var w = state.win;
      if (w && w.nm === String(nm) && w.index > 0 && Date.now() < w.until) {
        var want = [w.index];
        if (w.index !== 1) want.push(1);          // этого кадра нет на CDN — хотя бы обложка
        return want;
      }
      var wa = altIndexOf(img);
      if (wa) return [wa];
    }
    /* Держим выбор человека: WB своим рендером тянет в главный кадр фото №1,
       а окно на весь экран подписывает единственный слайд alt'ом
       «Product image 1». Сначала берем кадр, который УЖЕ стоит на странице, —
       он правильный и тогда, когда выбор пользователя «протух» (PICK_TTL), но
       картинку мы не меняли. Выбор (`picked`) нужен на тот момент, когда кадр
       после клика ещё не подставлен: быстрый второй клик иначе читает старый
       кадр и шаг «теряется». */
    if (followsPicked(img, nm)) {
      var shown = shownFrame(nm);
      var picked = state.picked;
      var fresh = picked && picked.nm === String(nm) && Date.now() < picked.until ? picked.index : 0;
      /* Шаг ещё не подставлен в кадр (запрос висит) — окно идём за новым
         выбором, а кадр за ним доедет тем же проходом. Новый номер ставим
         первым, старый в запасе: временная осечка CDN не должна откатывать
         окно на кадр, которого человек уже не видел. */
      var want = [];
      if (fresh) want.push(fresh);
      if (shown && shown !== fresh) want.push(shown);
      if (want.length) return want;
    }
    var alt = altIndexOf(img);
    if (alt) return [alt];

    var out = [];
    var unit = unitOf(img);
    if (unit) {
      var all = [].slice.call(unit.querySelectorAll('img'));
      var same = all.filter(function (el) { return nmOf(el) === nm; });
      var p = same.indexOf(img);
      if (p >= 0) {
        out.push(p + 1);
        if (same.length < 2 && p + 1 !== 1) out.push(1);   // карточка: иначе берём обложку
      }
    }
    if (!out.length) out.push(1);
    return out;
  }

  /* ---------------- подтверждение возраста ----------------

      Пока посетитель не ответил WB на вопрос о возрасте, страница должна
      оставаться ровно такой, как её показывает WB: заглушки и размытие.
      Само подтверждение WB держит в localStorage в ключе `__ac`
      ({state, state21, dtExp}, выдаётся на час) — его и читаем. Как только
      человек нажимает «Да, мне есть 18 лет», WB перезаписывает ключ и
      перерисовывает страницу; наблюдатель за DOM позовёт новый проход. */

  var AGE_KEY = '__ac';

  /* Надпись кнопки подтверждения: «Да, мне есть 18 лет» или «Мне есть 21 год». */
  var AGE_PROMPT = /мне\s+есть\s+(18|21)/i;

  /* Вопрос про возраст прямо на странице — значит подтверждения нет, даже если
     ключ `__ac` говорит об обратном (WB может спрашивать про 21+ заново). */
  function agePromptVisible() {
    var nodes = document.querySelectorAll('button, a[href], [role="button"]');
    for (var i = 0; i < nodes.length; i++) {
      var text = (nodes[i].textContent || '').replace(/\s+/g, ' ').trim();
      if (!text || text.length > 60 || !AGE_PROMPT.test(text)) continue;
      if (nodes[i].getClientRects().length || nodes[i].offsetParent) return true;
    }
    return false;
  }

  function ageConfirmed() {
    try {
      var raw = window.localStorage.getItem(AGE_KEY);
      if (!raw) return false;
      var st = JSON.parse(raw);
      if (!st) return false;
      /* `state` — ответ на вопрос «Вам есть 18 лет» (проверено на живой странице:
         после подтверждения там true). `state21` WB использует для порога 21+;
         явный отказ (`state: false`) не перекрывается ничем. */
      if (st.state !== true && !(st.state21 === true && st.state !== false)) return false;
      if (st.dtExp && Date.now() > +st.dtExp) return false;   // подтверждение протухло — WB спросит снова
    } catch (e) {
      return false;   // ключа нет или он другой формы — считаем, что возраст не подтверждён
    }
    return !agePromptVisible();
  }

  /* ---------------- основной проход ---------------- */

  function mark(img, value) {
    img.setAttribute(ATTR, value);
  }

  function patchAll() {
    if (state.running || !state.enabled) return Promise.resolve();

    if (!ageConfirmed()) {
      // До подтверждения ничего не подставляем; если до этого подставили — убираем,
      // чтобы фото не остались открытыми за спиной у вопроса о возрасте.
      if (state.patched.length || stats().restored || document.getElementById('wb18-photos')) restoreAll();
      diagnostics(productNm());   // «фото не вернулись» чаще всего значит age=0 — пусть это будет видно
      return Promise.resolve();
    }

    state.running = true;

    var targets = [];
    for (var i = 0; i < document.images.length; i++) {
      var img = document.images[i];
      var marked = img.getAttribute(ATTR);
      // no-nm и missing больше не трогаем; ok — только если WB снова подставила заглушку
      if (marked && marked !== 'ok') continue;
      var src = img.currentSrc || img.src || '';
      var nm = nmOf(img);
      var m = src.match(PLACEHOLDER);

      if (m) {
        if (!nm || !/^\d{5,}$/.test(nm)) { mark(img, 'no-nm'); continue; }
        targets.push({ img: img, nm: +nm, size: m[1].toLowerCase(), indexes: wantedIndexes(img, nm) });
        continue;
      }

      // Картинка уже наша. Но на странице товара переключают вариант (другой артикул),
      // и WB оставляет в этом <img> наш URL старого товара — вот он и «не меняется».
      if (marked === 'ok' && nm && /^\d{5,}$/.test(nm)) {
        var mine = src.match(PATCHED_URL);
        if (mine && mine[1] !== nm) {
          targets.push({ img: img, nm: +nm, size: mine[2], indexes: wantedIndexes(img, nm) });
        }
      }
    }

    if (!targets.length) {
      state.running = false;
      afterPass();
      return Promise.resolve();
    }

    return hostList(false).then(function (hosts) {
      var queue = targets.slice();
      var limit = 8;
      var gen = state.gen;

      // Проход актуален, только пока включено расширение и настройки не менялись.
      function alive() { return state.enabled && state.gen === gen; }

      function worker() {
        if (!alive()) { queue.length = 0; return Promise.resolve(); }
        if (!queue.length) return Promise.resolve();
        var t = queue.shift();
        var sizes = sizeChain(t.size);
        return findRealUrl(t.nm, sizes, t.indexes, hosts, alive).then(function (url) {
          // Пока ждали CDN, могли выключить или сменить качество — результат не применим.
          if (!alive()) { queue.length = 0; return Promise.resolve(); }
          if (url) {
            rememberOriginal(t.img);
            t.img.setAttribute(ATTR, 'ok');
            t.img.setAttribute('data-wb18-url', url);
            t.img.setAttribute(NUM_ATTR, (url.match(PATCHED_URL) || [])[3] || '1');
            t.img.removeAttribute('srcset');
            t.img.removeAttribute('sizes');
            t.img.src = url;
            t.img.style.filter = 'none';
            t.img.title = 'WB фото 18+ · артикул ' + t.nm;
            if (state.patched.indexOf(t.img) === -1) state.patched.push(t.img);
          } else {
            rememberOriginal(t.img);
            t.img.setAttribute(ATTR, 'missing');
            t.img.title = 'WB: фото этого товара нет на CDN';
            if (state.patched.indexOf(t.img) === -1) state.patched.push(t.img);
          }
          report();
          return worker();
        });
      }

      var pool = [];
      for (var w = 0; w < limit; w++) pool.push(worker());
      return Promise.all(pool);
    }).then(function () {
      state.running = false;
      // Если ни один хост не отдал фото — просим свежий конфиг CDN один раз на страницу.
      if (state.enabled && !stats().restored && !state.hostsRefreshed && stats().missing > 0) {
        state.hostsRefreshed = true;
        return hostList(true).then(function () { return patchAll(); });
      }
      afterPass();
    }).catch(function () {
      state.running = false;
    });
  }

  function hasOrig(img) {
    return img.hasAttribute(ORIG_ATTR);
  }

  /* Вернуть всё как было: заглушки на место. */
  function restoreAll() {
    state.gen++;               // все незавершённые проходы становятся неактуальными
    if (state.retryTimer) { clearTimeout(state.retryTimer); state.retryTimer = 0; }
    state.galleryPending = null;
    state.richPending = null;
    var list = state.patched;
    for (var i = 0; i < list.length; i++) {
      var img = list[i];
      img.removeAttribute(ATTR);
      img.removeAttribute('data-wb18-url');
      img.removeAttribute(NUM_ATTR);
      restoreOriginal(img);
    }
    state.patched = [];
    var left = document.querySelectorAll('img[' + ATTR + '="missing"]');
    for (var j = 0; j < left.length; j++) left[j].removeAttribute(ATTR);
    dropExtras();
    report();
  }

  /* Куда WB сама вставила заглушку поверх нашей картинки — возвращаем её же URL
     сразу, без ожидания следующего прохода: иначе на карточках картинка
     мигает каждые пару секунд (WB сама перелистывает фото при наведении).
     Если при этом товар другой (переключили вариант) — не возвращаем старый URL,
     пусть проход поставит картинку нового товара. */
  function keepOurs(img) {
    if (img.getAttribute(ATTR) !== 'ok') return;
    var ours = img.getAttribute('data-wb18-url');
    if (!ours) return;
    var src = img.currentSrc || img.src || '';
    if (!PLACEHOLDER.test(src)) return;
    var mine = ours.match(PATCHED_URL);
    var nm = nmOf(img);
    if (mine && nm && /^\d{5,}$/.test(nm) && mine[1] !== nm) return;   // это уже другой товар
    if (img.src !== ours) img.src = ours;
  }

  /* ---------------- счётчик и кнопка на странице ---------------- */

  function stats() {
    // Считаем по DOM: тогда цифра не разъезжается с тем, что реально на экране
    // (WB перерисовывает карточки, и счётчик должен отражать текущее состояние).
    return {
      enabled: state.enabled,
      restored: document.querySelectorAll('img[' + ATTR + '="ok"]').length,
      missing: document.querySelectorAll('img[' + ATTR + '="missing"]').length,
      patched: state.patched.length
    };
  }

  function report() {
    if (typeof state.onCount === 'function') state.onCount(stats());
    paintButton();
  }

  function paintButton() {
    if (!state.ui) return;
    var b = state.button;
    if (!b) return;
    var s = stats();
    b.label.textContent = s.enabled
      ? '🔞 фото WB: ' + s.restored + (s.missing ? ' (нет ' + s.missing + ')' : '') + ' — скрыть'
      : '🔞 фото WB: выключено — показать';
  }

  function buildButton(onToggle) {
    if (!state.ui) return;
    if (state.button) return;
    var box = document.createElement('div');
    box.setAttribute('id', 'wb18-button');
    box.style.cssText = 'position:fixed;left:12px;bottom:12px;z-index:2147483647;display:flex;align-items:center;' +
      'gap:6px;background:#111;color:#fff;padding:6px 8px;border-radius:9px;font:13px/1.3 system-ui,sans-serif;' +
      'box-shadow:0 2px 10px rgba(0,0,0,.35);opacity:.9';

    var label = document.createElement('span');
    label.style.cssText = 'cursor:pointer';
    label.title = 'Клик — показать / скрыть фото 18+ (сохраняется для всех вкладок)';
    label.addEventListener('click', onToggle);

    var close = document.createElement('span');
    close.textContent = '×';
    close.style.cssText = 'cursor:pointer;padding:0 4px;color:#aaa';
    close.title = 'Спрятать кнопку до перезагрузки страницы';
    close.addEventListener('click', function () {
      box.remove();
      state.button = null;
    });

    box.appendChild(label);
    box.appendChild(close);
    document.body.appendChild(box);
    state.button = { box: box, label: label };
    paintButton();
  }

  /* ---------------- все фото товара ----------------

     На .by у товара 18+ в галерее остаётся один кадр: WB просто не добавляет
     остальные слайды в разметку (их не заглушают, их нет). Сколько кадров на
     самом деле — берём из card.json на CDN (поле media.photo_count), а если
     файла нет — перебираем индексы 1..MAX_PHOTO. Полосу миниатюр ставим на
     место колонки миниатюр WB (там остаётся одна штука) и кликом по миниатюре
     делаем фото главным кадром.                                                    */

  function isProductPage() {
    return /\/catalog\/\d{5,}\/detail\.aspx/.test(location.pathname) ||
      !!document.querySelector('[class*="mainSlider--"]');
  }

  function mainPhoto() {
    var all = pageSliders();
    return all.length ? all[0] : null;
  }

  /* Слайды галереи СТРАНИЦЫ: окно WB (на весь экран, быстрый просмотр) висит в
     своей модалке и не является главным кадром — закрытая модалка часто остаётся
     в DOM, и брать из неё номер или строить в ней наши блоки нельзя. */
  function pageSliders() {
    var all = document.querySelectorAll('[class*="mainSlider--"] img');
    return [].slice.call(all).filter(function (img) {
      return !img.closest || !img.closest(MODAL);
    });
  }

  /* Картинка главного кадра окна WB («быстрый просмотр», галерея на весь экран):
     внутри модалки и внутри её галереи mainSlider--. Чужие картинки модалки
     (промо-блок, плитка «Похожие») под правило про артикул окна не попадают. */
  function windowOf(img) {
    if (!img.closest) return null;
    var win = img.closest(MODAL);
    if (!win) return null;
    return img.closest('[class*="mainSlider--"]') ? win : null;
  }

  /* Класс компонента WB может стоять и на самой коробке окна, и на его
     внутреннем блоке — проверяем и там, и там. */
  function hasCls(win, needle) {
    if (win.className && win.className.indexOf(needle) !== -1) return true;
    return !!win.querySelector('[class*="' + needle + '"]');
  }

  /* Галерея на весь экран: там WB сама рисует миниатюры и свои стрелки, наш
     кадр ей подсказывает выбор со страницы — своё вмешательство не нужно. */
  function isFullscreen(win) {
    return hasCls(win, FULLSCREEN);
  }

  /* Только окно «быстрый просмотр»: положительный признак productPreview--
     (у галереи на весь экран его нет). */
  function isQuickView(win) {
    if (!win || isFullscreen(win)) return false;
    return hasCls(win, QUICK_VIEW);
  }

  /* Артикул товара, который окно показывает СЕЙЧАС (проверено на живом
     wildberries.by 04.12.2026). Порядок якорей:
       1) кнопки «Отзывы» и «Вопросы» окна — они всегда про текущий товар;
       2) ссылка «к товару» с параметрами (?si= / ?size= / ?imtId=) — её WB
          лепит из карточки, из которой открыли окно;
       3) надпись «Арт: 123456789» в тексте окна;
       4) если все ссылки окна называют один и тот же артикул — он.
     Плитки «Похожие» и «другие модели» (a.slideAnchor--… с data-nm-id) ведут на
     чужие артикулы: в пунктах 1-2 их нет (у них ссылки без параметров), пунктом
     4 окно не угадывается. Не угадываем — лучше оставить заглушку, чем поставить
     фото чужого товара. */
  function windowNm(win) {
    function articles(sel, onlyWithQuery) {
      var out = [];
      [].slice.call(win.querySelectorAll(sel)).forEach(function (a) {
        var href = a.getAttribute('href') || '';
        if (onlyWithQuery && href.indexOf('?') === -1) return;
        var m = href.match(NM_IN_HREF);
        if (m && out.indexOf(m[1]) === -1) out.push(m[1]);
      });
      return out;
    }

    var fb = articles('a[href*="/feedbacks"], a[href*="/questions"]');
    if (fb.length === 1) return fb[0];

    var det = articles('a[href*="detail.aspx"]', true);
    if (det.length === 1) return det[0];
    if (det.length > 1) return null;          // ссылки спорят — не угадываем

    var txt = (win.innerText || '').match(ART_TEXT);
    if (txt) return txt[1];

    var all = articles('a[href]');
    return all.length === 1 ? all[0] : null;
  }

  function galleryRoot() {
    var all = pageSliders();
    if (!all.length) return null;
    var main = all[0].closest('[class*="mainSlider--"]');
    return (main.closest && main.closest('[class*="mediaSlider"]')) || main.parentElement;
  }

  function galleryNm() {
    var m = location.href.match(NM_IN_HREF);
    if (m) return m[1];
    var img = mainPhoto();
    return img ? nmOf(img) : null;
  }

  /* Артикул страницы товара. Сначала адрес — он не врёт при SPA-переходе.
     Если адреса нет (наши тестовые страницы), берём номер из главного кадра,
     но только когда страница и правда похожа на товар: в каталоге у картинок
     тоже есть артикул, и брать его оттуда нельзя — ядро решило бы, что это тот
     же товар, который смотрели минуту назад, и не перестроил бы блоки. Кадр
     ищем среди слайдов страницы: картинка из окна WB артикул страницы не
     подсказывает (в каталоге окна вообще нет главного кадра). */
  function productNm() {
    var m = location.href.match(NM_IN_HREF);
    if (m) return m[1];
    if (!isProductPage() || !galleryRoot()) return null;
    var frame = mainPhoto();
    return frame ? nmOf(frame) : null;
  }

  /* Какой номер кадра стоит в этом <img>: сначала наш номер, потом адрес CDN. */
  var IMG_INDEX = /\/images\/[a-z0-9x]+\/(\d+)\./i;

  function indexOfImg(img) {
    var n = img.getAttribute && img.getAttribute(NUM_ATTR);
    if (n && +n > 0) return +n;
    var m = (img.currentSrc || img.src || '').match(IMG_INDEX);
    return m ? +m[1] : null;
  }

  /* Сколько РАЗНЫХ кадров этого товара WB показывает сама. Считаем именно
     номера, а не количество <img>: главный кадр и единственная миниатюра WB —
     одно и то же фото, и по числу картинок полоса казалась ненужной там, где
     кадров много. */
  function countShownPhotos(nm) {
    var gal = galleryRoot();
    if (!gal) return 0;
    var seen = {};
    var n = 0;
    [].slice.call(gal.querySelectorAll('img')).forEach(function (el) {
      if (el.closest && el.closest('#wb18-photos')) return;   // свои миниатюры не считаем
      if (nmOf(el) !== String(nm)) return;
      var i = indexOfImg(el);
      if (!i || seen[i]) return;
      seen[i] = true;
      n++;
    });
    return n;
  }

  /* Карточка товара на том же CDN: там точное число фото, полное описание и
     инфографика. WB отдаёт эти файлы и для взрослых товаров — просто не
     показывает их в карточке. */

  function infoUrl(host, nm, file) {
    var n = +nm;
    return 'https://' + host + '/vol' + Math.floor(n / 100000) + '/part' + Math.floor(n / 1000) +
      '/' + n + '/info/ru/' + file;
  }

  function fetchJson(url) {
    if (!isAllowedImageUrl(url)) return Promise.resolve(null);

    var bridge = state.fetchJson;
    if (typeof bridge === 'function') {
      return Promise.resolve(bridge(url)).then(function (json) {
        return json && typeof json === 'object' ? json : null;
      }, function () {
        return null;
      });
    }

    // Прямой fetch оставлен для автономных тестов страницы. В расширении
    // content.js всегда передаёт fetchJson, и запрос идёт через background.
    return new Promise(function (resolve) {
      var settled = false;
      var ctl = null;
      try { if (typeof AbortController === 'function') ctl = new AbortController(); } catch (e) { ctl = null; }
      var timer = setTimeout(function () {
        settled = true;
        if (ctl) { try { ctl.abort(); } catch (e) { /* уже поздно */ } }
        resolve(null);
      }, 6000);
      fetch(url, {
        cache: 'no-store',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        signal: ctl ? ctl.signal : undefined
      })
        .then(function (r) { return r && r.ok ? r.json() : null; })
        .then(function (json) { clearTimeout(timer); if (!settled) resolve(json || null); })
        .catch(function () { clearTimeout(timer); resolve(null); });
    });
  }

  /* Пробуем зеркала одно за другим, пока не придёт JSON карточки. */
  function cardInfo(nm, hosts) {
    var key = 'card:' + nm;
    if (Object.prototype.hasOwnProperty.call(state.infoCache, key)) return Promise.resolve(state.infoCache[key]);
    var ordered = orderedHosts(hosts);
    var i = 0;
    function next() {
      /* Неудачу не кэшируем: одна просроченная попытка (работник только что
         встал, зеркало не ответило) иначе закрыла бы товару фото и описание
         до самой перезагрузки страницы. */
      if (i >= ordered.length) return Promise.resolve(null);
      return fetchJson(infoUrl(ordered[i++], nm, 'card.json')).then(function (json) {
        if (json && (json.media || json.description)) { state.infoCache[key] = json; return json; }
        return next();
      });
    }
    return next();
  }

  /* Инфографика: блоки rich_v1.json (картинки, видео) — их WB из страницы вырезает. */
  function richInfo(nm, hosts) {
    var key = 'rich:' + nm;
    if (Object.prototype.hasOwnProperty.call(state.infoCache, key)) return Promise.resolve(state.infoCache[key]);
    var ordered = orderedHosts(hosts);
    var i = 0;
    function next() {
      if (i >= ordered.length) return Promise.resolve(null);   // неудачу не кэшируем
      return fetchJson(infoUrl(ordered[i++], nm, 'rich_v1.json')).then(function (json) {
        if (!json || !Array.isArray(json.content)) return next();
        var out = { images: [], videos: 0 };
        json.content.forEach(function (group) {
          (group.blocks || []).forEach(function (b) {
            if (b.image && typeof b.image.src === 'string') {
              var src = b.image.src.trim();
              if (src.slice(0, 2) === '//') src = 'https:' + src;
              src = src.replace(/\/+$/, '') + '.webp';
              if (isAllowedImageUrl(src) && out.images.length < MAX_RICH) out.images.push(src);
            } else if (b.video && b.video.src) {
              out.videos++;
            }
          });
        });
        state.infoCache[key] = out;
        return out;
      });
    }
    return next();
  }

  function collectPhotos(nm, hosts) {
    if (state.photoCache[nm]) return Promise.resolve(state.photoCache[nm]);
    var ordered = orderedHosts(hosts);

    function fromCount(card) {
      var n = card && card.media ? card.media.photo_count : 0;
      if (!(n > 1)) return null;
      var out = [];
      for (var k = 1; k <= Math.min(n, MAX_PHOTO); k++) {
        out.push({ host: ordered[0], size: 'c516x688', index: k });
      }
      state.photoCache[nm] = out;
      return out;
    }

    /* Точное число фото берём из card.json; если файла нет — перебираем индексы. */
    return cardInfo(nm, hosts).then(function (card) {
      var exact = fromCount(card);
      if (exact) return exact;

      var sizes = ['big', 'c516x688'];
      var found = [];

      function done() {
        /* Список, собранный перебором индексов, кэшируем только когда он явно
           закончился более чем одним фото: одна неудачная попытка (зеркало
           ответило 404, страница ещё дорисовывается) иначе оставила бы товар
           без полосы фото до самой перезагрузки. */
        if (found.length > 1) state.photoCache[nm] = found;
        return found;
      }
      function tryIndex(k) {
        if (k > MAX_PHOTO) return Promise.resolve(done());
        var i = 0;
        function tryNext() {
          if (i >= ordered.length * sizes.length) return Promise.resolve(done());
          var host = ordered[Math.floor(i / sizes.length)];
          var size = sizes[i % sizes.length];
          i++;
          return probe(realUrl(host, nm, size, k)).then(function (ok) {
            if (ok) {
              found.push({ host: host, size: size, index: k });
              return tryIndex(k + 1);          // фото идут подряд: следующий индекс
            }
            return tryNext();                  // пробуем другое зеркало/размер
          });
        }
        return tryIndex(1);
      }
      return tryIndex(1);
    });
  }

  /* Главное фото по клику: сначала big, если такого нет — размер поменьше.
     `img` — какой кадр переклеиваем (по умолчанию главный кадр страницы);
     `inWindow` — кадр окна «быстрый просмотр», его выбор живёт отдельно. */
  function showIndexPhoto(host, nm, index, img, inWindow) {
    var big = realUrl(host, +nm, 'big', index);
    probe(big).then(function (ok) {
      showPhoto(ok ? big : realUrl(host, +nm, 'c516x688', index), index, img, inWindow);
    });
  }

  function showPhoto(url, index, img, inWindow) {
    var frame = img || mainPhoto();
    if (!frame) return;
    var m = url.match(PATCHED_URL);
    // Выбор страницы помним для кадра страницы: по нему сверяется окно на весь экран.
    if (m && !inWindow) state.picked = { nm: m[1], index: +index, until: Date.now() + PICK_TTL };
    rememberOriginal(frame);
    frame.setAttribute(ATTR, 'ok');
    frame.setAttribute('data-wb18-url', url);
    frame.setAttribute(NUM_ATTR, index);
    frame.removeAttribute('srcset');
    frame.removeAttribute('sizes');
    frame.referrerPolicy = 'no-referrer';
    frame.src = url;
    frame.style.filter = 'none';
    if (state.patched.indexOf(frame) === -1) state.patched.push(frame);
    report();
  }

  /* Куда ставить полосу. У взрослого товара в левой колонке галереи WB
     оставляет одну миниатюру (вертикальный «свайпер» miniaturesWrapper--…).
     Ставим свою полосу ровно на её место и эту единственную миниатюру прячем:
     ширина ряда галереи не меняется, поэтому страница не разъезжается.
     Если колонки миниатюр нет (другая вёрстка), полоса становится под главный
     кадр, но всё равно ВНУТРИ колонки галереи: соседом с mediaSlider ставить
     нельзя — она попадёт во flex-ряд страницы, сожмётся до 90 px и стрянет
     вёрстку. */

  function railParts() {
    var wrap = document.querySelector('[class*="miniaturesWrapper"]');
    if (!wrap) return null;
    var rail = (wrap.closest && wrap.closest('.swiper')) || wrap.parentElement;
    if (!rail || !rail.parentElement) return null;
    return { rail: rail, row: rail.parentElement };
  }

  function hideRail(rail) {
    rail.setAttribute('data-wb18-hidden', '1');
    rail.style.setProperty('display', 'none', 'important');
  }

  function restoreRails() {
    [].slice.call(document.querySelectorAll('[data-wb18-hidden]')).forEach(function (el) {
      el.removeAttribute('data-wb18-hidden');
      el.style.removeProperty('display');
    });
  }

  /* WB перерисовывает галерею своим рендером: колонка миниатюр может появиться
     заново, а наша полоса остаться — снова прячем миниатюры. Саму полосу с места
     НЕ двигаем: перестановка узла в DOM сбрасывает прокрутку внутри неё, и у
     пользователя скролл «возвращается в начало». */
  function keepRailHidden() {
    var box = document.getElementById('wb18-photos');
    if (!box) return;
    var parts = railParts();
    if (!parts || parts.rail === box) return;
    if (!parts.rail.hasAttribute('data-wb18-hidden')) hideRail(parts.rail);
  }

  function buildGallery(nm, photos) {
    var root = galleryRoot();
    if (!root) return false;            // колонки галереи ещё нет — попробуем в следующем проходе
    var old = document.getElementById('wb18-photos');
    if (old) {
      // полоса этого товара и в ней ещё есть миниатюры — трогать не нужно;
      // пустую (WB перерисовала блок) или от другого товара — пересобираем
      if (old.getAttribute('data-nm') === String(nm) && old.querySelectorAll('img').length) return true;
      old.remove();
    }

    var box = document.createElement('div');
    box.id = 'wb18-photos';
    box.setAttribute('data-nm', String(nm));
    var head = document.createElement('span');
    var row = document.createElement('div');
    box.appendChild(head);
    box.appendChild(row);

    var parts = railParts();
    if (parts) {
      // колонка миниатюр: вертикальная полоса с прокруткой, высота как у кадра
      var r = parts.rail.getBoundingClientRect();
      var w = Math.min(96, Math.max(56, Math.round(r.width) || 70));
      var h = Math.max(240, Math.round(r.height) || 520);
      box.style.cssText = 'box-sizing:border-box;flex:0 0 auto;width:' + w + 'px;max-height:' + h + 'px;' +
        'display:flex;flex-direction:column;gap:4px;padding:4px;background:#fff;border-radius:10px;' +
        'box-shadow:0 1px 6px rgba(0,0,0,.12);font:11px/1.25 system-ui,sans-serif;color:#666';
      head.style.cssText = 'flex:0 0 auto';
      row.style.cssText = 'display:flex;flex-direction:column;gap:4px;min-height:0;overflow-y:auto;' +
        'overflow-x:hidden;scrollbar-width:thin';
      var side = Math.round(w - 12);
      photos.forEach(function (p) { row.appendChild(makeThumb(nm, p, side, Math.round(side * 1.28))); });
      parts.row.insertBefore(box, parts.rail);
      hideRail(parts.rail);
    } else {
      // горизонтальная полоса под кадром: высокая, но не растягивает страницу
      box.style.cssText = 'box-sizing:border-box;display:flex;align-items:center;gap:6px;max-width:100%;' +
        'margin:8px 0 0;padding:6px 8px;background:#fff;border-radius:10px;' +
        'box-shadow:0 1px 6px rgba(0,0,0,.12);font:12px/1.3 system-ui,sans-serif;color:#666';
      head.style.cssText = 'flex:0 0 auto';
      row.style.cssText = 'display:flex;gap:6px;flex:1 1 auto;min-width:0;max-height:92px;overflow:auto;scrollbar-width:thin';
      photos.forEach(function (p) { row.appendChild(makeThumb(nm, p, 56, 74)); });
      root.appendChild(box);
    }

    // полосу пересобирают (смена варианта, перерисовка WB) — прокрутку возвращаем
    row.addEventListener('scroll', function () {
      state.stripScroll = { nm: String(nm), top: row.scrollTop };
    });
    if (state.stripScroll && state.stripScroll.nm === String(nm) && state.stripScroll.top) {
      row.scrollTop = state.stripScroll.top;
    }

    head.textContent = '🔞 ' + photos.length + (photos.length === MAX_PHOTO ? '+' : '') + ' фото';
    state.strip = { nm: String(nm), photos: photos, row: row };
    return true;
  }

  function makeThumb(nm, p, w, h) {
    var thumb = document.createElement('img');
    thumb.alt = 'Фото ' + p.index;
    thumb.loading = 'lazy';
    thumb.decoding = 'async';
    thumb.referrerPolicy = 'no-referrer';
    thumb.style.cssText = 'flex:0 0 auto;width:' + w + 'px;height:' + h + 'px;object-fit:cover;' +
      'border-radius:6px;cursor:pointer;border:2px solid transparent;background:#f0f0f0';
    thumb.title = 'Фото №' + p.index + ' — показать главным кадром';
    // миниатюра маленьким размером: не качать 18 картинок по 900×1200
    thumb.addEventListener('error', function oneTime() {
      thumb.removeEventListener('error', oneTime);
      thumb.src = realUrl(p.host, +nm, 'c516x688', p.index);
    });
    thumb.src = realUrl(p.host, +nm, 'c246x328', p.index);
    thumb.addEventListener('click', function () {
      pickPhoto(p.host, nm, p.index);
    });
    return thumb;
  }

  /* Подсветка активной миниатюры и прокрутка полосы к ней. */
  function markActive(nm, index) {
    var box = document.getElementById('wb18-photos');
    if (!box) return;
    var act = null;
    [].slice.call(box.querySelectorAll('img')).forEach(function (el) {
      var on = el.alt === 'Фото ' + index;
      el.style.borderColor = on ? '#a56cff' : 'transparent';
      if (on) act = el;
    });
    if (act && act.scrollIntoView) act.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  /* Кнопки «назад/вперёд» у главного кадра. У взрослого товара в слайдере WB
     один слайд, поэтому её стрелки листать нечего — заводим свои и листаем ими
     все найденные фото (по кругу), чтобы не кликать по каждой миниатюре. */
  /* Кнопка ‹ или ›: одна и та же на странице товара и в окне «быстрый просмотр». */
  function arrowButton(dir, onStep) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'wb18-arrow wb18-arrow--' + dir;
    b.setAttribute('aria-label', dir === 'prev' ? 'Предыдущее фото товара 18+' : 'Следующее фото товара 18+');
    b.setAttribute('data-wb18-dir', dir);
    b.textContent = dir === 'prev' ? '‹' : '›';
    b.style.cssText = 'position:absolute;top:50%;' + (dir === 'prev' ? 'left:10px' : 'right:10px') +
      ';transform:translateY(-50%);z-index:6;width:38px;height:38px;border:none;border-radius:50%;' +
      'background:rgba(255,255,255,.92);box-shadow:0 1px 6px rgba(0,0,0,.35);color:#333;' +
      'font:22px/1 system-ui,sans-serif;cursor:pointer;padding:0';
    b.addEventListener('mouseenter', function () { b.style.background = '#fff'; });
    b.addEventListener('mouseleave', function () { b.style.background = 'rgba(255,255,255,.92)'; });
    b.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      onStep(dir === 'prev' ? -1 : 1, b);
    });
    return b;
  }

  function ensureNav() {
    var host = document.querySelector('[class*="mainSlider--"]');
    if (!host || host.querySelector(':scope > .wb18-arrow')) return;
    ['prev', 'next'].forEach(function (dir) {
      host.appendChild(arrowButton(dir, function (delta, b) {
        // артикул берём в момент клика, а не в момент создания кнопки: при смене
        // модели кнопки остаются на месте, а товар в галерее уже другой
        var now = galleryNm();
        if (!now) return;
        b.setAttribute('data-wb18-nm', now);
        stepPhoto(now, delta);
      }));
    });
  }

  /* Стрелки без нашей полосы — пустышка: листать нечем (товар обычный или его
     фото ещё не найдены). Убираем, чтобы не оставлять мёртвые кнопки. Кнопки
     окна «быстрый просмотр» тут ни при чём: их снимает winPass, когда в окне
     листать нечем, и dropExtras — когда расширение выключили. */
  function ourNav() {
    return [].slice.call(document.querySelectorAll('.wb18-arrow, .wb18-counter'));
  }

  function dropNav() {
    ourNav().forEach(function (el) {
      if (el.closest && el.closest(MODAL)) return;
      el.remove();
    });
  }

  function dropAllNav() {
    ourNav().forEach(function (el) { el.remove(); });
  }

  /* Какой номер сейчас в главном кадре. Быстрее всего — по нашему закреплённому
     выбору: если пользователь уже кликнул, кадр ещё может подгружаться. */
  function currentPhotoIndex(nm) {
    var p = state.picked;
    if (p && p.nm === String(nm) && Date.now() < p.until) return p.index;
    var img = mainPhoto();
    if (!img) return 0;
    return indexOfImg(img) || 0;
  }

  /* Выбор фото (миниатюра или стрелка): закрепляем номер СРАЗУ, не дожидаясь
     ответа CDN, — иначе быстрый второй клик читает старый кадр и шаг «теряется». */
  function pickPhoto(host, nm, index) {
    index = +index;
    state.picked = { nm: String(nm), index: index, until: Date.now() + PICK_TTL };
    showIndexPhoto(host, nm, index);
    markActive(nm, index);
  }

  /* Чем листаем: фото текущего товара из полосы, а если полосу после смены модели
     ещё не успели пересобрать — уже найденным набором фото этого артикула. */
  function photoListOf(nm) {
    var strip = state.strip;
    if (strip && strip.nm === String(nm)) return strip.photos;
    var cached = state.photoCache[String(nm)];
    return cached && cached.length >= 2 ? cached : null;
  }

  function stepPhoto(nm, delta) {
    var list = photoListOf(nm);
    if (!list || list.length < 2) return;
    var at = 0, i;
    var cur = currentPhotoIndex(nm);
    for (i = 0; i < list.length; i++) if (list[i].index === cur) { at = i; break; }
    var next = list[(at + delta + list.length) % list.length];
    pickPhoto(next.host, nm, next.index);
  }

  /* ---------------- окно «быстрый просмотр» в каталоге ----------------

     У окна WB один слайд: ни своих стрелок, ни миниатюр там нет, все фото
     товара приносим мы. Полосу миниатюр в окно не ставим — в узком окне она
     съела бы треть кадра (решение пользователя), достаточно стрелок ‹ › и
     счётчика «3 / 12». Галерею на весь экран не трогаем: там WB рисует свои
     миниатюры и стрелки, а кадр ей подсказывает выбор со страницы.
     Выбор окна (state.win) отделён от страничного (state.picked): шаги в окне
     не двигают главный кадр страницы и карточку, с которой открыли окно.      */

  function quickView() {
    var found = null;
    [].slice.call(document.querySelectorAll(PAPER)).forEach(function (w) {
      if (!isQuickView(w)) return;
      if (!w.querySelector('[class*="mainSlider--"] img')) return;
      if (!w.getClientRects || !w.getClientRects().length) return;   // закрытое окно WB оставляет в DOM
      found = w;
    });
    return found;
  }

  /* Хост кнопок — swiper главного кадра: у него position:relative, так что
     стрелки ложатся ровно по краям фото. */
  function winHost(win) {
    var host = win.querySelector('[class*="mainSlider--"]');
    return host && host.querySelector('img') ? host : null;
  }

  function winFrame(win) {
    var host = winHost(win);
    return host ? host.querySelector('img') : null;
  }

  /* Какой кадр окна сейчас показан: сначала наш выбор окна, потом то, что стоит
     в <img>. */
  function winIndexOf(win, nm) {
    var w = state.win;
    if (w && w.nm === String(nm) && w.index > 0 && Date.now() < w.until) return w.index;
    var img = winFrame(win);
    return img ? (indexOfImg(img) || 0) : 0;
  }

  function updateWinCounter(win, nm) {
    var box = win.querySelector('.wb18-counter');
    var list = photoListOf(nm);
    if (!box || !list) return;
    var at = winIndexOf(win, nm);
    var seen = false;
    for (var i = 0; i < list.length; i++) if (list[i].index === at) { seen = true; break; }
    box.textContent = (seen ? at : list[0].index) + ' / ' + list.length;
  }

  /* Цифры окна в разметке — как data-wb18-dbg для страницы товара: по ним видно
     «фото не листается» = список фото не пришёл (total=?), а не сломанные кнопки. */
  function winDebug(win, nm) {
    var list = photoListOf(nm);
    win.setAttribute('data-wb18-win', [
      'nm=' + nm,
      'idx=' + winIndexOf(win, nm),
      'total=' + (list ? list.length : '?'),
      'tries=' + (state.winTries[String(nm)] || 0)
    ].join(' '));
  }

  function dropWinNav(win) {
    [].slice.call(win.querySelectorAll('.wb18-arrow, .wb18-counter')).forEach(function (el) { el.remove(); });
  }

  function winNav(win, nm) {
    var host = winHost(win);
    if (!host) return;
    var list = photoListOf(nm);
    if (!list || list.length < 2) { dropWinNav(win); return; }   // листать нечем — кнопки не вешаем
    if (host.querySelector(':scope > .wb18-arrow')) { updateWinCounter(win, nm); return; }
    ['prev', 'next'].forEach(function (dir) {
      host.appendChild(arrowButton(dir, function (delta) {
        // артикул окна берём в момент клика: в окне могли выбрать другую модель
        var now = windowNm(win);
        if (!now) return;
        stepWinPhoto(win, now, delta);
      }));
    });
    var c = document.createElement('span');
    c.className = 'wb18-counter';
    c.style.cssText = 'position:absolute;left:50%;bottom:12px;transform:translateX(-50%);z-index:6;' +
      'padding:3px 10px;border-radius:12px;background:rgba(0,0,0,.55);color:#fff;' +
      'font:13px/1.4 system-ui,sans-serif;pointer-events:none';
    host.appendChild(c);
    updateWinCounter(win, nm);
  }

  function stepWinPhoto(win, nm, delta) {
    var list = photoListOf(nm);
    if (!list) { winPhotos(nm); return; }   // список ещё не пришёл — просим и ждём следующего клика
    if (list.length < 2) return;
    var at = 0, i;
    var cur = winIndexOf(win, nm);
    for (i = 0; i < list.length; i++) if (list[i].index === cur) { at = i; break; }
    var next = list[(at + delta + list.length) % list.length];
    // номер закрепляем сразу: ответ CDN может идти дольше, чем следующий клик
    state.win = { nm: String(nm), index: next.index, until: Date.now() + PICK_TTL };
    showIndexPhoto(next.host, nm, next.index, winFrame(win), true);
    updateWinCounter(win, nm);
  }

  /* Сколько фото у товара окна — там же, где и для страницы товара: card.json
     (фото_count), неудачу повторяем не дольше MAX_CDN_TRIES раз. */
  function winPhotos(nm) {
    var key = String(nm);
    if (state.photoCache[key] || state.winPending === key) return;
    if ((state.winTries[key] || 0) >= MAX_CDN_TRIES) return;
    state.winPending = key;
    hostList(false).then(function (hosts) {
      return collectPhotos(nm, hosts);
    }).then(function (photos) {
      state.winPending = null;
      if (photos && photos.length > 1) delete state.winTries[key];
      else state.winTries[key] = (state.winTries[key] || 0) + 1;
      winPass();        // список пришёл — окна сами получат стрелки и счётчик
    }, function () {
      state.winPending = null;
      state.winTries[key] = (state.winTries[key] || 0) + 1;
    });
  }

  /* Открытое окно «быстрый просмотр» в этом проходе: свой артикул, свой список
     фото, свои кнопки. Закрытого окна нет — забываем выбор окна, чтобы старый
     номер не переехал на следующую карточку. */
  function winPass() {
    var win = quickView();
    if (!win) { state.win = null; return; }
    if (!ageConfirmed()) { dropWinNav(win); return; }   // до подтверждения и в окне чисто
    var nm = windowNm(win);
    if (!nm) { dropWinNav(win); return; }
    if (!state.win || state.win.nm !== nm) {
      state.win = { nm: nm, index: 0, until: 0 };   // в окне другой товар — начинаем с №1
      dropWinNav(win);                              // счётчик прошлой модели не нужен
    }
    winPhotos(nm);
    winNav(win, nm);
    winDebug(win, nm);
  }
  /* ---------------- блок «О товаре» (инфографика) ----------------

     Для 18+ товаров WB оставляет в разметке один превью-кадр, обёртку с классом
     hideRichByAdult--… и обрезку по высоте, а кнопку «Смотреть полностью»
     нажимает впустую. Делаем два шага:
       1) снимаем классы, размытие и обрезку — WB сама показала бы больше,
          если бы возраст был подтверждён (для этого и настройка про модалку);
       2) берём с CDN файлы card.json (полный текст описания, комплект) и
          rich_v1.json (все блоки инфографики) и показываем то, чего в странице
          нет: описание целиком и все картинки.
     WB эти файлы отдаёт и для взрослых товаров — прячет их только на экране. */

  var HIDE_RICH = /hideRichByAdult\S*|blurRichByAdult\S*|adultHideRich\S*/i;
  var RICH_CLS_ATTR = 'data-wb18-rich-cls';     // класс WB, который мы сняли с блока «О товаре»
  var RICH_STYLE_ATTR = 'data-wb18-rich-style'; // инлайн-стили, которые мы переписали в этом блоке

  /* Правила вшиваем стилем, а не правим inline: WB перерисовывает блок своим
     React-рендером и возвращает классы обратно за миллисекунды, а стиль живёт
     до конца загрузки страницы. Маркер html[data-wb18-rich] ставим только там,
     где WB сама пометила блок как «скрыто из-за 18+», — на обычных товарах
     длинная инфографика свёрнута намеренно и её не трогаем. */
  var RICH_CSS = 'html[data-wb18-rich] [class*="richPreviewWrapper"],' +
    'html[data-wb18-rich] [class*="richPreviewItems"]{max-height:none!important;height:auto!important;overflow:visible!important;}' +
    'html[data-wb18-rich] [class*="richPreviewItem"] img,' +
    'html[data-wb18-rich] [class*="richPreviewImage"]{filter:none!important;transform:none!important;' +
    'max-height:none!important;height:auto!important;width:100%!important;object-fit:contain!important;}';

  function markRich() {
    if (document.documentElement.getAttribute('data-wb18-rich')) return true;
    var hit = [].slice.call(document.querySelectorAll('[class*="ichPreview"], [class*="ichContent"]'))
      .some(function (el) { return typeof el.className === 'string' && HIDE_RICH.test(el.className); });
    if (!hit) return false;
    document.documentElement.setAttribute('data-wb18-rich', '1');
    var st = document.createElement('style');
    st.id = 'wb18-rich-style';
    st.textContent = RICH_CSS;
    document.head.appendChild(st);
    return true;
  }

  /* Инлайн-свойства с !important: размытие и обрезку WB задаёт своим классом,
     обычную запись он перебьёт. Перед этим один раз сохраняем то, что было, —
     при выключании (или когда подтверждение возраста протекло) блок должен
     получить разметку WB целиком, вместе с инлайн-стилями. */
  function stealStyle(el, props) {
    if (!el.hasAttribute(RICH_STYLE_ATTR)) el.setAttribute(RICH_STYLE_ATTR, el.getAttribute('style') || '');
    for (var i = 0; i < props.length; i++) el.style.setProperty(props[i][0], props[i][1], 'important');
  }

  function revealRichDom() {
    if (!markRich()) return false;
    var nodes = [].slice.call(document.querySelectorAll('[class*="ichPreview"], [class*="ichContent"]'))
      .filter(function (el) { return typeof el.className === 'string' && HIDE_RICH.test(el.className); });
    for (var i = 0; i < nodes.length; i++) {
      // класс прячем, но запоминаем: при выключении (или когда подтверждение
      // возраста протекло) WB должна получить свою разметку обратно
      if (!nodes[i].hasAttribute(RICH_CLS_ATTR)) nodes[i].setAttribute(RICH_CLS_ATTR, nodes[i].className);
      nodes[i].className = nodes[i].className.replace(new RegExp(HIDE_RICH.source, 'gi'), '').trim();
      var imgs = nodes[i].querySelectorAll('img');
      for (var j = 0; j < imgs.length; j++)
        stealStyle(imgs[j], [['filter', 'none'], ['transform', 'none'], ['max-height', 'none']]);
    }
    var items = document.querySelector('[class*="richPreviewItems"]');
    if (items) {
      var cs = window.getComputedStyle(items);
      var h = parseFloat(cs.height) || 0;
      if (h && h <= 400 && cs.overflow !== 'visible')
        stealStyle(items, [['max-height', 'none'], ['height', 'auto'], ['overflow', 'visible']]);
    }
    return true;
  }

  /* Полное описание и все инфографики — из файлов WB на CDN:
       <…>/<арт>/info/ru/card.json      → текст описания, состав, точное число фото
       <…>/<арт>/info/ru/rich_v1.json   → блоки инфографики (картинки и видео)
     У взрослого товара WB оставляет в странице один превью-кадр и описание
     целиком не отдаёт, поэтому блок собираем сами и ставим под блоком WB.
     Высоту ограничиваем прокруткой, чтобы страница не уезжала вниз. */

  function richAnchor() {
    return document.querySelector('[class*="richPreview"]') ||
      document.querySelector('[data-testid*="escription"], [class*="productDescription"]') || null;
  }

  /* Уже показывает WB сама часть описания или нет (по первым строкам текста). */
  function descriptionVisible(desc) {
    var needle = desc.slice(0, 60).replace(/\s+/g, ' ');
    if (needle.length < 12) return false;
    var blocks = [].slice.call(document.querySelectorAll('[class*="escription"], [class*="richContent"], [class*="textBlock"]'));
    return blocks.some(function (el) {
      return (el.innerText || '').replace(/\s+/g, ' ').indexOf(needle) !== -1;
    });
  }

  function buildRich(nm, hosts) {
    /* «Готово» ставим только когда блок действительно вставили: иначе одна
       неудачная попытка (CDN не ответил, блок WB ещё не дорисован) осталась бы
       отмеченной сделанной, и «О товаре» не появился бы до перезагрузки. */
    function fail() {
      if (state.richPending === 'nm:' + nm) state.richPending = null;
      if (state.richDone === 'nm:' + nm) state.richDone = null;
    }

    if (!richAnchor()) { fail(); return; }   // блок WB ещё не дорисован — попробуем в следующем проходе

    // Инфографику ищем только если WB сама говорит, что она есть (has_rich):
    // иначе на каждом товаре гоняем запросы, которые отдают 404.
    cardInfo(nm, hosts).then(function (card) {
      return Promise.all([
        Promise.resolve(card),
        card && !card.has_rich ? Promise.resolve({ images: [] }) : richInfo(nm, hosts)
      ]);
    }).then(function (res) {
      if (!state.enabled) return;
      /* Ответ пришёл позже, чем человек мог открыть другой товар: блоки прошлого
         артикула уже убраны, и вставлять их в страницу нового нельзя. */
      if (String(state.pageNm) !== String(nm)) { fail(); return; }
      var was = document.getElementById('wb18-rich');
      if (was) {
        /* Наш блок: если он собран с описанием (или карточку так и не отдали) —
           трогать не нужно. Если тогда карточки не было, а теперь она есть,
           блок пересобираем: иначе описание так и не появилось бы. */
        if (was.getAttribute('data-nm') === String(nm)) {
          if (was.getAttribute('data-wb18-full') === '1' || !res[0]) {
            state.richPending = null;
            state.richDone = 'nm:' + nm;
            return;
          }
        }
        was.remove();
      }
      var place = richAnchor();   // WB могла перерисовать свой блок — ищем место заново
      if (!place) { fail(); return; }
      var card = res[0] || {};
      var rich = res[1] || { images: [] };
      var desc = (card.description || '').trim();
      var images = rich.images || [];
      var contents = (card.contents || '').trim();
      if (!desc && images.length < 2) {
        /* Догавать нечего. Это решение «готово» только если карточку мы всё-таки
           получили: при недоступном CDN это неудача, и её надо повторить. */
        if (res[0]) { state.richPending = null; state.richDone = 'nm:' + nm; }
        else fail();
        return;
      }

      var box = document.createElement('div');
      box.id = 'wb18-rich';
      box.setAttribute('data-nm', String(nm));
      box.style.cssText = 'margin:8px 0 14px;padding:10px 12px;background:#fff;border-radius:12px;' +
        'box-shadow:0 1px 8px rgba(0,0,0,.14);font:13px/1.5 system-ui,sans-serif;color:#222;max-width:100%';

      var head = document.createElement('div');
      head.style.cssText = 'color:#666;font-size:12px;margin-bottom:6px';
      head.textContent = '🔞 «О товаре» полностью: ' + images.length + ' инфографик' + (desc ? ', всё описание' : '');
      box.appendChild(head);

      /* Один прокручиваемый блок вместо двух (текст и картинки листаются вместе).
         Внутри ничего не удерживаем: когда прокрутка дошла до конца, колесо
         уходит в страницу, а не упирается в блок. */
      var body = document.createElement('div');
      body.id = 'wb18-rich-body';
      body.style.cssText = 'max-height:min(620px,70vh);overflow-y:auto;scrollbar-width:thin;padding-right:8px';
      box.appendChild(body);

      if (desc && !descriptionVisible(desc)) {
        var text = document.createElement('div');
        // текст описания — самая читаемая часть: шрифт крупнее, межстрочный больше
        // max-width: на широкой странице строка в 1200 px не читается
        text.style.cssText = 'white-space:pre-line;font-size:14px;line-height:1.6;margin-bottom:12px;max-width:760px';
        text.textContent = desc;
        body.appendChild(text);
      }
      if (contents) {
        var kit = document.createElement('div');
        kit.style.cssText = 'color:#666;font-size:12px;margin-bottom:10px';
        kit.textContent = 'Комплект: ' + contents.replace(/\s+/g, ' ');
        body.appendChild(kit);
      }

      /* Картинки крупно, без своей прокрутки: скролл один — на всём блоке. */
      if (images.length) {
        var pics = document.createElement('div');
        pics.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px;align-items:flex-start';
        images.forEach(function (src) {
          var img = document.createElement('img');
          img.src = src;
          img.alt = 'О товаре';
          img.loading = 'lazy';
          img.decoding = 'async';
          img.referrerPolicy = 'no-referrer';
          img.style.cssText = 'display:block;flex:1 1 300px;max-width:420px;border-radius:10px';
          img.addEventListener('error', function () { img.remove(); });
          pics.appendChild(img);
        });
        body.appendChild(pics);
      }

      box.setAttribute('data-wb18-full', res[0] ? '1' : '0');   // описание дошло или нет
      place.insertAdjacentElement('afterend', box);
      state.richPending = null;
      /* Без карточки описание не дошло: блок оставляем (инфографика уже полезна),
         но «сделано» не ставим — при следующем ответе CDN добавим описание. */
      if (res[0]) state.richDone = 'nm:' + nm;
      else miss(nm);           // описание не дошло: повторим, но в пределах бюджета попыток
      diagnostics(nm);
    }).catch(fail);
  }

  /* Товар «18+» или нет — по точному признаку, чтобы обычные карточки не трогать.
     selling.is_adult есть в card.json на CDN (у обычных товаров поля нет вовсе).
     Если файл недоступен, смотрим на признаки в самой странице: WB пометила
     инфографику как скрытую из-за 18+, в галерее стоят заглушки или мы уже
     что-то в ней восстанавливали. */
  function adultByCard(card) {
    if (!card || !card.selling) return undefined;
    return card.selling.is_adult === true;
  }

  function adultByDom() {
    if (document.documentElement.getAttribute('data-wb18-rich')) return true;
    var gal = galleryRoot();
    if (!gal) return undefined;
    var found = [].slice.call(gal.querySelectorAll('img')).some(function (el) {
      if (el.hasAttribute && el.hasAttribute(ORIG_ATTR)) return true;           // мы уже чинили кадр
      return PLACEHOLDER.test(el.currentSrc || el.src || '');                     // заглушка сейчас
    });
    return found ? true : undefined;
  }

  function dropExtras() {
    ['wb18-photos', 'wb18-rich'].forEach(function (id) {
      [].slice.call(document.querySelectorAll('#' + id)).forEach(function (el) { el.remove(); });
    });
    restoreRails();
    /* Классы «скрыто из-за 18+» возвращаем: если возраст не подтверждён (или
       подтверждение протекло), WB снова прячет инфографику сама. */
    [].slice.call(document.querySelectorAll('[' + RICH_CLS_ATTR + ']')).forEach(function (el) {
      el.setAttribute('class', el.getAttribute(RICH_CLS_ATTR));
      el.removeAttribute(RICH_CLS_ATTR);
    });
    /* Инлайн-стили тоже отдаём обратно: `filter: none !important` перебил бы
       размытие WB даже после того, как класс вернулся. */
    [].slice.call(document.querySelectorAll('[' + RICH_STYLE_ATTR + ']')).forEach(function (el) {
      var saved = el.getAttribute(RICH_STYLE_ATTR);
      if (saved) el.setAttribute('style', saved);
      else el.removeAttribute('style');
      el.removeAttribute(RICH_STYLE_ATTR);
    });
    dropAllNav();
    /* Превью при наведении: наш ярлык «это превью такого-то товара» снимается —
       иначе после выключения расширение снова его поставит без ведома человека. */
    [].slice.call(document.querySelectorAll('[' + PREVIEW_NM + ']')).forEach(function (el) {
      el.removeAttribute(PREVIEW_NM);
    });
    state.hover = null;
    document.documentElement.removeAttribute('data-wb18-rich');
    var s = document.getElementById('wb18-rich-style');
    if (s) s.remove();
    state.galleryDone = null;
    state.richDone = null;
    state.notAdult = null;
    state.strip = null;
    state.stripScroll = null;
    state.win = null;
    state.winPending = null;
  }

  /* WB в SPA не перезагружает страницу: при выборе другой модели или переходе
     по ссылке в DOM остаются блоки прошлого товара, а в памяти — «уже сделано»
     для прошлого артикула. Из-за этого полоса фото висит для старого товара,
     а для нового не строится никогда (страница без перезагрузки). Сбрасываем
     состояние товара и убираем старые блоки. */
  /* Наши блоки помечены data-nm: чужие (от другого товара) и лишние копии
     одного и того же убираем, оставляем один — свой. */
  function dropForeignBlocks(nm) {
    var droppedRich = false;
    ['wb18-photos', 'wb18-rich'].forEach(function (id) {
      var found = document.querySelectorAll('#' + id);
      var kept = 0;
      for (var i = 0; i < found.length; i++) {
        if (kept === 0 && found[i].getAttribute('data-nm') === String(nm)) { kept++; continue; }
        if (id === 'wb18-rich') droppedRich = true;
        found[i].remove();
      }
    });
    /* Разворот «О товаре» — тоже права прошлого товара: снимаем, пока WB снова
       не пометила блок как скрытый из-за 18+ (revealRichDom поставит маркер). */
    if (droppedRich) document.documentElement.removeAttribute('data-wb18-rich');
  }

  function resetProduct(nm) {
    state.pageNm = nm;
    state.galleryDone = null;
    state.richDone = null;
    state.galleryPending = null;   // незавершённый запрос прошлого товара не должен
    state.richPending = null;      // вставить его блоки в страницу нового
    state.notAdult = null;
    state.strip = null;
    state.stripScroll = null;
    if (nm) delete state.cdnTries[nm];   // новому товару — полный бюджет попыток
    dropForeignBlocks(nm);
    restoreRails();   // миниатюры WB скрыты под нашу полосу: новому товару возвращаем их,
                      // keepRailHidden() скроет снова, если полоса всё-таки нужна
  }

  /* Короткая диагностика прямо в DOM страницы: видно, на каком шаге что-то не
     сработало, не залезая в код страницы. Поддержка: «фото не вернулись —
     скажите, что написано в data-wb18-dbg». Ничего личного там нет: только
     артикул и числа. */
  function diagnostics(nm) {
    if (!nm) {                        // страницы товара нет — чужая диагностика на руках не нужна
      document.documentElement.removeAttribute('data-wb18-dbg');
      return;
    }
    if (productNm() !== String(nm)) return;   // страницу уже сменили — старые цифры не показываем
    var photos = state.photoCache[String(nm)];
    var card = state.lastCard && String(state.lastCard.nm) === String(nm) ? state.lastCard : null;
    var dbg = [
      'age=' + (ageConfirmed() ? 1 : 0),
      'nm=' + nm,
      'card=' + (card ? (card.ok ? (card.adult === false ? 'не 18+' : 'да') : 'нет') : 'ждём'),
      'tries=' + (state.cdnTries[nm] || 0),
      'photos=' + (photos ? photos.length : '?'),
      'shown=' + countShownPhotos(nm),
      'strip=' + (document.getElementById('wb18-photos') ? 1 : 0),
      'rich=' + (document.getElementById('wb18-rich') ? 1 : 0)
    ];
    document.documentElement.setAttribute('data-wb18-dbg', dbg.join(' '));
  }

  function afterPass() {
    if (!state.enabled) return;
    if (!ageConfirmed()) return;

    var nm = productNm();
    if (nm) {
      if (state.pageNm !== nm) resetProduct(nm);
      else dropForeignBlocks(nm);   // запоздалый ответ CDN или лишняя копия блока
    } else if (state.pageNm) {
      resetProduct(null);           // ушли со страницы товара: блоки и «уже сделано» больше не нужны
    }
    diagnostics(nm);                // цифры нужны и когда товара нет: тогда атрибут снимается

    /* Окно «быстрый просмотр» — не страница товара: в каталоге страничной галереи
       нет, но окно со своими фото и стрелками работает и там. */
    winPass();

    revealRichDom();
    if (!isProductPage()) return;
    if (!nm) return;

    // WB перерисовывает блоки, и наши полосы могут исчезнуть — тогда собираем заново.
    if (state.galleryDone === nm && !document.getElementById('wb18-photos')) {
      state.galleryDone = null;
      delete state.cdnTries[nm];    // раз блока нет — попыток CDN у этого товара больше не считаем
    }
    if (state.richDone === 'nm:' + nm && !document.getElementById('wb18-rich')) {
      state.richDone = null;
      delete state.cdnTries[nm];
    }
    keepRailHidden();
    if (document.getElementById('wb18-photos')) ensureNav();   // стрелки — только если есть чем листать
    else dropNav();

    if (state.notAdult === nm) return;            // обычный товар: страницу не трогаем

    var wantGallery = state.galleryDone !== nm && state.galleryPending !== nm;
    var wantRich = state.richDone !== 'nm:' + nm && state.richPending !== 'nm:' + nm;
    if (!wantGallery && !wantRich) return;
    if ((state.cdnTries[nm] || 0) >= MAX_CDN_TRIES) return;   // CDN молчит — не долбим его в каждом проходе

    hostList(false).then(function (hosts) {
      return cardInfo(nm, hosts).then(function (card) {
        /* Ответ мог прийти, пока человек уже открыл другой товар: старый заказ
           не должен ни строить блоки для нового товара, ни помечать готовые. */
        if (!state.enabled || String(state.pageNm) !== String(nm)) return null;
        var adult = adultByCard(card);
        if (adult === undefined) adult = adultByDom();
        state.lastCard = { nm: nm, ok: !!card, adult: adult };
        diagnostics(nm);
        if (adult === false) { state.notAdult = nm; return; }   // не 18+ — ничего не строим
        if (adult !== true) { miss(nm); return; }   // проверить не удалось: повторим позже

        if (wantGallery) {
          state.galleryPending = nm;
          collectPhotos(nm, hosts)
            .then(function (photos) {
              if (state.galleryPending === nm) state.galleryPending = null;
              if (!state.enabled) return;
              if (photos.length < 2) { miss(nm); return; }
              if (String(state.pageNm) !== String(nm)) return;   // товар уже сменили
              // WB показывает почти все кадры — значит это обычная галерея, полоса не нужна
              if (photos.length - countShownPhotos(nm) < 2) return;
              if (buildGallery(nm, photos)) state.galleryDone = nm;
              else miss(nm);
              diagnostics(nm);
            })
            .catch(function () {
              if (state.galleryPending === nm) state.galleryPending = null;
              miss(nm);
            });
        }
        if (wantRich) {
          state.richPending = 'nm:' + nm;
          buildRich(nm, hosts);
        }
      });
    }).catch(function () {
      if (state.galleryPending === nm) state.galleryPending = null;
      if (state.richPending === 'nm:' + nm) state.richPending = null;
      miss(nm);
    });
  }

  /* Фото и описание берутся с CDN, и первая попытка легко приходится на
     момент перехода между товарами: зеркало не ответило, блок WB ещё не
     дорисован. Раньше такой отказ запоминался как «сделано», и блок появлялся
     только после перезагрузки страницы. Теперь отказ повторяем — с паузой и не
     больше MAX_CDN_TRIES раз на товар. */
  function miss(nm) {
    state.cdnTries[nm] = (state.cdnTries[nm] || 0) + 1;
    diagnostics(nm);
    if (state.retryTimer || !state.enabled) return;
    state.retryTimer = setTimeout(function () {
      state.retryTimer = 0;
      patchAll();
    }, CDN_RETRY_MS);
  }

  /* ---------------- запуск ---------------- */

  var timer = 0;

  function schedule() {
    if (timer || !state.enabled) return;
    timer = setTimeout(function () { timer = 0; patchAll(); }, 400);
  }

  function start(cfg) {
    cfg = cfg || {};
    state.enabled = cfg.enabled !== false;
    state.ui = cfg.ui !== false;
    if (typeof cfg.resolveHosts === 'function') state.resolveHosts = cfg.resolveHosts;
    if (typeof cfg.fetchJson === 'function') state.fetchJson = cfg.fetchJson;
    if (typeof cfg.onCount === 'function') state.onCount = cfg.onCount;

    function onToggle() {
      if (typeof cfg.onToggle === 'function') cfg.onToggle(!state.enabled);
      else setEnabled(!state.enabled);
    }

    buildButton(onToggle);

    // Повторный start() (например, «запустить ещё раз из консоли») не должен
    // оставлять висячие observer и слушатели страницы от прошлого запуска.
    if (state.observer) state.observer.disconnect();

    var mo = new MutationObserver(function (records) {
      // WB регулярно возвращает заглушку в ту же картинку, где уже стоит наша
      // (перелистывание фото в карточке при наведении). Отвечаем сразу, не дожидаясь
      // следующего прохода, иначе картинка мигает каждые пару секунд.
      for (var i = 0; i < records.length; i++) {
        if (records[i].type === 'attributes' && records[i].target.tagName === 'IMG') {
          keepOurs(records[i].target);
        }
      }
      schedule();
    });
    mo.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] });
    state.observer = mo;
    if (!state.pageListeners) {
      window.addEventListener('scroll', schedule, { passive: true });
      window.addEventListener('popstate', schedule);
      document.addEventListener('visibilitychange', schedule);
      /* Наведение на плитку модели: WB покажет превью через ~секунду, и к этому
         моменту мы должны знать, о каком товаре превью. */
      document.addEventListener('pointerover', function (e) { noteHover(e.target); }, true);
      state.pageListeners = true;
    }

    if (state.enabled) patchAll();
    report();

    return {
      setEnabled: setEnabled,
      stats: stats,
      stop: function () {
        mo.disconnect();
        state.observer = null;
        state.enabled = false;
        state.gen++;                    // незавершённые проходы тоже перестают что-либо подставлять
      },
      run: patchAll
    };
  }

  function setEnabled(on) {
    if (state.enabled === !!on) return;
    state.enabled = !!on;
    if (!state.enabled) restoreAll();   // + state.gen++: незавершённый проход уже ничего не подставит
    else schedule();                    // не в лоб: предыдущий проход должен успеть остановиться
    report();
  }

  global.WB18 = {
    start: start,
    setEnabled: setEnabled,
    stats: stats,
    FALLBACK_HOSTS: FALLBACK_HOSTS,
    PLACEHOLDER_RE: PLACEHOLDER
  };
})(typeof window !== 'undefined' ? window : globalThis);
