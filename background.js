/*
 * メルカリストック: 裏で動く部分（service worker）。
 * - ツールバーのアイコンを押したら、サイドパネルを開き、そのタブにページ用のスクリプトを入れる
 * - タブの切り替え・タブを閉じたことを見て、集めるモードをオフにする
 *   （ページが移ったことは、ページとのつながりが切れたことでサイドパネルが気づく。
 *   メルカリのページ送り・絞り込みはページを読み直さないので、オンのまま続けられる）
 * - 集めるモードの状態は chrome.storage.session の capture に置く（サイドパネルが読む）
 *   capture = { tabId, windowId, documentId, on, reason, seq }
 *   - documentId: スクリプトを入れたページ（文書）の ID。同じタブでも別のページにはつながない
 *   - seq: 「オン」にした回ごとに増える番号（時刻）。古い回への頼みは無視する
 * - capture を書き換えるのはここだけ（サイドパネルはメッセージで頼む）
 */
'use strict';

const CONTENT_FILES = ['lib/item-utils.js', 'content.js'];
// 使えるのはメルカリだけ
const MERCARI_ORIGIN = 'https://jp.mercari.com';

function setupStorageAccess() {
  // 保存した一覧を、ページ用のスクリプト（content script）からは読めないようにする（使わないため）
  if (chrome.storage.local.setAccessLevel) {
    chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(() => {});
  }
}

chrome.runtime.onInstalled.addListener(() => {
  // アイコンを押したときに onClicked を受け取って activeTab を使うため、
  // 「アイコンで自動的にパネルを開く」設定は使わない
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => {});
  setupStorageAccess();
});
chrome.runtime.onStartup.addListener(setupStorageAccess);

// 「オン」にした回の番号。同じ時刻に2回押しても、必ず前より大きくする
let lastSeq = 0;
function nextSeq() {
  lastSeq = Math.max(Date.now(), lastSeq + 1);
  return lastSeq;
}

// 状態の書き換えは1つずつ順番に行う（読んでから書くまでの間に、別の書き換えが割り込まないように）
let queue = Promise.resolve();
function enqueue(task) {
  const run = queue.then(task, task);
  queue = run.catch(() => {});
  return run;
}

chrome.action.onClicked.addListener((tab) => {
  // ユーザー操作の扱いが切れると開けないので、await より先に開く
  chrome.sidePanel.open({ windowId: tab.windowId }).catch((err) => {
    console.warn('メルカリストック: サイドパネルを開けませんでした', err);
  });
  enqueue(() => startCapture(tab));
});

async function startCapture(tab) {
  const base = { tabId: tab.id, windowId: tab.windowId, documentId: null, seq: nextSeq() };
  if (!isSupportedTab(tab)) {
    await setCapture({ ...base, on: false, reason: 'unsupported' });
    return;
  }
  let results;
  try {
    results = await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: CONTENT_FILES });
  } catch (_) {
    await setCapture({ ...base, on: false, reason: 'inject-failed' });
    return;
  }
  const documentId = results && results[0] && isDocumentId(results[0].documentId) ? results[0].documentId : null;
  await setCapture({ ...base, documentId, on: true, reason: 'on' });
}

function isDocumentId(value) {
  return typeof value === 'string' && /^[0-9A-Za-z]{1,64}$/.test(value);
}

function isSupportedTab(tab) {
  if (!tab || typeof tab.id !== 'number' || typeof tab.url !== 'string') return false;
  try {
    return new URL(tab.url).origin === MERCARI_ORIGIN;
  } catch (_) {
    return false;
  }
}

async function getCapture() {
  const { capture } = await chrome.storage.session.get('capture');
  return capture || null;
}

function setCapture(capture) {
  return chrome.storage.session.set({ capture });
}

function turnOff(predicate, reason) {
  return enqueue(async () => {
    const capture = await getCapture();
    if (capture && capture.on && predicate(capture)) {
      await setCapture({ ...capture, on: false, reason });
    }
  });
}

// サイドパネルからの頼み（状態の書き換えは、ここで順番に行う）
const OFF_REASONS = new Set(['off', 'esc', 'page-changed', 'panel-closed']);
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // この拡張機能のサイドパネルからだけ受け付ける（ページの中のスクリプトからは受け付けない）
  if (sender.id !== chrome.runtime.id || sender.tab || sender.url !== chrome.runtime.getURL('sidepanel.html')) {
    return false;
  }
  if (!msg || typeof msg !== 'object') return false;

  let task = null;
  if (msg.type === 'capture-off' && Number.isFinite(msg.seq) && OFF_REASONS.has(msg.reason)) {
    // 頼まれた「オン」（seq）のままのときだけオフにする。新しくアイコンを押した後なら何もしない
    task = turnOff((c) => c.seq === msg.seq, msg.reason);
  } else if (msg.type === 'capture-on' && Number.isInteger(msg.tabId) && Number.isInteger(msg.windowId)) {
    // パネルのスイッチでオンに戻す（ページ用のスクリプトはパネルが入れ終えている）
    const documentId = isDocumentId(msg.documentId) ? msg.documentId : null;
    task = enqueue(async () => {
      // アイコンから始めるときと同じく、メルカリのページだけ。押した後にタブを替えていたら、オンにしない
      const tab = await chrome.tabs.get(msg.tabId);
      if (!isSupportedTab(tab) || !tab.active || tab.windowId !== msg.windowId) throw new Error('not-supported');
      await setCapture({
        tabId: msg.tabId,
        windowId: msg.windowId,
        documentId,
        on: true,
        reason: 'on',
        seq: nextSeq(),
      });
    });
  }
  if (!task) return false;
  task.then(
    () => sendResponse({ ok: true }),
    () => sendResponse({ ok: false })
  );
  return true; // 返事を後で送る
});

// 同じウィンドウで別のタブに切り替えたら、オフにする
chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  turnOff((c) => c.windowId === windowId && c.tabId !== tabId, 'tab-switched');
});

// 集めているタブを閉じたら、オフにする
chrome.tabs.onRemoved.addListener((tabId) => {
  turnOff((c) => c.tabId === tabId, 'tab-closed');
});
