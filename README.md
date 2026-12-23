# HorizonSRC

**Horizon - SecretRoutingClient（SRC）**

HorizonSRC は、ブラウザ上で使える「暗号化された URL ルーティング」と「隔離された Web 閲覧」のためのクライアントです。接続先の URL はブラウザ側で暗号化されてサーバーに渡され、サーバーが代わりにページを取得・書き換えて返します。描画方式は **HTML / VBrowser / Headless** の 3 つのモードから選べます。

> このプロジェクトは AI を活用して開発されています。

## 目次

- [主な特徴](#主な特徴)
- [閲覧モードの違い](#閲覧モードの違い)
- [アーキテクチャ概要](#アーキテクチャ概要)
- [必要環境](#必要環境)
- [セットアップ](#セットアップ)
- [Docker での実行](#docker-での実行)
- [Render へのデプロイ](#render-へのデプロイ)
- [環境変数](#環境変数)
- [セキュリティ設計](#セキュリティ設計)
- [操作方法](#操作方法)
- [テスト](#テスト)
- [プロジェクト構成](#プロジェクト構成)
- [注意事項](#注意事項)
- [開発の経緯](#開発の経緯)
- [作者・ライセンス](#作者ライセンス)

## 主な特徴

- **3 つの閲覧モード**：軽量な HTML モード、JavaScript や通信を中継する VBrowser モード、サーバー側でブラウザを動かす Headless モードから用途に応じて選択できます。
- **URL の暗号化**：ECDH（P-256）による鍵交換と AES-256-GCM を使い、接続先 URL をサーバーに平文で送らない設計です。
- **SSRF 対策**：プライベートネットワークやクラウドのメタデータ宛てのリクエストを遮断し、接続先ポートも許可リストで制限します。
- **ブラウザ風の UI**：タブ、ブックマーク、履歴、Cookie の管理、ホーム画面の壁紙変更に対応しています。
- **複数のヘッドレスエンジン**：Chromium、Obscura、Lightpanda から選択できます（同時に動かすエンジンは 1 つ）。
- **デプロイの選択肢**：Node.js での直接起動、Docker、Render（Blueprint）に対応しています。

## 閲覧モードの違い

| モード | 仕組み | 特徴 | 向いている用途 |
| --- | --- | --- | --- |
| **HTML** | HTML を書き換えて返す軽量なプロキシ | サーバー負荷が小さく、状態を持ちません | 軽量なページの閲覧 |
| **VBrowser**（既定） | ページ内の JavaScript、fetch、XHR、SSE、WebSocket をサーバー経由で中継 | 動的なサイトに対応します | 一般的な Web サイト |
| **Headless** | サーバー上のブラウザ（Playwright 経由の CDP）が JavaScript を実行し、描画結果をクライアントに配信 | 互換性が最も高い一方、メモリ使用量が大きくなります | 複雑な SPA など |

HTML モードは、アドレスバーで `Shift+Enter` を押して開くこともできます。

## アーキテクチャ概要

```
ブラウザ（React + Vite）
   │  暗号化された接続先 URL（ECDH + AES-256-GCM）
   ▼
Node.js サーバー（Express + ws）
   ├─ HTML モード      : /proxy, /proxy/asset
   ├─ VBrowser モード  : /api/browser/*, /browser/*, /browser/ws
   └─ Headless モード  : /api/headless/*, /headless/ws
                          └─ Playwright（CDP）→ Chromium / Obscura / Lightpanda
   │  SSRF ガードを通したうえでの取得
   ▼
接続先の Web サイト
```

## 必要環境

- **Node.js 22 系**（Dockerfile は `node:22-bookworm-slim` を使用）
- **npm**
- **メモリ**：HTML / VBrowser モードは小さなメモリでも動作します。Chromium を使う Headless モードは 2 GB 以上を推奨します。
- **HTTPS または localhost**：ブラウザ側の暗号化に Web Crypto API を使うため、リモートで公開する場合は HTTPS が必要です。

## セットアップ

### 開発サーバーの起動

```bash
git clone https://github.com/<your-account>/HorizonSRC.git
cd HorizonSRC

# Dockerfile と同じく --legacy-peer-deps が必要です（vite の peerOptional esbuild 範囲のため）
npm install --legacy-peer-deps

# 設定を変更する場合のみ。空欄の項目は既定値として扱われます
cp .env.example .env

npm run dev
```

ブラウザで `http://localhost:3000` を開いてください。

### Headless モードの追加セットアップ（任意）

Headless モードを使う場合は、追加のブラウザをインストールします。

```bash
# Chromium（Linux の場合は依存パッケージも導入）
npx playwright install --with-deps chromium

# Obscura を使う場合（Dockerfile と同じ手順）
node node_modules/obscura-node/dist/utils/postinstall.js

# Lightpanda を使う場合：バイナリを別途取得し、LIGHTPANDA_BINARY_PATH で指定します
# （Dockerfile は v1.0.10 を使用）
```

### 本番ビルドでの起動

```bash
npm run build
NODE_ENV=production PORT=3000 npm start
```

`NODE_ENV=production` のときは、ビルド済みの `dist/` を配信します。`npm start` は `node server.ts` で TypeScript を直接実行するため、対応する Node.js のバージョンが必要です。

## Docker での実行

```bash
docker build -t horizonsrc .
docker run --rm -p 10000:10000 horizonsrc
```

Dockerfile では `PORT=10000` が設定されています。ヘルスチェックは `/api/health` で確認できます。

```bash
curl http://localhost:10000/api/health
```

設定を変更する場合は `-e KEY=VALUE` で指定してください。`--env-file` を使う場合は、`PORT=10000` などの必要な値を残すようにしてください（空欄の値はイメージ内の設定を上書きします）。

## Render へのデプロイ

1. このリポジトリを GitHub に push します。
2. Render のダッシュボードで **New → Blueprint** を選び、リポジトリを指定します（`render.yaml` を使用）。
   手動で作成する場合は **New → Web Service → Docker** を選び、`./Dockerfile` を指定します。
3. ヘルスチェックのパスは `/api/health` です。

詳しい手順と推奨プランは [DEPLOY_RENDER.md](./DEPLOY_RENDER.md) を参照してください。

- **Free プラン（512 MB）**：HTML / VBrowser モードと、軽量な Lightpanda には向いています。Chromium はメモリ不足（OOM）になりやすいため、Headless を使う場合は 2〜4 GB の有料プランを推奨します。
- Free プランは 15 分間アクセスがないとスリープします（起動には数十秒かかる場合があります）。スリープ時には WebSocket も切断されます。

## 環境変数

全項目は [`.env.example`](./.env.example) を参照してください。以下は主な設定です。既定値は `server/config.ts` のコード上の値です（Render 用の値は `render.yaml` を参照）。

| 変数名 | 既定値 | 説明 |
| --- | --- | --- |
| `PORT` | `3000` | 待ち受けポート（Docker / Render では `10000`） |
| `NODE_ENV` | `development` | `production` で `dist/` を配信します |
| `REQUIRE_HTTPS` | `false` | `true` の場合、本番環境で HTTPS 以外のリクエストを 403 で拒否します |
| `HEADLESS_ENABLED` | `true` | Headless モードの有効／無効 |
| `HEADLESS_DEFAULT_ENGINE` | `chromium` | 既定のエンジン（`chromium` / `obscura` / `lightpanda`） |
| `HEADLESS_NO_SANDBOX` | `false` | Chromium のサンドボックスを無効にします。ホストがユーザー名前空間を禁止している場合のみ `true` にしてください |
| `HEADLESS_MAX_SESSIONS` | `3` | 同時に存在できる分離されたブラウザコンテキストの数 |
| `HEADLESS_MAX_TABS_PER_SESSION` | `4` | セッションごとのタブ数の上限 |
| `HEADLESS_IDLE_TTL_MS` | `300000` | アイドル状態のセッションを破棄するまでの時間（ms） |
| `HEADLESS_SESSION_TTL_MS` | `1200000` | セッションの最大寿命（ms） |
| `HEADLESS_NAV_TIMEOUT_MS` | `25000` | ページ遷移のタイムアウト（ms） |
| `HEADLESS_MEMORY_LIMIT_MB` | `1400` | タブを開く前に確認する RSS の上限（MB） |
| `HEADLESS_BLOCK_HEAVY_MEDIA` | `false` | 動画などの重いメディアを既定でブロックします |
| `HEADLESS_SCREENCAST_QUALITY` | `68` | 画面配信の JPEG 品質（30〜90） |
| `OBSCURA_STEALTH` | `true` | Obscura のフィンガープリント対策とトラッカーブロックを有効にします |
| `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` | 自動 | Chromium のパスを明示する場合に指定します |
| `OBSCURA_BINARY_PATH` / `LIGHTPANDA_BINARY_PATH` | 自動 | Obscura / Lightpanda のバイナリパスを明示する場合に指定します |
| `ALLOWED_PORTS` | `80,443` | 接続を許可する宛先ポートのリスト |
| `PROXY_TIMEOUT_MS` | `10000` | 接続先へのリクエストのタイムアウト（ms） |
| `MAX_RESPONSE_BYTES` | `5242880` | 接続先から受け取るレスポンスの上限（5 MB） |
| `MAX_REDIRECTS` | `5` | リダイレクトの最大回数 |
| `SESSION_TTL_MS` | `1800000` | ブラウザ側セッションの有効期間（ms） |
| `PROXY_SECRET_KEY` | 未設定 | セッション鍵の元になる値。未設定の場合は起動のたびにランダム生成されるため、再起動でセッションは失われます |
| `SQLITE_PATH` | `./data/horizonsrc.db` | 読み込まれますが、現在の実装ではデータベースがメモリ上にあるため使用されていません（[注意事項](#注意事項)を参照） |

## セキュリティ設計

**URL の暗号化**
ブラウザが ECDH（P-256）で鍵を交換し、HKDF-SHA256 から AES-256-GCM の鍵を導出します。接続先 URL はこの鍵で暗号化され、サーバーには暗号化されたトークンとして届きます。認証付き暗号の追加データ（AAD）にはセッション ID を使い、別セッションへのトークン流用を防ぎます。

**SSRF 対策**
- `http` と `https` 以外のプロトコルを拒否します。
- 認証情報を含む URL（`user:pass@`）を拒否します。
- `localhost`、`metadata.google.internal` などの内部ホスト名や、`.local` / `.internal` などの suffix を拒否します。
- ドット区切りのない単一ラベルのホスト名（例：`http://redis`）を拒否します。
- プライベート IP、ループバック、リンクローカル、マルチキャストなどの宛先を拒否します。DNS 解決後の IP も検証します。
- 接続先ポートは `ALLOWED_PORTS` の許可リストに限定します。

**レスポンスヘッダー**
- 変換したページには厳格な Content-Security-Policy（`connect-src 'none'` など）を付与します。
- `Referrer-Policy: no-referrer` と、位置情報・カメラ・マイク・決済・USB を無効にする `Permissions-Policy` を付与します。
- プロキシ経由のレスポンスには `Cache-Control: no-store` を付与します。

**リソース制限**
WebSocket と SSE の接続数、セッションあたりの接続数、レスポンスサイズ、リダイレクト回数に上限があります。Headless では Chromium のサンドボックスが既定で有効です。

> HorizonSRC は完全な匿名性やセキュリティを保証するものではありません。公開して運用する場合は、アクセス制御や監視、ログの取り扱いをご自身の責任で検討してください。

## 操作方法

| 操作 | ショートカット |
| --- | --- |
| URL 入力欄へフォーカス | `Ctrl+L`（Mac は `⌘+L`） |
| 新しいタブ | `Ctrl+T` |
| タブを閉じる | `Ctrl+W` |
| 再読み込み | `Ctrl+R` |
| 検索 | `/` |
| HTML モードで開く | `Shift+Enter` |

URL として解釈できない入力は、Yahoo! JAPAN（`search.yahoo.co.jp`）で検索されます。

## テスト

```bash
npm test         # サーバーとクライアントコアのユニットテスト
npm run lint     # TypeScript の型チェック（tsc --noEmit）
```

一部のテストは Playwright の Chromium を必要とします。

## プロジェクト構成

```
.
├── server.ts              # エントリポイント（Express + WebSocket）
├── server/
│   ├── config.ts          # 環境変数の読み込み
│   ├── crypto/            # ECDH 鍵交換と AES-GCM
│   ├── proxy/             # HTML / VBrowser 用のプロキシと書き換え処理
│   ├── headless/          # Headless ブラウザの管理と DOM ミラー
│   ├── routes/            # REST / SSE エンドポイント
│   ├── security/          # SSRF 対策（URL 検証、IP ガード、安全な fetch）
│   ├── db/                # 履歴・ブックマーク・タブ（現在はメモリ上）
│   └── __tests__/         # サーバー側のテスト
├── src/
│   ├── App.tsx            # メイン UI
│   ├── components/        # タブ、アドレスバー、設定、各ビューポート
│   └── core/              # ブラウザエンジン、クライアント側の暗号処理、URL 処理
├── Dockerfile
├── render.yaml            # Render 用 Blueprint
└── DEPLOY_RENDER.md       # Render のデプロイ手順
```

## 注意事項

- **利用について**：接続先サイトの利用規約と関連法令を遵守してください。第三者のシステムへの不正アクセスや、過度な負荷をかける目的での利用は禁止します。

## ライセンス

このプロジェクトは [GNU Affero General Public License v3.0（AGPL-3.0）](./LICENSE) のもとで公開されています。

改変したバージョンをネットワーク越しに利用者へ提供する場合は、利用者が改変後のソースコードを入手できるようにする必要があります（AGPL-3.0 の第13条）。

## 作者

- 作者：[nkb45](https://github.com/nkb45)
