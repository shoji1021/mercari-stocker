# メルカリストック（Chrome 拡張機能）の決まり

会社用（仕入れ業務）。作成: 2026-12-08（Claude Code）。使い方は README.md、決めた理由は docs/設計と計画.md。`C:\Users\user\url-stocker` を元にした別の拡張機能。

## 変えないこと（変えるときは晶翔に確認する）

- 1回のクリックで集めるのは1件だけ。一覧をまとめて集める・商品ページを自動で開く機能は作らない
- 拡張機能から外部へ通信しない（`fetch` など・外部の翻訳 API を足さない）。翻訳は Chrome 内蔵の `Translator` だけ
- 権限は `sidePanel`・`storage`・`scripting`・`activeTab` だけ。使えるのは `https://jp.mercari.com` だけ
- 横取りするのは商品のクリックだけ
- 見た目は url-stocker とそろえる（濃紺・オフホワイト・ティールの3色とその濃淡・12px 以上）
- 外部ライブラリ・CDN・npm のパッケージを使わない

## 作る前の5つの確認の結果（2026-12-08・晶翔に伝えて「進めて」の返事）

1. アカウントの危険: 拡張機能はログインも操作もしない。危険は小さい見込み。店ごとの専用 PC に入れてよいかは社内ルールに従う（要確認）
2. 断られる危険: 人が開いた画面を読むだけで、メルカリへの通信は増えない
3. 紐づき: 通信しないので、新しい紐づきは生まれない見込み
4. 規約: 1クリック1件で、自動の収集はしない。禁止行為ガイドに「書面の許可がないサービス外での商業利用」があり、当たるかは要確認（直矢さんへの相談をすすめた）。「提供するインターフェイスとは別の手法でのアクセス」は、ふつうの画面を人が開くだけなので当たらない見込み（要確認）
5. セキュリティ: docs/security/threat-model.md

## 作りの要点

- `capture`（集めるモードの状態）・ポート・`seq`・`documentId` の仕組みは url-stocker と同じ。違いは、ページの移動を `tabs.onUpdated` では見ないこと（メルカリの「次へ」はページを読み直さないので、オンのまま続ける。読み直しはポートが切れて分かる）
- 正本は `chrome.storage.local` の `items`（`{ id, itemId, price, ja, en, checked, addedAt }`）。URL は保存せず、`itemUrl()` で ItemID から作る。一覧を変える処理は `sidepanel.js` の `update()` を通す（`navigator.locks` の中で最新を読む → 変える → 保存。手元の一覧を丸ごと上書きしない）。英訳も `translate` の鍵を取った1つのパネルだけが行う
- 初回の `Translator.create()` は、Chrome が部品を入れている間 `NotSupportedError` になる。5秒おきに8回までやり直す

## 確かめ方

- `node --test` と `tools/e2e/run.js`（README）。出す前に AI のセキュリティレビューを行い、High 以上を直す

## git

- `git init` まで。commit・push は晶翔の OK が出てから
