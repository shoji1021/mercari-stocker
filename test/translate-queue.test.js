// メルカリストック: lib/translate-queue.js のテスト（偽の Translator を使う）
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createTranslateQueue, MAX_CREATE_TRIES } = require('../lib/translate-queue.js');

const namedError = (name) => Object.assign(new Error(name), { name });

function setup(options) {
  const o = { availability: 'available', creates: [], translate: async (s) => `en:${s}`, ...options };
  const ctx = { items: (o.items || ['a', 'b']).map((ja) => ({ id: ja, ja, en: '' })), states: [], creates: 0 };
  const Translator = {
    availability: async () => o.availability,
    create: async () => {
      const err = o.creates[ctx.creates] || o.always;
      ctx.creates += 1;
      if (err) throw namedError(err);
      return { translate: (s) => o.translate(s, ctx) };
    },
  };
  ctx.queue = createTranslateQueue({
    Translator: o.noApi ? undefined : Translator,
    sleep: async () => {},
    // 鍵を返した直後（一番取りこぼしやすいところ）に割り込めるようにする
    withLock: async (task) => {
      await task();
      if (ctx.lockHook) ctx.lockHook();
    },
    getItems: () => ctx.items,
    onTranslated: async (id, en) => {
      if (!en || o.saveFails) return false;
      ctx.items = ctx.items.map((it) => (it.id === id ? { ...it, en } : it));
      return true;
    },
    onChange: () => {
      const s = ctx.queue.getStatus().state;
      if (ctx.states.at(-1) !== s) ctx.states.push(s);
    },
  });
  return ctx;
}
const ens = (ctx) => ctx.items.map((it) => it.en);

test('使える状態なら、すぐ全部訳す', async () => {
  const ctx = setup();
  await ctx.queue.init();
  assert.deepEqual(ens(ctx), ['en:a', 'en:b']);
  assert.deepEqual(ctx.states, ['preparing', 'ready']);
});

test('初回は、クリックを待ってから準備する', async () => {
  const ctx = setup({ availability: 'downloadable' });
  await ctx.queue.init();
  assert.equal(ctx.creates, 0);
  assert.deepEqual(ctx.states, ['needs-click']);
  await ctx.queue.start();
  assert.deepEqual(ens(ctx), ['en:a', 'en:b']);
});

test('部品の準備中（NotSupportedError）は、やり直す。続けば error', async () => {
  const ok = setup({ creates: ['NotSupportedError', 'NotSupportedError'] });
  await ok.queue.init();
  assert.equal(ok.creates, 3);
  assert.deepEqual(ens(ok), ['en:a', 'en:b']);
  const ng = setup({ always: 'NotSupportedError' });
  await ng.queue.init();
  assert.equal(ng.creates, MAX_CREATE_TRIES);
  assert.equal(ng.queue.getStatus().state, 'error');
});

test('やり直しにクリックが要ると言われたら needs-click、ほかの失敗は error', async () => {
  const a = setup({ creates: ['NotAllowedError'] });
  await a.queue.init();
  assert.equal(a.queue.getStatus().state, 'needs-click');
  await a.queue.start();
  assert.equal(a.queue.getStatus().state, 'ready');
  const b = setup({ creates: ['NetworkError'] });
  await b.queue.init();
  assert.equal(b.queue.getStatus().state, 'error');
});

test('API が無い・使えないときは unsupported', async () => {
  for (const o of [{ noApi: true }, { availability: 'unavailable' }]) {
    const ctx = setup(o);
    await ctx.queue.init();
    assert.equal(ctx.queue.getStatus().state, 'unsupported');
  }
});

test('1件失敗しても残りを訳し、もう一度で失敗した分だけ訳す', async () => {
  let broken = true;
  const ctx = setup({
    items: ['a', 'b', 'c'],
    translate: async (s) => {
      if (s === 'a' && broken) throw new Error('x');
      return `en:${s}`;
    },
  });
  await ctx.queue.init();
  assert.deepEqual(ens(ctx), ['', 'en:b', 'en:c']);
  assert.equal(ctx.queue.getStatus().failedCount, 1);
  assert.equal(ctx.creates, 1);
  broken = false;
  await ctx.queue.retryFailed();
  assert.deepEqual(ens(ctx), ['en:a', 'en:b', 'en:c']);
  assert.equal(ctx.queue.getStatus().failedCount, 0);
  assert.equal(ctx.creates, 2); // 壊れた翻訳を使い続けないよう、作り直す
});

test('訳している間に消した商品は失敗にせず、足した商品も訳す', async () => {
  const ctx = setup({
    translate: async (s, c) => {
      if (s === 'a') c.items = [c.items[1], { id: 'c', ja: 'c', en: '' }];
      return `en:${s}`;
    },
  });
  await ctx.queue.init();
  assert.deepEqual(ens(ctx), ['en:b', 'en:c']);
  assert.equal(ctx.queue.getStatus().failedCount, 0);
});

test('保存できないときは、同じ商品を訳し続けずに失敗にする', async () => {
  let calls = 0;
  const ctx = setup({
    saveFails: true,
    translate: async (s) => {
      calls += 1;
      if (calls > 50) throw new Error('終わらない');
      return s;
    },
  });
  await ctx.queue.init();
  assert.equal(calls, 2);
  assert.equal(ctx.queue.getStatus().failedCount, 2);
});

test('訳し終わる間際に足した商品も、取りこぼさない', async () => {
  const ctx = setup({ items: ['a'] });
  let late = null;
  ctx.lockHook = () => {
    if (late) return;
    ctx.items = ctx.items.concat([{ id: 'z', ja: 'z', en: '' }]);
    late = ctx.queue.pump();
  };
  await ctx.queue.init();
  await late;
  assert.ok(late);
  assert.deepEqual(ens(ctx), ['en:a', 'en:z']);
});

test('準備の進みが止まったら error にする', { timeout: 3000 }, async () => {
  const queue = createTranslateQueue({
    Translator: {
      availability: async () => 'available',
      create: ({ signal }) =>
        new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))),
    },
    stallMs: 20,
    getItems: () => [],
    onTranslated: async () => true,
    onChange: () => {},
  });
  await queue.init();
  assert.equal(queue.getStatus().state, 'error');
});
