# HorizonSRC (SecretRoutingClient)

HorizonSRC は、Node.js / Express / WebSocket（バックエンド）と React 19 / Vite / Tailwind CSS v4（フロントエンド）で構成された、4方式切替型のプライバシー配慮型 Web ルーティング／リモートブラウザクライアントです。

## 主な機能

- **VBrowser モード**: クライアントとサーバー間の独自セッション鍵（HKDF-SHA256 + AES-256-GCM）と AST ベースの JS / HTML / CSS リライト、Fetch / XHR / SSE / WebSocket 中継により動的サイトを動作させます。
- **VBrowser+ モード**: 公式 npm パッケージの **Scramjet**（Service Worker + WASM リライター）と **libcurl-transport** を**本体とは別オリジン**で配信し、Express サーバーの **Wisp** 接続口（短命トークン＋`Origin` 認証＋SSRF ガード）経由で SPA・Web Worker・WebSocket を含む動的サイトをクライアント側でプロキシ実行します。
- **Headless モード**: Playwright + CDP による隔離されたリモートブラウザ実行。**Chromium**・**Obscura**・**Lightpanda**（DOM 専用）の切り替えと、DOM ミラーリング／CDP スクリーンキャストに対応しています。
- **HTML モード**: ECDH（P-256）鍵交換と AES-256-GCM トークンを用いた軽量な静的 HTML プロキシモードです。
- **SSRF 防御**: プライベート IP、ループバック、クラウドメタデータ、危険スキーム、DNS リバインディング、許可外ポートを多層で遮断します。

## スクリーンショット

<!-- スクリーンショットをここに追加 -->

## 必要環境

- **Node.js**: 22 以上（`package.json` の `engines.node` に準拠）
- **パッケージマネージャ**: `npm`（ロックファイルは `package-lock.json` を使用）
- **Headless ブラウザ（任意）**: Chromium（Playwright headless shell）、Obscura、Lightpanda

## クイックスタート

```bash
git clone https://github.com/nkb45/HorizonSRC
cd HorizonSRC

# 依存関係のインストール（vite と esbuild の peer 依存関係整合のため --legacy-peer-deps を指定）
npm install --legacy-peer-deps

# 環境変数ファイルを必要に応じて設定（未設定時は server/config.ts の既定値を使用）
cp .env.example .env

# 開発サーバーの起動（本体: http://localhost:3000 / VBrowser+ 別オリジン: http://localhost:3001）
npm run dev
```

本番ビルドと起動:

```bash
npm run build
NODE_ENV=production MAIN_APP_ORIGIN=https://app.example.com SCRAMJET_PROXY_ORIGIN=https://proxy.example.com npm start
```

### VBrowser+（別オリジン + Wisp）の設定

VBrowser+ は、本体アプリオリジンから Service Worker や Cookie/IndexedDB を完全に隔離するため、**別ポート（ローカル）または別ホスト名（本番）**で Scramjet と Controller、WASM、`libcurl-transport` を配信します。

- **ローカル開発（既定値）**:
  - 本体アプリ: `http://localhost:3000`（`PORT=3000`）
  - Scramjet 別オリジン: `http://localhost:3001`（`SCRAMJET_PROXY_PORT=3001`）
  - 別ポートリスナーを無効にする場合は `SCRAMJET_PROXY_PORT=0` を指定します。
- **本番環境（別ホスト名）**:
  - `SCRAMJET_PROXY_ORIGIN=https://proxy.example.com`（本体と同一オリジンは拒否されます）
  - `MAIN_APP_ORIGIN=https://app.example.com`（`frame-ancestors` および `postMessage` の送信先を固定）
  - `PROXY_SECRET_KEY` に十分な長さのランダムシークレットを設定（Wisp 短命トークンの HMAC 署名に使用）
  - 任意調整用: `WISP_TOKEN_TTL_MS`（既定 `180000`）、`WISP_MAX_CONNECTIONS`（`40`）、`WISP_MAX_CONNECTIONS_PER_IP`（`8`）、`WISP_MAX_STREAMS_PER_CONN`（`48`）、`WISP_MAX_STREAMS_PER_HOST`（`16`）、`WISP_TOKEN_RATE_LIMIT_PER_MIN`（`30`）、`WISP_UPGRADE_RATE_LIMIT_PER_MIN`（`45`）

## テストと検証

```bash
# TypeScript 型チェック
npm run lint

# バックエンド & フロントエンド純粋ロジックのテスト
npm test

# プロダクションビルド
npm run build
```

Playwright の Chromium 結合テストをローカルで有効にする場合は、事前に headless shell をインストールしてください:

```bash
npx playwright install chromium --only-shell
```

## デプロイ（Docker / Render）

Docker 構成および Render へのデプロイ手順、環境変数一覧は [DEPLOY_RENDER.md](DEPLOY_RENDER.md) を参照してください。

## セキュリティ・コントリビューション

- 脆弱性の報告手順や対象範囲については [SECURITY.md](SECURITY.md) をご確認ください。
- 開発への参加方法は [CONTRIBUTING.md](CONTRIBUTING.md) をご確認ください。

## 使用パッケージ（固定バージョン）とライセンス・AGPL-3.0 義務

VBrowser+ では以下の公式 npm パッケージを無改変のまま組み込んでいます:

| パッケージ | 固定バージョン | ライセンス |
| --- | --- | --- |
| `@mercuryworkshop/scramjet` | `2.1.0` | `AGPL-3.0-only` |
| `@mercuryworkshop/scramjet-controller` | `0.1.0` | `AGPL-3.0-only` |
| `@mercuryworkshop/libcurl-transport` | `2.0.6` | `AGPL-3.0-only`（依存 `libcurl.js@^0.7.5` は `LGPL-3.0-or-later`） |
| `@mercuryworkshop/proxy-transports` | `1.0.2` | `MIT` |
| `@mercuryworkshop/wisp-js` | `0.5.4` | `LGPL-3.0-or-later` |

### ライセンスと AGPL-3.0 の義務について

- 本プロジェクト自体も **AGPL-3.0-only** で提供されています（リポジトリルートの `LICENSE` を参照）。
- `@mercuryworkshop/scramjet`・`@mercuryworkshop/scramjet-controller`・`@mercuryworkshop/libcurl-transport` は **AGPL-3.0-only** です。AGPL-3.0 第13条に基づき、**ネットワーク越しにユーザーへ本サービスや改変版を提供する場合**、その利用者がネットワーク経由で対話するインスタンスに対応する完全なソースコード（改変内容を含む）を AGPL-3.0 の下で無償かつ継続的に取得できる手段（ソース配布リポジトリやダウンロード案内）を提供し、元の著作権表示およびライセンス表示を保持する義務があります。
- `@mercuryworkshop/wisp-js` および `libcurl.js` は **LGPL-3.0-or-later** のため、動的リンクまたはパッケージを差し替え可能な形で利用し、ライセンス通知・変更時はその変更点の公開義務を遵守する必要があります。
