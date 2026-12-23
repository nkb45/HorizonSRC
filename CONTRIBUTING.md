# コントリビューションガイド

HorizonSRC へのバグ報告・改善提案・Pull Request を歓迎します。本ドキュメントでは、開発時のテスト手順とコントリビューションの流れをまとめています。基本的なセットアップや環境変数の概要は [README.md](README.md) を参照してください。

## 開発とテスト

1. Node.js 22 以上を用意し、`npm install --legacy-peer-deps` で依存関係をインストールします。
2. 変更後、Pull Request を作成する前に以下の 3 つがすべて通ることを確認してください。

```bash
npm run lint
npm test
npm run build
```

- `npm test` では `server/__tests__/*.test.ts`、`src/core/*.test.ts`、`src/core/__tests__/*.test.ts` が実行されます。
- Headless エンジン（Obscura / Lightpanda 等）の結合テストは、該当バイナリが環境内に存在しない場合は自動的にスキップされます。Chromium の結合テストをローカルで実行する場合は `npx playwright install chromium --only-shell` などでブラウザを用意してください。

## コーディング方針

- 既存モード（HTML / VBrowser / Headless）の分離や SSRF ガード（`server/security/` / `server/headless/headlessGuard.ts`）を弱める変更は避けてください。
- 関連するテストの追加・更新を原則として含めてください。
- 秘密鍵や環境固有の設定値をコードやコミットに含めないでください。

## Pull Request の流れ

1. `main` ブランチから作業用ブランチを作成します。
2. 変更を小さく分かりやすい単位でコミットします。
3. 上記の `lint` / `test` / `build` を確認し、テンプレートに沿って Pull Request を作成してください。

## セキュリティ上の問題

脆弱性と思われる問題を発見した場合は、公開 Issue には書かず [SECURITY.md](SECURITY.md) の手順に従って非公開でご報告ください。
