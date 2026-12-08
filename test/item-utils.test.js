// メルカリストック: lib/item-utils.js のテスト（使い方: node --test）
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const U = require('../lib/item-utils.js');

const BASE = 'https://jp.mercari.com/search?keyword=x';
const SHOP_ID = '2JHPrMrzxS9V8CSpDMx5sD';
const entry = (over) => ({ itemId: 'm32710757425', price: 3200, ja: 'ドラゴンクエストIII', ...over });
const add = (items, over, n) =>
  U.addToList(items, entry(over), { id: `id-${n || items.length}`, now: 1000 + items.length });

test('itemIdFromHref: 商品の URL から ItemID を取る', () => {
  assert.equal(U.itemIdFromHref('/item/m32710757425', BASE), 'm32710757425');
  assert.equal(U.itemIdFromHref('/item/m32710757425?source=x#a', BASE), 'm32710757425');
  assert.equal(U.itemIdFromHref('https://jp.mercari.com/item/m32710757425/', BASE), 'm32710757425');
  assert.equal(U.itemIdFromHref(`/shops/product/${SHOP_ID}?a=1`, BASE), SHOP_ID);
});

test('itemIdFromHref: 商品ではない URL・別のサイトは取らない', () => {
  for (const href of [
    '/search?keyword=a', '/user/profile/123456789', '/item/', '/item/m12/edit', '/item/m12345678901/edit',
    'https://evil.example/item/m32710757425', 'http://jp.mercari.com/item/m32710757425',
    'https://jp.mercari.com.evil.example/item/m32710757425', 'https://a:b@jp.mercari.com/item/m32710757425',
    'javascript:alert(1)', '', null, 5, '/item/m' + '1'.repeat(3000),
  ]) assert.equal(U.itemIdFromHref(href, BASE), null, String(href).slice(0, 60));
});

test('itemUrl: ItemID から仕入れURLを作る', () => {
  assert.equal(U.itemUrl('m32710757425'), 'https://jp.mercari.com/item/m32710757425');
  assert.equal(U.itemUrl(SHOP_ID), `https://jp.mercari.com/shops/product/${SHOP_ID}`);
  assert.equal(U.itemUrl('../x'), null);
});

test('parsePrice: 円の数字だけを取る', () => {
  assert.equal(U.parsePrice('¥3,200'), 3200);
  assert.equal(U.parsePrice('現在 ¥1,200'), 1200);
  assert.equal(U.parsePrice('￥ 9,999,999'), 9999999);
  assert.equal(U.parsePrice('¥\n300'), 300);
  for (const bad of ['3200', 'US$20.50', '', '¥', '¥0', null, '¥' + '9'.repeat(30),
    '¥3,20010%OFF', '¥1.5万', '¥1,2', '¥15万']) {
    assert.equal(U.parsePrice(bad), null, String(bad));
  }
});

test('nameFromAlt: 画像の説明から「のサムネイル」を外す', () => {
  assert.equal(U.nameFromAlt('ゲームボーイのサムネイル'), 'ゲームボーイ');
  assert.equal(U.nameFromAlt('のサムネイル'), '');
  assert.equal(U.nameFromAlt(null), '');
});

test('cleanText: 改行・全角の空白・見えない文字を整える', () => {
  assert.equal(U.cleanText('  a\r\n\tb　　c\u0000​ ', 100), 'a b c');
  assert.equal(U.cleanText('😀😀😀', 2), '😀😀');
  assert.equal(U.cleanText(undefined, 10), '');
  assert.equal(U.cleanText('­؜᠎⠀ㅤ\u{E0001}‍', 100), '');
  assert.equal(U.cleanText('­=1+1', 100), '=1+1');
  assert.equal(U.cleanText('\u{1F468}‍\u{1F469} セット', 100), '\u{1F468}‍\u{1F469} セット');
});

test('addToList: 足す・重複・上限・不正', () => {
  const a = add([], {});
  assert.equal(a.status, 'added');
  assert.deepEqual(a.items[0], {
    id: 'id-0', itemId: 'm32710757425', price: 3200, ja: 'ドラゴンクエストIII', en: '', checked: true, addedAt: 1000,
  });
  const dup = add(a.items, { price: 1, ja: '別名' });
  assert.equal(dup.status, 'duplicate');
  assert.equal(dup.item.id, 'id-0');
  assert.equal(dup.items, a.items);
  assert.equal(add([], { price: null }).status, 'invalid');
  assert.equal(add([], { ja: ' ' }).status, 'invalid');
  assert.equal(add([], { itemId: 'x' }).status, 'invalid');
  const full = U.addToList(a.items, entry({ itemId: 'm99999999999' }), { id: 'z', now: 1, max: 1 });
  assert.equal(full.status, 'full');
});

test('validateCapturedMessage: 形の違うものは受け取らない', () => {
  const ok = { type: 'captured', seq: 1, itemId: 'm32710757425', price: 3200, ja: 'a\nb', extra: 1 };
  assert.deepEqual(U.validateCapturedMessage(ok), { seq: 1, itemId: 'm32710757425', price: 3200, ja: 'a b' });
  for (const over of [
    { type: 'x' }, { seq: -1 }, { seq: '1' }, { itemId: 'javascript:1' }, { price: '3200' }, { price: 1.5 },
    { price: -1 }, { price: Infinity }, { ja: '' }, { ja: {} },
  ]) assert.equal(U.validateCapturedMessage({ ...ok, ...over }), null, JSON.stringify(over));
  assert.equal(U.validateCapturedMessage(null), null);
});

test('buildCopyText: どのタブも同じ行数・同じ順番', () => {
  let items = add([], {}).items;
  items = add(items, { itemId: SHOP_ID, price: 500, ja: 'コントローラー' }).items;
  items = add(items, { itemId: 'm11111111111', price: 9, ja: '外した商品' }).items;
  items = items.map((it, i) => ({ ...it, en: ['Dragon Quest III', 'Controller', 'x'][i], checked: i !== 2 }));
  assert.equal(U.buildCopyText(items, 'itemId'), `m32710757425\n${SHOP_ID}`);
  assert.equal(U.buildCopyText(items, 'url'),
    `https://jp.mercari.com/item/m32710757425\nhttps://jp.mercari.com/shops/product/${SHOP_ID}`);
  assert.equal(U.buildCopyText(items, 'price'), '3200\n500');
  assert.equal(U.buildCopyText(items, 'ja'), 'ドラゴンクエストIII\nコントローラー');
  assert.equal(U.buildCopyText(items, 'en'), 'Dragon Quest III\nController');
  assert.equal(U.buildCopyText(items, 'constructor'), '');
});

test('buildCopyText: シートで数式になる・行がくずれる先頭の文字には \' を付ける', () => {
  for (const ja of ['=IMPORTXML("x")', '+81', '-5 ゲーム', '@a', '"レア" ゲーム', '＝A1', "'96 カード", '1-2', '1/2', '00123', '3月4日']) {
    const items = add([], { ja }).items;
    assert.equal(U.buildCopyText(items, 'ja'), `'${ja}`, ja);
  }
  for (const ja of ['A=B', '3DS 本体', '2-in-1 ゲーム']) {
    assert.equal(U.buildCopyText(add([], { ja }).items, 'ja'), ja);
  }
});

test('countUntranslated: 選んだ中で英訳がまだの件数', () => {
  let items = add([], {}).items;
  items = add(items, { itemId: 'm11111111111' }).items;
  assert.equal(U.countUntranslated(items), 2);
  assert.equal(U.countUntranslated([{ ...items[0], en: 'x' }, { ...items[1], checked: false }]), 0);
});

test('sanitizeStoredItems: 崩れたもの・重複を捨てる', () => {
  const good = add([], {}).items[0];
  const other = { ...good, id: 'id-9', itemId: 'm11111111111', en: ' Game \n Boy ', checked: 'yes', addedAt: 'x' };
  const out = U.sanitizeStoredItems([
    good, { ...good, id: 'id-2' }, { ...other, id: good.id }, null, { ...other, id: '<b>' },
    { ...other, price: 'x' }, { ...other, ja: '' }, other,
  ]);
  assert.deepEqual(out, [good, { ...other, en: 'Game Boy', checked: false, addedAt: 0 }]);
  assert.deepEqual(U.sanitizeStoredItems('x'), []);
});
