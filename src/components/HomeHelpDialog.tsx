import { X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { loadSavedUiLang, saveUiLang, type UiLang } from '../core/uiLang';

interface HomeHelpDialogProps {
  open: boolean;
  onClose: () => void;
}

interface EngineHelpItem {
  id: string;
  name: string;
  dotClass: string;
  ja: string;
  en: string;
}

const ENGINE_ITEMS: EngineHelpItem[] = [
  {
    id: 'hrzengine',
    name: 'HrzEngine',
    dotClass: 'bg-blue-400',
    ja: '標準の暗号化プロキシ。軽くバランスがよく、ふだん使い向きです。',
    en: 'Default encrypted proxy. Fast and balanced for everyday browsing.',
  },
  {
    id: 'hrzscram',
    name: 'HrzScram',
    dotClass: 'bg-purple-400',
    ja: '別オリジンで動く Scramjet 方式。動きの多いサイトや動画サイト向きです。',
    en: 'Separate-origin Scramjet engine. Best for heavy web apps and video sites.',
  },
  {
    id: 'headless-screenshot',
    name: 'Headless (Screenshot)',
    dotClass: 'bg-yellow-400',
    ja: 'サーバー上のブラウザ画面を画像で表示。表示崩れしにくい方式です。',
    en: 'Streams a server browser as images. Best layout compatibility.',
  },
  {
    id: 'headless-dom',
    name: 'Headless (DOM)',
    dotClass: 'bg-green-400',
    ja: 'サーバーで描画した見た目だけを表示。軽量で文字コピーもしやすいです。',
    en: 'Mirrors rendered page layout safely. Lightweight with selectable text.',
  },
  {
    id: 'html',
    name: 'HTML',
    dotClass: 'bg-white',
    ja: 'もっとも軽いシンプル表示。記事や静的ページ向きです。',
    en: 'Lightest static view. Great for simple pages and articles.',
  },
];

export function HomeHelpDialog({ open, onClose }: HomeHelpDialogProps) {
  const [lang, setLang] = useState<UiLang>(() => loadSavedUiLang());

  const handleLangChange = (next: UiLang) => {
    setLang(next);
    saveUiLang(next);
  };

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

  const isJa = lang === 'ja';

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/32 p-4 backdrop-blur-[2px] sm:p-6"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="horizon-help-title"
        onClick={(event) => event.stopPropagation()}
        className="relative flex w-full max-w-[420px] flex-col overflow-hidden rounded-2xl border border-white/22 bg-neutral-950/62 text-white shadow-[0_24px_80px_rgba(0,0,0,0.52),inset_0_1px_0_rgba(255,255,255,0.22)] backdrop-blur-2xl backdrop-saturate-150"
      >
        <div className="flex items-center justify-between gap-3 border-b border-white/14 px-4.5 py-3.5">
          <div className="flex items-center gap-3">
            <h2
              id="horizon-help-title"
              className="text-sm font-semibold tracking-tight text-white"
            >
              {isJa ? 'ヘルプ' : 'Help'}
            </h2>
            <div
              role="group"
              aria-label="Language"
              className="flex items-center rounded-md border border-white/14 bg-white/[0.06] p-0.5 text-[10px]"
            >
              <button
                type="button"
                aria-pressed={!isJa}
                onClick={() => handleLangChange('en')}
                className={`cursor-pointer rounded-[4px] px-2 py-0.5 font-medium transition-colors ${
                  !isJa ? 'bg-white/20 text-white' : 'text-white/60 hover:text-white'
                }`}
              >
                EN
              </button>
              <button
                type="button"
                aria-pressed={isJa}
                onClick={() => handleLangChange('ja')}
                className={`cursor-pointer rounded-[4px] px-2 py-0.5 font-medium transition-colors ${
                  isJa ? 'bg-white/20 text-white' : 'text-white/60 hover:text-white'
                }`}
              >
                日本語
              </button>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label={isJa ? '閉じる' : 'Close'}
            className="flex h-6.5 w-6.5 shrink-0 cursor-pointer items-center justify-center rounded-md text-white/70 hover:bg-white/14 hover:text-white focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/80"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>

        <div className="space-y-3 px-4.5 py-3.5 text-[11.5px] leading-relaxed text-white/85">
          <p className="text-[11px] text-white/65">
            {isJa
              ? 'タブ左端の丸の色で、どの方式で開いているか一目でわかります。'
              : 'The colored dot on the left of each tab shows which engine is active.'}
          </p>

          <ul className="space-y-1.5">
            {ENGINE_ITEMS.map((item) => (
              <li
                key={item.id}
                className="flex items-start gap-2.5 rounded-lg border border-white/12 bg-white/[0.05] px-3 py-2"
              >
                <span
                  aria-hidden="true"
                  className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${item.dotClass}`}
                />
                <div className="min-w-0">
                  <div className="text-[11.5px] font-semibold text-white">{item.name}</div>
                  <p className="mt-0.5 text-[11px] leading-snug text-white/72">
                    {isJa ? item.ja : item.en}
                  </p>
                </div>
              </li>
            ))}
          </ul>

          <div className="space-y-1.5 rounded-lg border border-white/10 bg-white/[0.03] px-3 py-2 text-[10.5px] text-white/68">
            <p>
              <span className="font-semibold text-white/88">Rotate key: </span>
              {isJa
                ? 'HrzEngine・HTML の暗号鍵を作り直します。'
                : 'Regenerates encryption keys for HrzEngine & HTML.'}
            </p>
            <p>
              <span className="font-semibold text-white/88">Cookie: </span>
              {isJa
                ? 'セキュリティのため無効化しています（ログイン維持不可）。'
                : 'Disabled for security (signed-in sessions are not kept).'}
            </p>
            <p className="pt-0.5 font-mono text-[10px] text-white/58">
              Shift+Enter HTML · Ctrl+T {isJa ? '新規' : 'New'} · Ctrl+W {isJa ? '閉じる' : 'Close'} · Ctrl+R {isJa ? '再読込' : 'Reload'}
            </p>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}
