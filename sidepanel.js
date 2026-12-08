/*
 * メルカリストック: サイドパネルの動き。
 * - データの正本は chrome.storage.local の items だけ。件数などは毎回 items から計算する
 * - 一覧を変える処理は、すべて update() を通す（最新を読む → 変える → 保存。複数のウィンドウで同時に変えても消えない）
 * - ページから届く商品の受け取り口はここ1か所。検証してから一覧に足す
 * - タブ（項目）は見せ方とコピーだけを変える。並び順とチェックは全タブ共通
 * - ページの文字は textContent でだけ表示する（HTML として扱わない）
 */
(function () {
  'use strict';

  const U = globalThis.MercariStockUtils;
  const PORT_NAME = 'mercaristock';
  const CONTENT_FILES = ['lib/item-utils.js', 'content.js'];
  const TOAST_MS = 2000;
  // アイコンを押してからパネルが読み込まれるまでの余裕。これより古い「オン」は、前の残り
  const STALE_MS = 5000;

  const yen = (price) => `¥${price.toLocaleString('ja-JP')}`;
  // タブごとの見せ方。main は大きい行、sub は小さい行
  const TABS = {
    itemId: { label: 'ItemID', main: (it) => it.itemId, sub: (it) => it.ja },
    url: { label: '仕入れURL', main: (it) => U.itemUrl(it.itemId), sub: (it) => it.ja },
    price: { label: '価格', main: (it) => String(it.price), sub: (it) => it.ja },
    ja: { label: '日本語', main: (it) => it.ja, sub: (it) => `${yen(it.price)}・${it.itemId}` },
    en: { label: '英語', main: (it) => it.en, sub: (it) => it.ja },
  };

  const HINTS = {
    on: '商品をクリックすると、ここにたまります（Esc でオフ）',
    none: 'メルカリの商品一覧で、ツールバーのアイコンを押してください',
    off: 'オフにしました。もう一度オンにするか、アイコンを押してください',
    esc: 'Esc でオフにしました。もう一度オンにするか、アイコンを押してください',
    'tab-switched': 'タブが切り替わったので、オフにしました。集めるタブでアイコンを押してください',
    'tab-closed': 'タブが閉じられたので、オフにしました',
    'panel-closed': 'メルカリの商品一覧で、ツールバーのアイコンを押してください',
    'page-changed': 'ページが変わりました。もう一度アイコンを押すと、このページで集められます',
    unsupported: 'このページでは使えません（jp.mercari.com のページで使えます）',
    'inject-failed': 'このページでは使えませんでした。ページを読み直してから、もう一度アイコンを押してください',
    'other-window': '別のウィンドウで集めています',
  };

  const $ = (id) => document.getElementById(id);
  const el = {
    modeToggle: $('mode-toggle'),
    modeLabel: $('mode-label'),
    modeScope: $('mode-scope'),
    modeHint: $('mode-hint'),
    translate: $('translate'),
    translateText: $('translate-text'),
    translateButton: $('translate-button'),
    tabs: $('tabs'),
    selectAll: $('select-all'),
    selectNone: $('select-none'),
    count: $('count'),
    listArea: $('list-area'),
    empty: $('empty'),
    list: $('list'),
    toast: $('toast'),
    actions: $('actions'),
    copy: $('copy'),
    clear: $('clear'),
    confirm: $('confirm'),
    confirmText: $('confirm-text'),
    confirmCancel: $('confirm-cancel'),
    confirmOk: $('confirm-ok'),
  };

  let items = [];
  let field = 'itemId'; // 選んでいるタブ
  let capture = null; // chrome.storage.session の capture（どのタブで集めているか）
  let myWindowId = null;
  let port = null;
  let portTabId = null;
  let portSeq = null;
  let stopReported = false;
  let toastTimer = 0;
  let ready = false;
  let itemsChangedEarly = false;
  let captureChangedEarly = false;
  const rowCache = new Map(); // id -> <li>

  const translation = globalThis.MercariStockTranslate.createTranslateQueue({
    Translator: globalThis.Translator,
    getItems: () => items,
    onTranslated: setEnglish,
    withLock: (task) => navigator.locks.request('translate', task),
    onChange: () => {
      if (ready) render();
    },
  });

  init().catch((err) => {
    console.error('メルカリストック: 読み込みに失敗しました', err);
    showToast('読み込みに失敗しました。パネルを開き直してください');
  });

  async function init() {
    // 読み込みの途中に届いた変更を取りこぼさないよう、先に変更の知らせを受け取り始める
    chrome.storage.onChanged.addListener(onStorageChanged);
    const [win, stored, session] = await Promise.all([
      chrome.windows.getCurrent(),
      chrome.storage.local.get('items'),
      chrome.storage.session.get('capture'),
    ]);
    myWindowId = win.id;
    if (!itemsChangedEarly) items = U.sanitizeStoredItems(stored.items);
    if (!captureChangedEarly) capture = session.capture || null;

    bindEvents();
    // パネルを閉じたらオフにする（閉じる瞬間に届かなかった場合は、次に開いたときに直す）
    window.addEventListener('pagehide', () => {
      if (capture && capture.on && capture.windowId === myWindowId) {
        chrome.runtime.sendMessage({ type: 'capture-off', seq: capture.seq, reason: 'panel-closed' }).catch(() => {});
      }
    });
    const stale =
      capture && capture.on && capture.windowId === myWindowId && Date.now() - capture.seq > STALE_MS;
    if (stale) {
      // 前にパネルを閉じたときの「オン」が残っている。アイコンを押していないので、オンにはしない
      const staleSeq = capture.seq;
      capture = { ...capture, on: false, reason: 'panel-closed' };
      requestCaptureOff(staleSeq, 'panel-closed');
    }
    ready = true;
    render();
    syncConnection();
    translation.init().catch((err) => console.error('メルカリストック: 英訳の準備に失敗しました', err));
  }

  // ---- 一覧の変更（すべてここを通す） ----

  /**
   * 一覧を変える。change は、保存されている最新の一覧を受け取り、新しい一覧を返す（変えないなら同じものを返す）。
   * @returns {Promise<boolean>} 保存できたか（変えることが無かったときも true）
   */
  async function update(change) {
    try {
      await navigator.locks.request('items', async () => {
        const stored = await chrome.storage.local.get('items');
        const latest = U.sanitizeStoredItems(stored.items);
        const next = change(latest);
        if (next !== latest) await chrome.storage.local.set({ items: next });
        items = next;
      });
      render();
      return true;
    } catch (_) {
      showToast('保存できませんでした');
      render(); // チェックなどの見た目を、保存されている内容に戻す
      return false;
    }
  }

  function setChecked(id, checked) {
    return update((list) => list.map((it) => (it.id === id ? { ...it, checked } : it)));
  }

  /** 英訳を入れる。空の訳・保存の失敗は false。訳している間に消した商品は、何もせず true。 */
  async function setEnglish(id, text) {
    const en = U.cleanText(text, U.MAX_EN_LENGTH);
    if (!en) return !items.some((it) => it.id === id);
    return update((list) =>
      list.some((it) => it.id === id && !it.en) ? list.map((it) => (it.id === id ? { ...it, en } : it)) : list
    );
  }

  function setAllChecked(checked) {
    return update((list) => list.map((it) => (it.checked === checked ? it : { ...it, checked })));
  }

  async function removeItem(id) {
    const index = items.findIndex((it) => it.id === id);
    if (index < 0 || !(await update((list) => list.filter((it) => it.id !== id)))) return;
    // キーボードで操作している人のために、次の行（無ければ前の行）へフォーカスを移す
    const next = items[index] || items[index - 1];
    const row = next && rowCache.get(next.id);
    if (row) row.querySelector('.row-check').focus();
    else el.copy.focus();
  }

  async function addCaptured(entry) {
    let result = null;
    const saved = await update((list) => {
      result = U.addToList(list, entry, { id: crypto.randomUUID(), now: Date.now() });
      return result.items;
    });
    if (!saved) return 'invalid';
    if (result.status === 'added') {
      el.listArea.scrollTop = el.listArea.scrollHeight;
      translation.pump();
    } else if (result.status === 'duplicate') {
      showToast('すでに一覧にあります');
      highlightRow(result.item.id);
    } else if (result.status === 'full') {
      showToast(`${U.MAX_ITEMS}件までです。コピーしてからクリアしてください`);
    }
    return result.status;
  }

  // ---- 表示 ----

  function render() {
    renderTabs();
    renderList();
    renderCounts();
    renderMode();
    renderTranslation();
  }

  function renderCounts() {
    const total = items.length;
    const selected = items.filter((it) => it.checked).length;
    el.count.textContent = `${total}件中 ${selected}件選択`;
    // 英訳がまだの商品を選んでいる間は、空の行が混ざらないよう、英語のコピーを止める
    const waiting = field === 'en' ? U.countUntranslated(items) : 0;
    el.copy.textContent =
      waiting > 0 ? `英訳がまだの商品があります（${waiting}件）` : `選んだ${TABS[field].label}をコピー（${selected}件）`;
    el.copy.disabled = selected === 0 || waiting > 0;
    el.selectAll.disabled = total === 0 || selected === total;
    el.selectNone.disabled = selected === 0;
    el.clear.disabled = total === 0;
    el.empty.hidden = total > 0;
    if (total === 0 && !el.confirm.hidden) closeConfirm();
  }

  function renderTabs() {
    for (const tab of el.tabs.children) {
      const selected = tab.dataset.field === field;
      tab.setAttribute('aria-selected', selected ? 'true' : 'false');
      tab.tabIndex = selected ? 0 : -1;
      if (selected) el.listArea.setAttribute('aria-labelledby', tab.id);
    }
  }

  /** 英訳の準備が要る・できないときだけ、案内とボタンを出す。 */
  function renderTranslation() {
    const { state, progress, failedCount } = translation.getStatus();
    let text = '';
    let button = '';
    if (state === 'needs-click') {
      text = '英訳を使うには、初回だけ翻訳データのダウンロードが要ります';
      button = '準備する';
    } else if (state === 'preparing') {
      text = `英訳の準備をしています…${progress > 0 && progress < 1 ? `（${Math.floor(progress * 100)}%）` : ''}`;
    } else if (state === 'unsupported') {
      text = 'この Chrome では英訳を使えません（ほかの項目は使えます）';
    } else if (state === 'error') {
      text = '英訳の準備ができませんでした';
      button = 'もう一度';
    } else if (state === 'ready' && failedCount > 0) {
      text = `${failedCount}件を英訳できませんでした`;
      button = 'もう一度';
    }
    el.translate.hidden = !text;
    if (el.translateText.textContent !== text) el.translateText.textContent = text;
    el.translateButton.hidden = !button;
    el.translateButton.textContent = button;
  }

  /** 行の要素は id ごとに使い回す（作り直すと、キーボードのフォーカスが外れるため）。 */
  function renderList() {
    const alive = new Set(items.map((it) => it.id));
    for (const [id, row] of rowCache) {
      if (!alive.has(id)) {
        row.remove();
        rowCache.delete(id);
      }
    }
    items.forEach((it, i) => {
      let row = rowCache.get(it.id);
      if (!row) {
        row = createRow(it);
        rowCache.set(it.id, row);
      }
      updateRow(row, it);
      // 並び順どおりに置く（すでに正しい場所にあれば動かさない）
      const current = el.list.children[i];
      if (current !== row) el.list.insertBefore(row, current || null);
    });
  }

  function createRow(it) {
    const row = document.createElement('li');
    row.className = 'row';
    row.dataset.id = it.id;

    const valueId = `value-${it.id}`;
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.className = 'row-check';
    check.setAttribute('aria-labelledby', valueId);

    const text = document.createElement('div');
    text.className = 'row-text';
    const value = document.createElement('span');
    value.className = 'row-value';
    value.id = valueId;
    const sub = document.createElement('span');
    sub.className = 'row-sub';
    text.append(value, sub);

    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'icon-btn';
    open.dataset.action = 'open';
    open.textContent = '↗';
    open.title = '新しいタブで開く';
    open.setAttribute('aria-label', '新しいタブで開く');

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'icon-btn';
    del.dataset.action = 'delete';
    del.textContent = '✕';
    del.title = '一覧から消す';
    del.setAttribute('aria-label', '一覧から消す');

    row.append(check, text, open, del);
    return row;
  }

  function updateRow(row, it) {
    const check = row.querySelector('.row-check');
    const value = row.querySelector('.row-value');
    const sub = row.querySelector('.row-sub');
    if (check.checked !== it.checked) check.checked = it.checked;
    const main = TABS[field].main(it);
    const shown = main || (translation.isFailed(it.id) ? '（英訳できませんでした）' : '（英訳待ち）');
    if (value.textContent !== shown) value.textContent = shown;
    value.classList.toggle('is-placeholder', !main);
    value.title = main;
    const subText = TABS[field].sub(it);
    if (sub.textContent !== subText) sub.textContent = subText;
    sub.title = subText;
  }

  function renderMode() {
    const mine = capture && capture.windowId === myWindowId;
    const on = Boolean(mine && capture.on);
    el.modeToggle.setAttribute('aria-checked', on ? 'true' : 'false');
    el.modeLabel.textContent = on ? '集めるモード：オン' : '集めるモード：オフ';
    el.modeScope.textContent = on ? '（このタブ）' : '';

    let hintKey = 'none';
    if (capture && capture.on && !mine) hintKey = 'other-window';
    else if (on) hintKey = 'on';
    else if (mine && HINTS[capture.reason]) hintKey = capture.reason;
    el.modeHint.textContent = HINTS[hintKey];
  }

  function highlightRow(id) {
    const row = rowCache.get(id);
    if (!row) return;
    row.scrollIntoView({ block: 'nearest' });
    row.animate(
      [{ backgroundColor: 'rgba(15, 118, 110, 0.25)' }, { backgroundColor: 'rgba(15, 118, 110, 0)' }],
      { duration: prefersReducedMotion() ? 200 : 900, easing: 'ease-out' }
    );
  }

  function showToast(message) {
    clearTimeout(toastTimer);
    el.toast.textContent = message;
    toastTimer = setTimeout(() => {
      el.toast.textContent = '';
    }, TOAST_MS);
  }

  function prefersReducedMotion() {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  // ---- 操作 ----

  function bindEvents() {
    el.modeToggle.addEventListener('click', onToggleMode);
    el.translateButton.addEventListener('click', () => {
      // クリックの中でそのまま呼ぶ（初回のダウンロードには、クリックした直後であることが要る）
      if (translation.getStatus().state === 'ready') translation.retryFailed();
      else translation.start();
    });
    el.tabs.addEventListener('click', (e) => {
      const tab = e.target.closest('.tab');
      if (tab) selectTab(tab);
    });
    el.tabs.addEventListener('keydown', (e) => {
      const tabs = [...el.tabs.children];
      const current = tabs.findIndex((tab) => tab.dataset.field === field);
      const next = { ArrowRight: current + 1, ArrowLeft: current - 1, Home: 0, End: tabs.length - 1 }[e.key];
      if (next === undefined) return;
      e.preventDefault();
      const tab = tabs[(next + tabs.length) % tabs.length];
      selectTab(tab);
      tab.focus();
    });
    el.selectAll.addEventListener('click', () => setAllChecked(true));
    el.selectNone.addEventListener('click', () => setAllChecked(false));
    el.copy.addEventListener('click', copySelected);
    el.clear.addEventListener('click', openConfirm);
    el.confirmCancel.addEventListener('click', closeConfirm);
    el.confirmOk.addEventListener('click', async () => {
      const cleared = await update(() => []);
      closeConfirm();
      if (cleared) showToast('すべて消しました');
    });
    el.confirm.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeConfirm();
    });

    el.list.addEventListener('change', (e) => {
      const check = e.target.closest('.row-check');
      if (!check) return;
      const row = check.closest('.row');
      if (row) setChecked(row.dataset.id, check.checked);
    });

    el.list.addEventListener('click', (e) => {
      const row = e.target.closest('.row');
      if (!row) return;
      const id = row.dataset.id;
      const button = e.target.closest('button');
      if (button) {
        if (button.dataset.action === 'open') openItem(id);
        else if (button.dataset.action === 'delete') removeItem(id);
        return;
      }
      if (e.target.closest('.row-check')) return; // チェックボックスそのものは change で処理する
      const it = items.find((x) => x.id === id);
      if (it) setChecked(id, !it.checked);
    });
  }

  function selectTab(tab) {
    if (!Object.hasOwn(TABS, tab.dataset.field)) return;
    field = tab.dataset.field;
    render();
  }

  function openItem(id) {
    const it = items.find((x) => x.id === id);
    const url = it && U.itemUrl(it.itemId); // ItemID から作るので、メルカリの商品ページ以外は開かない
    if (!url) return;
    chrome.tabs.create({ url, active: true }).catch(() => showToast('開けませんでした'));
  }

  async function copySelected() {
    const selected = items.filter((it) => it.checked).length;
    const { label } = TABS[field];
    const text = U.buildCopyText(items, field);
    if (!text) return;
    let ok = false;
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch (_) {
      ok = fallbackCopy(text);
    }
    showToast(ok ? `${label}を${selected}件コピーしました` : 'コピーできませんでした');
  }

  /** navigator.clipboard が使えないときの予備（古い方法）。 */
  function fallbackCopy(text) {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch (_) {
      ok = false;
    }
    area.remove();
    el.copy.focus();
    return ok;
  }

  function openConfirm() {
    if (items.length === 0) return;
    el.confirmText.textContent = `${items.length}件をすべて消します。よろしいですか？`;
    el.actions.hidden = true;
    el.confirm.hidden = false;
    el.confirmCancel.focus();
  }

  function closeConfirm() {
    el.confirm.hidden = true;
    el.actions.hidden = false;
    if (!el.clear.disabled) el.clear.focus();
    else el.copy.focus();
  }

  async function onToggleMode() {
    const on = capture && capture.on && capture.windowId === myWindowId;
    if (on) {
      disconnectPort(); // 状態が書き換わるのを待たず、すぐに受け取りをやめる
      setCaptureOff('off');
      return;
    }
    // オンに戻す: 前にアイコンを押したタブで、許可（activeTab）が残っているときだけできる
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !capture || capture.tabId !== tab.id || !isMercari(tab.url)) {
      showToast('メルカリの商品一覧で、ツールバーのアイコンを押してください');
      return;
    }
    let results;
    try {
      results = await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: CONTENT_FILES });
    } catch (_) {
      showToast('もう一度ツールバーのアイコンを押してください');
      return;
    }
    const documentId = results && results[0] ? results[0].documentId : undefined;
    const res = await chrome.runtime
      .sendMessage({ type: 'capture-on', tabId: tab.id, windowId: tab.windowId, documentId })
      .catch(() => null);
    if (!res || !res.ok) showToast('オンにできませんでした。ツールバーのアイコンを押してください');
  }

  function isMercari(url) {
    try {
      return new URL(url).origin === U.ORIGIN;
    } catch (_) {
      return false; // 許可（activeTab）が無いと、URL は見えない
    }
  }

  // ---- 集めるモードの状態とページとのつながり ----

  /** 今の「オン」をオフにするよう、裏の部分（background.js）に頼む。書き換えは裏の部分が順番に行う。 */
  function setCaptureOff(reason) {
    if (!capture || !capture.on) return Promise.resolve();
    return requestCaptureOff(capture.seq, reason);
  }

  function requestCaptureOff(seq, reason) {
    return chrome.runtime.sendMessage({ type: 'capture-off', seq, reason }).catch(() => {});
  }

  function onStorageChanged(changes, area) {
    if (area === 'local' && changes.items) {
      const next = U.sanitizeStoredItems(changes.items.newValue);
      if (!ready) {
        items = next;
        itemsChangedEarly = true;
      } else if (JSON.stringify(next) !== JSON.stringify(items)) {
        items = next; // 別のウィンドウのパネルで変えた分も反映する（最後の知らせが最新）
        render();
        translation.pump();
      }
    }
    if (area === 'session' && changes.capture) {
      capture = changes.capture.newValue || null;
      if (!ready) {
        captureChangedEarly = true;
        return;
      }
      renderMode();
      syncConnection();
    }
  }

  /** 状態に合わせて、ページとのつながりを作る・切る。 */
  function syncConnection() {
    const want = capture && capture.on && capture.windowId === myWindowId ? capture : null;
    // 同じ「オン」（同じ seq）につながっていれば、そのまま。アイコンを押し直したら、つなぎ直す
    if (port && want && portTabId === want.tabId && portSeq === want.seq) return;
    disconnectPort();
    if (want) connectTo(want.tabId, want.seq, want.documentId);
  }

  function connectTo(tabId, seq, documentId) {
    // スクリプトを入れたページ（documentId）にだけつなぐ。ページが変わっていれば、つながらない
    const options =
      typeof documentId === 'string' && documentId
        ? { name: PORT_NAME, documentId }
        : { name: PORT_NAME, frameId: 0 };
    let p;
    try {
      p = chrome.tabs.connect(tabId, options);
    } catch (_) {
      setCaptureOff('page-changed');
      return;
    }
    port = p;
    portTabId = tabId;
    portSeq = seq;
    stopReported = false;
    p.onMessage.addListener((msg) => onPageMessage(p, msg));
    p.onDisconnect.addListener(() => {
      void chrome.runtime.lastError; // つながらなかったときのエラーを読み捨てる
      if (port !== p) return;
      port = null;
      portTabId = null;
      portSeq = null;
      if (!stopReported) setCaptureOff('page-changed');
    });
  }

  function disconnectPort() {
    if (!port) return;
    const p = port;
    port = null;
    portTabId = null;
    portSeq = null;
    try {
      p.disconnect();
    } catch (_) {
      /* すでに切れている */
    }
  }

  /** ページから届いたメッセージ。形を確かめてから使う。 */
  function onPageMessage(p, msg) {
    if (p !== port || !msg || typeof msg !== 'object') return;
    if (msg.type === 'captured') {
      if (!capture || !capture.on) return; // オフにした後に届いたものは足さない
      const entry = U.validateCapturedMessage(msg);
      if (!entry) return;
      addCaptured(entry).then((status) => {
        try {
          p.postMessage({ type: 'result', seq: entry.seq, status });
        } catch (_) {
          /* ページ側が先に切れた */
        }
      });
    } else if (msg.type === 'unreadable') {
      showToast(`${msg.missing === 'price' ? '価格' : '商品名'}を読み取れなかったので、足しませんでした`);
    } else if (msg.type === 'stopped' && msg.reason === 'esc') {
      stopReported = true;
      setCaptureOff('esc');
    }
  }
})();
