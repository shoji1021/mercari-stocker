/*
 * 通しの確認（開発者向け）: 本物の Chrome に拡張機能を入れ、偽のメルカリのページで動かす。
 * 使い方: node tools/e2e/run.js <プロファイルを置くフォルダ> [画像を置くフォルダ]
 * - ふだんのプロファイルには触らない。jp.mercari.com への通信は全部ここで止めて、fixture.html を返す
 * - 翻訳データは Chrome が Google から取る（初回だけ）。クリップボードには書かない（書く直前で受け取る）
 */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { launch } = require('./cdp.js');

const EXT = path.resolve(__dirname, '../..');
const [profile, shots] = process.argv.slice(2);
if (!profile) throw new Error('プロファイルを置くフォルダを指定してください');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const b = launch(path.resolve(profile), ['--window-position=40,40', '--window-size=1200,850']);
  const die = setTimeout(() => { console.error('時間切れ'); b.proc.kill(); process.exit(1); }, 280000);
  const targets = async () => (await b.send('Target.getTargets', { filter: [{}] })).targetInfos;
  const attach = async (targetId) => (await b.send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
  const evalIn = (session) => async (expression) => {
    const r = await b.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, session);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  const until = async (label, fn, ms = 8000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(150)) if (await fn()) return;
    throw new Error(`待っても起きない: ${label}`);
  };
  const click = (session, ev) => async (selector, modifiers = 0) => {
    const p = await ev(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
    await b.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...p }, session);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await b.send('Input.dispatchMouseEvent', { type, ...p, button: 'left', clickCount: 1, modifiers }, session);
    }
    await sleep(250);
  };
  const shot = async (session, name) => {
    if (!shots) return;
    const { data } = await b.send('Page.captureScreenshot', { format: 'png' }, session);
    fs.writeFileSync(path.join(shots, `${name}.png`), Buffer.from(data, 'base64'));
  };
  const ok = (label) => console.log('OK', label);

  try {
    const tabInfo = (await targets()).find((t) => t.type === 'tab');
    const pageS = await attach((await targets()).find((t) => t.type === 'page' && t.url === 'about:blank').targetId);
    const page = evalIn(pageS);
    const clickPage = click(pageS, page);
    const body = fs.readFileSync(path.join(__dirname, 'fixture.html')).toString('base64');
    b.on((m) => {
      if (m.method !== 'Fetch.requestPaused') return;
      b.send('Fetch.fulfillRequest', { requestId: m.params.requestId, responseCode: 200,
        responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }], body }, m.sessionId).catch(() => {});
    });
    await b.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, pageS);
    await b.send('Page.enable', {}, pageS);
    const { id } = await b.send('Extensions.loadUnpacked', { path: EXT });
    await b.send('Page.navigate', { url: 'https://jp.mercari.com/search?keyword=a' }, pageS);
    await until('偽のページ', () => page(`!!document.querySelector('[data-testid=item-cell]')`));
    await sleep(1000);

    const panelUrl = `chrome-extension://${id}/sidepanel.html`;
    const icon = () => b.send('Extensions.triggerAction', { id, targetId: tabInfo.targetId });
    await icon();
    let panelT;
    await until('サイドパネル', async () => (panelT = (await targets()).find((t) => t.url === panelUrl && t.type !== 'tab')));
    console.log('パネルの種類:', panelT.type);
    const panelS = await attach(panelT.targetId);
    const panel = evalIn(panelS);
    const clickPanel = click(panelS, panel);
    const errors = [];
    b.on((m) => { if (m.sessionId === panelS && m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.text); });
    await b.send('Runtime.enable', {}, panelS);
    const text = (s) => panel(`document.querySelector(${JSON.stringify(s)}).textContent`);
    const rows = () => panel(`[...document.querySelectorAll('.row-value')].map(e=>e.textContent)`);
    await panel(`navigator.clipboard.writeText = async (t) => { window.__copied = t; }; 1`);
    await until('オン', async () => (await text('#mode-label')) === '集めるモード：オン');
    ok('アイコンでパネルが開き、オンになる');
    await shot(panelS, '1-empty');

    const item = (n) => `li:nth-child(${n}) a`;
    // 開いているタブは chrome.tabs で数える（CDP の一覧には、Chrome が裏で用意する空のページも混ざる）
    const openTabs = () => panel('chrome.tabs.query({}).then((t) => t.length)');
    if (process.env.E2E_DEBUG) {
      await sleep(6000);
      console.log('クリックの前', (await targets()).filter((t) => t.type === 'tab').map((t) => t.url), await openTabs());
    }
    const tabsBefore = await openTabs();
    for (const n of [1, 2, 3, 4]) await clickPage(item(n));
    assert.deepEqual(await rows(), ['m10000000001', 'm10000000002', '2JHPrMrzxS9V8CSpDMx5sD', 'm10000000004']);
    await sleep(1000);
    if (process.env.E2E_DEBUG) console.log('クリックの後', (await targets()).filter((t) => t.type === 'tab').map((t) => t.url), await openTabs());
    assert.equal(await openTabs(), tabsBefore);
    assert.equal(await page(`document.getElementById('hits').textContent`), '0');
    ok('クリックで4件たまり、ページは移動しない・ページの処理も動かない');
    await clickPage(item(1));
    assert.equal(await text('#toast'), 'すでに一覧にあります');
    await clickPage(item(5));
    assert.equal(await text('#toast'), '価格を読み取れなかったので、足しませんでした');
    assert.equal((await rows()).length, 4);
    ok('重複と、価格の無い商品は足さない');
    await page(`document.querySelector('li:nth-child(5) a').click()`).catch(() => {});

    await clickPage('#next');
    assert.equal(await page(`document.getElementById('page').textContent`), '2');
    await sleep(500);
    assert.equal(await text('#mode-label'), '集めるモード：オン');
    await clickPage(item(1));
    assert.equal((await rows()).length, 5);
    ok('オンのままページ送りができ、次のページでも集められる');

    if (!(await panel(`document.querySelector('#translate').hidden`))) {
      console.log('英訳の案内:', await text('#translate-text'));
      await shot(panelS, '2-translate-needed');
      await clickPanel('#tab-en');
      assert.equal(await panel(`document.querySelector('#copy').disabled`), true);
      if (!(await panel(`document.querySelector('#translate-button').hidden`))) await clickPanel('#translate-button');
      console.log('押した後:', await text('#translate-text'));
    }
    await clickPanel('#tab-en');
    await until('英訳', async () => !(await rows()).some((t) => t.startsWith('（')), 120000);
    console.log((await rows()).join('\n'));
    assert.equal(await panel(`document.querySelector('#translate').hidden`), true);
    ok('全部英訳された');
    await shot(panelS, '3-en');

    await clickPanel('.row:nth-child(2)'); // チェックを外す
    const copied = {};
    for (const f of ['itemId', 'url', 'price', 'ja', 'en']) {
      await clickPanel(`#tab-${f}`);
      await clickPanel('#copy');
      copied[f] = (await panel('window.__copied')).split('\n');
      if (f !== 'en') await shot(panelS, `4-${f}`);
    }
    assert.deepEqual(copied.price, ['3200', '500', '800', '4980']);
    assert.deepEqual(copied.itemId, ['m10000000001', '2JHPrMrzxS9V8CSpDMx5sD', 'm10000000004', 'm10000000006']);
    assert.equal(copied.url[1], 'https://jp.mercari.com/shops/product/2JHPrMrzxS9V8CSpDMx5sD');
    assert.equal(copied.ja[1], `'=HYPERLINK("x") ゲームボーイ`);
    assert.equal(copied.ja[2], '<img src=x onerror=alert(1)> カセット');
    assert.equal(copied.en.length, 4);
    assert.ok(copied.en.every((t) => t && !/^[=+\-@"]/.test(t)));
    assert.equal(await panel(`document.querySelectorAll('#list img').length`), 0);
    ok('どのタブも、選んだ4件が同じ順番でコピーされる（HTML・数式は文字のまま）');

    await b.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, pageS);
    await until('Esc', async () => (await text('#mode-label')) === '集めるモード：オフ');
    assert.equal(await page(`document.querySelectorAll('[data-mercaristock-overlay]').length`), 0);
    await clickPanel('#mode-toggle');
    await until('スイッチ', async () => (await text('#mode-label')) === '集めるモード：オン');
    ok('Esc でオフ・スイッチでオンに戻る');
    await clickPage('#full');
    await until('読み直し', async () => (await text('#mode-label')) === '集めるモード：オフ');
    ok('ページを読み直すとオフになる');

    await b.send('Page.navigate', { url: 'https://other.example/' }, pageS);
    await sleep(800);
    await icon();
    await until('ほかのサイト', async () => (await text('#mode-hint')).startsWith('このページでは使えません'));
    await clickPanel('#mode-toggle');
    await sleep(500);
    assert.equal(await text('#mode-label'), '集めるモード：オフ');
    ok('メルカリ以外では、アイコンでもスイッチでもオンにならない');

    // 2つ目のウィンドウのパネルで、チェックを変え続けながら、1つ目で消す・訳す
    const second = await b.send('Target.createTarget', { url: panelUrl, newWindow: true });
    const panel2 = evalIn(await attach(second.targetId));
    await until('2つ目のパネル', async () => (await panel2(`document.querySelectorAll('.row').length`)) === 5);
    await panel(`chrome.storage.local.get('items').then(({ items }) => chrome.storage.local.set({ items: items.map((it) => ({ ...it, en: '', checked: true })) }))`);
    await Promise.all([
      panel2(`(async()=>{for(let i=0;i<20;i++){document.querySelector('.row:nth-child(1) .row-check').click();await new Promise(r=>setTimeout(r,15));}})()`),
      panel(`(async()=>{await new Promise(r=>setTimeout(r,60));document.querySelector('.row:nth-child(5) [data-action=delete]').click();document.querySelector('.row:nth-child(3) .row-check').click();})()`),
    ]);
    const stored = () => panel(`chrome.storage.local.get('items').then((r) => r.items)`);
    await until('2つのパネルの英訳', async () => (await stored()).every((it) => it.en), 20000);
    await sleep(500);
    const now = await stored();
    assert.deepEqual(now.map((it) => it.checked), [true, true, false, true]);
    const view = `[...document.querySelectorAll('.row-check')].map((c) => c.checked)`;
    assert.deepEqual(await panel(view), await panel2(view));
    assert.deepEqual(await panel(view), now.map((it) => it.checked));
    await b.send('Target.closeTarget', { targetId: second.targetId });
    ok('2つのウィンドウで同時に変えても、消えない・食い違わない');

    await panel('location.reload()').catch(() => {});
    await sleep(1000);
    assert.equal((await rows()).length, 4);
    await clickPanel('#tab-en');
    assert.ok(!(await rows()).some((t) => t.startsWith('（')));
    ok('パネルを開き直しても残る');
    await clickPanel('#clear');
    await clickPanel('#confirm-ok');
    assert.equal((await rows()).length, 0);
    ok('クリアで消える');
    assert.deepEqual(errors, []);
    console.log('全部 OK');
  } catch (err) {
    console.error('失敗', err);
    process.exitCode = 1;
  }
  clearTimeout(die);
  await b.send('Browser.close').catch(() => {});
  setTimeout(() => process.exit(), 500);
})();
