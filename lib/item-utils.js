/*
 * メルカリストック: 商品の情報の読み取り・検証などの純粋な関数。
 * - content script（ページの中）・サイドパネル・Node のテストの3か所から使う
 * - ページの文字は信用しない。文字列として調べるだけで、何も実行しない
 */
(function (root) {
  'use strict';

  const ORIGIN = 'https://jp.mercari.com';
  const MAX_HREF_LENGTH = 2048;
  const MAX_NAME_LENGTH = 200;
  const MAX_EN_LENGTH = 800;
  const MAX_TEXT_SCAN = 4000; // 長い文字は、先頭だけを見る
  const MAX_PRICE = 999999999;
  const MAX_ITEMS = 500;

  // ふつうの出品は m＋数字、メルカリShops は英数字
  const ITEM_ID = /^m\d{8,14}$/;
  const SHOP_ID = /^[A-Za-z0-9]{18,32}$/;
  const ITEM_PATH = /^\/item\/(m\d{8,14})\/?$/;
  const SHOP_PATH = /^\/shops\/product\/([A-Za-z0-9]{18,32})\/?$/;

  /** ItemID から仕入れURLを作る（ページの URL の余計な部分は使わない）。形が違えば null。 */
  function itemUrl(itemId) {
    if (typeof itemId !== 'string') return null;
    if (ITEM_ID.test(itemId)) return `${ORIGIN}/item/${itemId}`;
    if (SHOP_ID.test(itemId)) return `${ORIGIN}/shops/product/${itemId}`;
    return null;
  }

  /** リンクの href から ItemID を取る。メルカリの商品ページでなければ null。 */
  function itemIdFromHref(href, baseURI) {
    if (typeof href !== 'string' || href.length === 0 || href.length > MAX_HREF_LENGTH) return null;
    let url;
    try {
      url = new URL(href, baseURI);
    } catch (_) {
      return null;
    }
    if (url.origin !== ORIGIN || url.username || url.password) return null;
    const m = ITEM_PATH.exec(url.pathname) || SHOP_PATH.exec(url.pathname);
    return m ? m[1] : null;
  }

  // 見えない文字。絵文字をつなぐ文字（U+200D・U+FE0E・U+FE0F）だけは残す
  const INVISIBLE = /⠀|(?![‍︎️])\p{Default_Ignorable_Code_Point}/gu;

  /** 空白・改行・見えない文字を整えて、決めた長さまでにする。 */
  function cleanText(value, max) {
    if (typeof value !== 'string') return '';
    const text = value
      .slice(0, MAX_TEXT_SCAN)
      .replace(INVISIBLE, '')
      .replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, ' ')
      .replace(/^[ ‍︎️]+/, '');
    return Array.from(text).slice(0, max).join('').trim();
  }

  function isPrice(value) {
    return Number.isInteger(value) && value > 0 && value <= MAX_PRICE;
  }

  /** 「¥3,200」「現在 ¥1,200」から 3200・1200 を取る。円でない・読めないときは null。 */
  function parsePrice(text) {
    if (typeof text !== 'string') return null;
    const m = /[¥￥]\s*(\d{1,3}(?:,\d{3})+|\d+)(?![\d,.万])/.exec(text.slice(0, MAX_TEXT_SCAN));
    if (!m) return null;
    const price = Number(m[1].replace(/,/g, ''));
    return isPrice(price) ? price : null;
  }

  /** 商品の画像の説明（「〇〇のサムネイル」）から商品名を取る。 */
  function nameFromAlt(alt) {
    return cleanText(alt, MAX_TEXT_SCAN).replace(/のサムネイル$/, '');
  }

  /** itemId・price・ja の形を確かめて、そろえた値を返す。1つでもだめなら null。 */
  function toEntry(value) {
    if (!value || typeof value !== 'object') return null;
    const ja = cleanText(value.ja, MAX_NAME_LENGTH);
    if (!itemUrl(value.itemId) || !isPrice(value.price) || !ja) return null;
    return { itemId: value.itemId, price: value.price, ja };
  }

  /** ページから届いた「集めた」メッセージを検証する。 */
  function validateCapturedMessage(msg) {
    if (!msg || typeof msg !== 'object' || msg.type !== 'captured') return null;
    if (!Number.isInteger(msg.seq) || msg.seq < 0) return null;
    const entry = toEntry(msg);
    return entry ? { seq: msg.seq, ...entry } : null;
  }

  /**
   * 一覧に1件足す（元の配列は変えない）。同じ ItemID は足さない。
   * @returns {{status: 'added'|'duplicate'|'full'|'invalid', items: Array, item?: object}}
   */
  function addToList(items, value, options) {
    const entry = toEntry(value);
    if (!entry) return { status: 'invalid', items };
    const existing = items.find((it) => it.itemId === entry.itemId);
    if (existing) return { status: 'duplicate', items, item: existing };
    const max = typeof options.max === 'number' ? options.max : MAX_ITEMS;
    if (items.length >= max) return { status: 'full', items };
    const item = { id: options.id, ...entry, en: '', checked: true, addedAt: options.now };
    return { status: 'added', items: items.concat([item]), item };
  }

  /** 保存されていた一覧を読み直すときの検証。形が崩れたものは捨てる。 */
  function sanitizeStoredItems(value) {
    if (!Array.isArray(value)) return [];
    const seenItemIds = new Set();
    const seenIds = new Set();
    const result = [];
    for (const it of value) {
      const entry = toEntry(it);
      if (!entry || typeof it.id !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(it.id)) continue;
      if (seenItemIds.has(entry.itemId) || seenIds.has(it.id)) continue;
      seenItemIds.add(entry.itemId);
      seenIds.add(it.id);
      result.push({
        id: it.id,
        ...entry,
        en: cleanText(it.en, MAX_EN_LENGTH),
        checked: it.checked === true,
        addedAt: Number.isFinite(it.addedAt) ? it.addedAt : 0,
      });
      if (result.length >= MAX_ITEMS) break;
    }
    return result;
  }

  /**
   * シートに貼ったときに、ただの文字として扱わせる（先頭に ' を足す）。
   * - 数式として動く（= + - @）・行がくずれる（"）・消える（'）先頭の文字
   * - 日付や数に変わる、数字と記号だけの名前（1-2・00123・3月4日）
   */
  function forSheet(text) {
    return /^[=+\-@"'＝＋－＠]/.test(text) || /^[\d\s.,:/\-年月日]+$/.test(text) ? `'${text}` : text;
  }

  // タブごとの値（コピーする文字列）
  const FIELDS = new Map([
    ['itemId', (it) => it.itemId],
    ['url', (it) => itemUrl(it.itemId)],
    ['price', (it) => String(it.price)],
    ['ja', (it) => forSheet(it.ja)],
    ['en', (it) => forSheet(it.en)],
  ]);

  /** コピーする文字列: チェックの入ったものだけ・一覧の順・1行に1件・最後に改行なし。 */
  function buildCopyText(items, field) {
    const get = FIELDS.get(field);
    if (!get) return '';
    return items.filter((it) => it.checked).map(get).join('\n');
  }

  /** 選んだ中で、英訳がまだの件数。 */
  function countUntranslated(items) {
    return items.filter((it) => it.checked && !it.en).length;
  }

  const api = Object.freeze({
    ORIGIN,
    MAX_ITEMS,
    MAX_NAME_LENGTH,
    MAX_EN_LENGTH,
    itemUrl,
    itemIdFromHref,
    cleanText,
    parsePrice,
    nameFromAlt,
    validateCapturedMessage,
    addToList,
    sanitizeStoredItems,
    buildCopyText,
    countUntranslated,
  });

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.MercariStockUtils = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
