/*
 * メルカリストック: ページに入れるスクリプト（content script）。
 * - ツールバーのアイコンを押したタブにだけ入れる（manifest には書かない）
 * - サイドパネルとポートでつながっている間だけ「集めるモード」になる
 * - ページの要素のスタイルは書き換えない。枠と光は上に重ねた要素（閉じた Shadow DOM の中）で出す
 * - 横取りするのは商品のクリックだけ。ページ送り・絞り込み・検索はそのまま使える
 * - 画面に出ている文字を読むだけで、メルカリへの通信はしない
 */
(function () {
  'use strict';

  // メルカリ以外のページでは動かない（入れるまでの間にページが変わっていた場合の守り）
  if (location.origin !== globalThis.MercariStockUtils.ORIGIN) return;

  // 二重に入れても二重に動かないようにする
  if (globalThis.__mercariStockContentInstalled) return;
  globalThis.__mercariStockContentInstalled = true;

  const U = globalThis.MercariStockUtils;
  const PORT_NAME = 'mercaristock';
  const ACCENT = '#0F766E';
  const ACCENT_TINT = 'rgba(15, 118, 110, 0.10)';
  const FLASH_MS = 600;
  const MAX_PATH = 40;
  const MAX_PENDING = 50;
  // 集めるモード中に止めるイベント（click だけでなく、押した・離した瞬間に移動するサイトもある）
  const BLOCKED_EVENTS = ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'auxclick', 'dblclick'];
  const RESULT_STATUSES = new Set(['added', 'duplicate', 'full', 'invalid']);

  // メルカリの一覧の作り（2026-12-08 に確かめた）。変わったら、ここを直す
  const NAME_SELECTOR = '[data-testid="thumbnail-item-name"]';
  const PRICE_SELECTOR = '[data-testid="item-tile-price"]';

  let port = null;
  let active = false;
  let overlayHost = null;
  let hoverBox = null;
  let flashLayer = null;
  let hoverTarget = null;
  let rafId = 0;
  let seq = 0;
  const pending = new Map(); // seq -> クリックした要素（足せたら光らせるため）

  // サイドパネルからのつながり。つながっている間だけ集めるモードにする
  chrome.runtime.onConnect.addListener((p) => {
    if (p.name !== PORT_NAME) return;
    if (!p.sender || p.sender.id !== chrome.runtime.id) {
      p.disconnect();
      return;
    }
    if (port) {
      const old = port;
      port = null;
      try {
        old.disconnect();
      } catch (_) {
        /* すでに切れている */
      }
    }
    port = p;
    p.onMessage.addListener((msg) => onPanelMessage(p, msg));
    p.onDisconnect.addListener(() => {
      if (port !== p) return;
      port = null;
      deactivate();
    });
    activate();
  });

  // ページを離れる（戻る・進むのキャッシュに入る場合も含む）ときは、必ず元に戻す
  window.addEventListener('pagehide', () => {
    stopFromPage(null);
  });

  function activate() {
    if (active) return;
    active = true;
    createOverlay();
    for (const type of BLOCKED_EVENTS) window.addEventListener(type, onPointerEvent, true);
    window.addEventListener('mouseover', onMouseOver, { capture: true, passive: true });
    window.addEventListener('mouseout', onMouseOut, { capture: true, passive: true });
    window.addEventListener('scroll', scheduleReposition, { capture: true, passive: true });
    window.addEventListener('resize', scheduleReposition, { capture: true, passive: true });
    window.addEventListener('keydown', onKeyDown, true);
  }

  function deactivate() {
    if (!active) return;
    active = false;
    for (const type of BLOCKED_EVENTS) window.removeEventListener(type, onPointerEvent, true);
    window.removeEventListener('mouseover', onMouseOver, true);
    window.removeEventListener('mouseout', onMouseOut, true);
    window.removeEventListener('scroll', scheduleReposition, true);
    window.removeEventListener('resize', scheduleReposition, true);
    window.removeEventListener('keydown', onKeyDown, true);
    if (rafId) cancelAnimationFrame(rafId);
    rafId = 0;
    pending.clear();
    hoverTarget = null;
    if (overlayHost) overlayHost.remove();
    overlayHost = null;
    hoverBox = null;
    flashLayer = null;
  }

  /**
   * ページ側から止める。
   * - 理由があるとき（Esc）: すぐに元に戻し、パネルに理由を伝える。つながりはパネル側が切る
   *   （先にこちらで切ると、伝える前に切れることがあるため）
   * - 理由が無いとき（ページを離れる）: すぐに元に戻し、つながりも切る
   */
  function stopFromPage(reason) {
    deactivate();
    if (!port) return;
    if (reason) {
      send({ type: 'stopped', reason });
      return;
    }
    const p = port;
    port = null;
    try {
      p.disconnect();
    } catch (_) {
      /* すでに切れている */
    }
  }

  function send(msg) {
    if (!port) return;
    try {
      port.postMessage(msg);
    } catch (_) {
      port = null;
      deactivate();
    }
  }

  // ---- クリックの横取り ----

  function onPointerEvent(e) {
    if (!active) return;
    if (e.ctrlKey || e.metaKey) return; // Ctrl（⌘）を押しながらは、ブラウザの標準のまま
    if (e.button !== 0) return; // 右クリック・ホイールのクリックはそのまま
    const found = findItem(e);
    if (!found) return; // 商品でなければ、ページの動きのまま
    e.preventDefault();
    e.stopImmediatePropagation();
    // ページのスクリプトが作った偽のクリックでは集めない（人のクリックだけ）
    if (e.type === 'click' && e.isTrusted) capture(found);
  }

  function capture(found) {
    const ja = nameOf(found.element);
    const price = priceOf(found.element);
    if (!ja || price === null) {
      send({ type: 'unreadable', missing: ja ? 'price' : 'name' });
      return;
    }
    seq += 1;
    pending.set(seq, found.element);
    if (pending.size > MAX_PENDING) pending.delete(pending.keys().next().value);
    send({ type: 'captured', seq, itemId: found.itemId, price, ja });
  }

  function onPanelMessage(p, msg) {
    if (p !== port || !msg || typeof msg !== 'object') return;
    if (msg.type !== 'result' || !Number.isInteger(msg.seq) || !RESULT_STATUSES.has(msg.status)) return;
    const el = pending.get(msg.seq);
    pending.delete(msg.seq);
    if (msg.status === 'added' && el && el.isConnected && active) flash(el);
  }

  function onKeyDown(e) {
    if (e.key === 'Escape' && e.isTrusted) stopFromPage('esc');
  }

  // ---- 商品の情報の読み取り ----

  /** クリックした場所から根元へたどって、商品ページへのリンクを探す。 */
  function findItem(e) {
    const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
    for (const node of path.slice(0, MAX_PATH)) {
      if (!node || node.nodeType !== 1 || node.localName !== 'a') continue;
      const itemId = U.itemIdFromHref(node.getAttribute('href'), document.baseURI);
      if (itemId) return { itemId, element: node };
    }
    return null;
  }

  /** 商品名: 一覧の商品名 → 無ければ画像の説明（「〇〇のサムネイル」）。 */
  function nameOf(link) {
    const el = link.querySelector(NAME_SELECTOR);
    const name = el ? U.cleanText(el.textContent, U.MAX_NAME_LENGTH) : '';
    if (name) return name;
    const img = link.querySelector('img[alt]');
    return img ? U.nameFromAlt(img.getAttribute('alt')) : '';
  }

  function priceOf(link) {
    const el = link.querySelector(PRICE_SELECTOR);
    return el ? U.parsePrice(el.textContent) : null;
  }

  // ---- 枠と光（ページの上に重ねる） ----
  // ページの決まり（CSP）で止められないよう、<style> は使わず、要素の style を直接設定する

  function setStyles(el, styles) {
    for (const [name, value] of Object.entries(styles)) el.style.setProperty(name, value, 'important');
  }

  function createOverlay() {
    overlayHost = document.createElement('div');
    overlayHost.setAttribute('data-mercaristock-overlay', '');
    setStyles(overlayHost, {
      all: 'initial',
      position: 'fixed',
      top: '0',
      left: '0',
      width: '0',
      height: '0',
      overflow: 'visible',
      'pointer-events': 'none',
      'z-index': '2147483647',
    });
    const shadow = overlayHost.attachShadow({ mode: 'closed' });
    hoverBox = document.createElement('div');
    setStyles(hoverBox, {
      position: 'fixed',
      display: 'none',
      'box-sizing': 'border-box',
      border: `2px dashed ${ACCENT}`,
      'border-radius': '4px',
      background: ACCENT_TINT,
      'pointer-events': 'none',
      margin: '0',
    });
    flashLayer = document.createElement('div');
    shadow.append(hoverBox, flashLayer);
    (document.documentElement || document.body).appendChild(overlayHost);
  }

  function placeBox(box, rect, outset) {
    setStyles(box, {
      left: `${rect.left - outset}px`,
      top: `${rect.top - outset}px`,
      width: `${rect.width + outset * 2}px`,
      height: `${rect.height + outset * 2}px`,
    });
  }

  function onMouseOver(e) {
    if (!active) return;
    const found = findItem(e);
    hoverTarget = found ? found.element : null;
    reposition();
  }

  function onMouseOut(e) {
    if (active && !e.relatedTarget) {
      hoverTarget = null;
      reposition();
    }
  }

  function scheduleReposition() {
    if (!active || rafId) return;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      reposition();
    });
  }

  function reposition() {
    if (!hoverBox) return;
    if (!hoverTarget || !hoverTarget.isConnected) {
      hoverBox.style.setProperty('display', 'none', 'important');
      return;
    }
    const rect = hoverTarget.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      hoverBox.style.setProperty('display', 'none', 'important');
      return;
    }
    placeBox(hoverBox, rect, 2);
    hoverBox.style.setProperty('display', 'block', 'important');
  }

  function flash(el) {
    if (!flashLayer) return;
    const rect = el.getBoundingClientRect();
    const box = document.createElement('div');
    setStyles(box, {
      position: 'fixed',
      'box-sizing': 'border-box',
      background: ACCENT,
      'border-radius': '4px',
      'pointer-events': 'none',
      opacity: '0',
    });
    placeBox(box, rect, 2);
    flashLayer.appendChild(box);
    const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const anim = box.animate([{ opacity: 0.45 }, { opacity: 0 }], {
      duration: reduce ? 200 : FLASH_MS,
      easing: 'ease-out',
    });
    anim.onfinish = () => box.remove();
    anim.oncancel = () => box.remove();
  }
})();
