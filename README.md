# HorizonSRC (SecretRoutingClient)

HorizonSRC は、Node.js / Express / WebSocket（バックエンド）と React 19 / Vite / Tailwind CSS v4（フロントエンド）で構成された、3方式切替型のプライバシー配慮型 Web ルーティング／リモートブラウザクライアントです。

## 主な機能

- **VBrowser モード**: クライアントとサーバー間の独自セッション鍵（HKDF-SHA256 + AES-256-GCM）と AST ベースの JS / HTML / CSS リライト、Fetch / XHR / SSE / WebSocket 中継により動的サイトを動作させます。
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

# 開発サーバーの起動（http://localhost:3000）
npm run dev
```

本番ビルドと起動:

```bash
npm run build
NODE_ENV=production npm start
```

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

## ライセンス

本プロジェクトは **AGPL-3.0-only** で提供されています。詳細はリポジトリルートの `LICENSE` を参照してください。
