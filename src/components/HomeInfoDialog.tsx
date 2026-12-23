import { ArrowRight, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ProxyMode } from '../core/types';

interface HomeInfoDialogProps {
  open: boolean;
  initialMode?: ProxyMode;
  onClose: () => void;
}

interface ModeMechanism {
  id: ProxyMode;
  label: string;
  tagline: string;
  summary: string;
  flowLabel: string[];
  steps: {
    title: string;
    detail: string;
  }[];
  characteristics: string[];
}

const MODE_MECHANISMS: Record<ProxyMode, ModeMechanism> = {
  html: {
    id: 'html',
    label: 'HTML',
    tagline: '軽量・ステートレスな静的書き換えモード',
    summary:
      '記事やドキュメントなどを素早く・安全に閲覧するための基本モードです。JavaScriptの実行を抑え、サーバー側でHTMLとCSSを中継可能な形へ整えて返します。',
    flowLabel: ['ブラウザ', '暗号化URL', 'プロキシサーバー', '対象サイト'],
    steps: [
      {
        title: '鍵交換で暗号チャネルを作成',
        detail:
          '起動時にブラウザとサーバー間で ECDH（P-256）鍵交換を行い、通信ごとの共有鍵（HKDF導出）を確立します。',
      },
      {
        title: 'URLを暗号化してリクエスト',
        detail:
          '入力したURLやクリックしたリンク先を AES-256-GCM で暗号化し、生の接続先を隠し経路へ渡します。',
      },
      {
        title: '接続先の安全検証と取得',
        detail:
          'サーバーがスキーム・ポート・IPアドレスを検証し、プライベートIPやDNSリバインディングを遮断したうえで対象ページを取得します。',
      },
      {
        title: 'HTML・CSSの安全な書き換え',
        detail:
          'リンク・画像・CSS内のURLをすべてプロキシ経由の暗号化URLに書き換え、危険なスクリプトやトラッキング属性を取り除きます。',
      },
      {
        title: '制限付きiframeで描画',
        detail:
          '書き換え済みのドキュメントを sandbox iframe 内に表示し、親画面から権限を分離したまま高速に閲覧できます。',
      },
    ],
    characteristics: [
      'ページ読み込みが軽く、余計なスクリプトを実行しないため高い安全性',
      'セッションやCookieをサーバーに長期保持しないシンプルな構成',
      'ログインやSPAなど動的アプリには VBroser モードが適しています',
    ],
  },
  browser: {
    id: 'browser',
    label: 'VBroser',
    tagline: '動的サイト・アプリ対応の分離セッションモード',
    summary:
      'JavaScriptを多用する現代のWebサイトやフォーム送信・リアルタイム通信を動かすための拡張モードです。セッション単位でCookieと通信経路を独立管理します。',
    flowLabel: ['sandbox iframe', '中継API / WS', '分離セッション', '対象サイト'],
    steps: [
      {
        title: '分離セッションとCookie Jarの発行',
        detail:
          'ユーザーごとに独立したセッションID、AES-256-GCM鍵、専用のCookie保管庫（Cookie Jar）をサーバー側に用意します。',
      },
      {
        title: '暗号化トークンでページを中継',
        detail:
          '対象URLをセッション鍵で暗号化し、SSR/SSRF検証とDNS固定を行ったうえで対象サイトからレスポンスを取得します。',
      },
      {
        title: 'HTML・CSS・JSの書き換え',
        detail:
          'HTMLとCSSに加え、JavaScriptの構文木（AST）を安全に解析して、動的importや遷移処理・リソース参照をプロキシ経由へ変換します。',
      },
      {
        title: 'API・リアルタイム通信の中継',
        detail:
          'Fetch、XMLHttpRequest、フォーム送信、ファイルダウンロード、EventSource（SSE）、WebSocket（ws / wss）をセッションのCookie付きで双方向中継します。',
      },
      {
        title: '状態分離を保ったまま継続操作',
        detail:
          'iframe内の履歴更新やリダイレクトを親タブと同期しつつ、他ユーザー・他サイトとCookieや権限が混ざらない環境を維持します。',
      },
    ],
    characteristics: [
      'Cookie・フォーム・動的JS・Fetch / XHR・WebSocket / SSEに対応',
      'Cookieはセッションごとに分離され、設定メニューからいつでも消去可能',
      '制限付き sandbox iframe 上で動作し、親画面との分離を維持',
    ],
  },
};

export function HomeInfoDialog({
  open,
  initialMode = 'browser',
  onClose,
}: HomeInfoDialogProps) {
  const [selectedMode, setSelectedMode] = useState<ProxyMode>(initialMode);

  useEffect(() => {
    if (open) {
      setSelectedMode(initialMode);
    }
  }, [open, initialMode]);

  useEffect(() => {
    if (!open) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const active = MODE_MECHANISMS[selectedMode];

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/28 p-4 backdrop-blur-[2px] sm:p-6"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="horizon-info-title"
        onClick={(event) => event.stopPropagation()}
        className="relative flex max-h-[86vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-white/24 bg-neutral-950/38 text-white shadow-[0_24px_80px_rgba(0,0,0,0.48),inset_0_1px_0_rgba(255,255,255,0.24)] backdrop-blur-2xl backdrop-saturate-150"
      >
        <div className="flex items-start justify-between gap-4 border-b border-white/14 px-6 pt-5 pb-4">
          <div>
            <h2
              id="horizon-info-title"
              className="text-base font-semibold tracking-tight text-white drop-shadow-[0_1px_4px_rgba(0,0,0,0.35)]"
            >
              Horizon について
            </h2>
            <p className="mt-1 text-xs leading-relaxed text-white/75">
              暗号化中継でWebページを閲覧するためのブラウザ型プロキシクライアント
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="閉じる"
            className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/72 hover:bg-white/14 hover:text-white focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/80"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="overflow-y-auto px-6 py-5 text-sm leading-relaxed text-white/85">
          <section>
            <h3 className="text-xs font-medium tracking-[0.04em] text-white/62">
              モードを選んで仕組みを見る
            </h3>
            <div
              role="tablist"
              aria-label="アクセスモードの仕組み"
              className="mt-3 grid grid-cols-1 gap-2.5 sm:grid-cols-2"
            >
              {(['browser', 'html'] as const).map((modeKey) => {
                const item = MODE_MECHANISMS[modeKey];
                const isSelected = selectedMode === modeKey;
                return (
                  <button
                    key={modeKey}
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    onClick={() => setSelectedMode(modeKey)}
                    className={`cursor-pointer rounded-xl border px-4 py-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/80 ${
                      isSelected
                        ? 'border-white/42 bg-white/[0.16] shadow-[inset_0_1px_0_rgba(255,255,255,0.28)]'
                        : 'border-white/12 bg-white/[0.04] hover:border-white/26 hover:bg-white/[0.09]'
                    }`}
                  >
                    <div className="text-[13px] font-semibold text-white">{item.label}</div>
                    <p className="mt-1 text-xs leading-snug text-white/72">{item.tagline}</p>
                  </button>
                );
              })}
            </div>
          </section>

          <section
            role="tabpanel"
            aria-label={`${active.label}モードのアクセス仕組み`}
            className="mt-5 rounded-xl border border-white/14 bg-white/[0.06] p-4 shadow-[inset_0_1px_0_rgba(255,255,255,0.14)]"
          >
            <p className="text-xs leading-relaxed text-white/82">{active.summary}</p>

            <div className="mt-3.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] font-medium text-white/78">
              {active.flowLabel.map((node, index) => (
                <span key={node} className="inline-flex items-center gap-2 whitespace-nowrap">
                  <span>{node}</span>
                  {index < active.flowLabel.length - 1 && (
                    <ArrowRight className="h-3 w-3 text-white/45" aria-hidden="true" />
                  )}
                </span>
              ))}
            </div>

            <ol className="mt-4 divide-y divide-white/[0.09]">
              {active.steps.map((step, index) => (
                <li key={step.title} className="flex items-start gap-3 py-2.5 first:pt-0 last:pb-0">
                  <span className="mt-0.5 w-4 shrink-0 font-mono text-[11px] tabular-nums text-white/55">
                    {index + 1}.
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="text-[13px] font-medium text-white">{step.title}</div>
                    <p className="mt-0.5 text-xs leading-relaxed text-white/70">{step.detail}</p>
                  </div>
                </li>
              ))}
            </ol>

            <div className="mt-4 border-t border-white/10 pt-3">
              <ul className="space-y-1 text-xs leading-relaxed text-white/68">
                {active.characteristics.map((point) => (
                  <li key={point} className="flex items-baseline gap-2">
                    <span className="text-white/40" aria-hidden="true">
                      ·
                    </span>
                    <span>{point}</span>
                  </li>
                ))}
              </ul>
            </div>
          </section>

          <section className="mt-5 border-t border-white/12 pt-4">
            <h3 className="text-xs font-medium tracking-[0.04em] text-white/62">
              操作ショートカット
            </h3>
            <p className="mt-1.5 text-xs leading-relaxed text-white/72">
              通常は VBroser モードで開きます。検索・URL入力時に{' '}
              <span className="font-mono text-white/90">Shift+Enter</span> を押すと HTML モードで開きます。
              <span className="font-mono text-white/90">/</span> で検索入力、
              <span className="font-mono text-white/90">Ctrl+L</span> でURL欄、
              <span className="font-mono text-white/90">Ctrl+T</span> で新規タブ、
              <span className="font-mono text-white/90">Ctrl+W</span> でタブを閉じます。背景やモードの切り替えは右上の設定ボタンから行えます。
            </p>
          </section>
        </div>

        <div className="flex items-center justify-between border-t border-white/12 px-6 py-3 text-xs text-white/62">
          <span>Horizon Client</span>
          <span>作者: nqb</span>
        </div>
      </div>
    </div>,
    document.body
  );
}
