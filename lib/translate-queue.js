/*
 * メルカリストック: 英訳の準備と順番待ち。
 * - Chrome 内蔵の翻訳（Translator）だけを使う。外部の翻訳サービスには送らない
 * - 初回は翻訳データのダウンロードがあり、画面でのクリックが要る（Chrome の決まり）
 * - 画面（DOM）には触らない。状態が変わったら onChange で知らせる
 *
 * 状態 state: checking / unsupported / needs-click / preparing / ready / error
 */
(function (root) {
  'use strict';

  const LANGS = { sourceLanguage: 'ja', targetLanguage: 'en' };
  const MAX_CREATE_TRIES = 8;
  const RETRY_MS = 5000;
  const TRANSLATE_TIMEOUT_MS = 30000;
  const STALL_MS = 120000; // 準備の進みがこれだけ止まったら、あきらめる

  /**
   * @param {object} deps
   * @param {object|undefined} deps.Translator Chrome 内蔵の翻訳
   * @param {() => Array<{id: string, ja: string, en: string}>} deps.getItems 今の一覧
   * @param {(id: string, en: string) => Promise<boolean>} deps.onTranslated 訳を保存する（できなければ false）
   * @param {(task: () => Promise<void>) => Promise<void>} [deps.withLock] 訳すパネルを1つだけにする
   * @param {() => void} deps.onChange 状態が変わった
   */
  function createTranslateQueue(deps) {
    const sleep = deps.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    const withLock = deps.withLock || ((task) => task());
    const stallMs = deps.stallMs || STALL_MS;
    const failed = new Set(); // 英訳できなかった商品の id（もう一度を押すまで飛ばす）
    let state = 'checking';
    let progress = 0;
    let translator = null;
    let starting = false;
    let pumping = false;
    let requested = false;

    function setState(next) {
      state = next;
      deps.onChange();
    }

    async function init() {
      if (!deps.Translator) return setState('unsupported');
      let availability;
      try {
        availability = await deps.Translator.availability(LANGS);
      } catch (_) {
        availability = 'unavailable';
      }
      if (starting || translator) return undefined; // 確かめている間に、ボタンが押された
      if (availability === 'available') return start();
      return setState(availability === 'unavailable' ? 'unsupported' : 'needs-click');
    }

    /** 翻訳を使えるようにする。ボタンから呼ぶときは、クリックの中でそのまま呼ぶ（await を挟まない）。 */
    async function start() {
      if (starting || translator || !deps.Translator) return;
      starting = true;
      progress = 0;
      let result = 'error';
      try {
        // 初回は、Chrome が部品を入れている間 NotSupportedError になるので、少し待ってやり直す
        for (let i = 0; i < MAX_CREATE_TRIES; i += 1) {
          try {
            const creating = createOnce();
            if (i === 0) setState('preparing');
            translator = await creating;
            result = 'ready';
            break;
          } catch (err) {
            const name = err && err.name;
            if (name === 'NotAllowedError') {
              result = 'needs-click';
              break;
            }
            if (name !== 'NotSupportedError' || i === MAX_CREATE_TRIES - 1) break;
            await sleep(RETRY_MS);
          }
        }
      } finally {
        starting = false;
      }
      setState(result);
      if (result === 'ready') await pump();
    }

    /** 翻訳を1回作ってみる。進みが長く止まったら打ち切る。 */
    async function createOnce() {
      const controller = new AbortController();
      let timer = 0;
      const watch = () => {
        clearTimeout(timer);
        timer = setTimeout(() => controller.abort(), stallMs);
      };
      watch();
      try {
        return await deps.Translator.create({
          ...LANGS,
          signal: controller.signal,
          monitor(m) {
            m.addEventListener('downloadprogress', (e) => {
              watch();
              progress = Math.min(1, Math.max(0, Number(e.loaded) || 0));
              deps.onChange();
            });
          },
        });
      } finally {
        clearTimeout(timer);
      }
    }

    /** 英訳がまだの商品を、上から1件ずつ訳す。訳している間に呼ばれたら、終わった後にもう一度見る。 */
    async function pump() {
      requested = true;
      if (!translator || pumping) return;
      pumping = true;
      try {
        while (requested) {
          requested = false;
          await withLock(translateAll);
        }
      } finally {
        pumping = false;
      }
    }

    async function translateAll() {
      for (;;) {
        const next = deps.getItems().find((it) => !it.en && !failed.has(it.id));
        if (!next) return;
        let saved = false;
        try {
          const en = await translator.translate(next.ja, { signal: AbortSignal.timeout(TRANSLATE_TIMEOUT_MS) });
          saved = await deps.onTranslated(next.id, en);
        } catch (_) {
          saved = false;
        }
        if (!saved) {
          failed.add(next.id);
          deps.onChange();
        }
      }
    }

    /** 失敗した商品をもう一度訳す。翻訳が壊れていることもあるので、作り直してから訳す。 */
    function retryFailed() {
      failed.clear();
      if (pumping) {
        deps.onChange();
        return pump();
      }
      if (translator && typeof translator.destroy === 'function') translator.destroy();
      translator = null;
      return start();
    }

    return {
      init,
      start,
      pump,
      retryFailed,
      isFailed: (id) => failed.has(id),
      getStatus: () => ({
        state,
        progress,
        failedCount: deps.getItems().filter((it) => !it.en && failed.has(it.id)).length,
      }),
    };
  }

  const api = Object.freeze({ createTranslateQueue, MAX_CREATE_TRIES });
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.MercariStockTranslate = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
