import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowUpRight, ExternalLink, RotateCcw, Shield } from 'lucide-react';
import {
  type AboutBlankConfig,
  DEFAULT_ABOUT_BLANK_CONFIG,
  launchAboutBlankCloak,
  loadAboutBlankConfig,
  saveAboutBlankConfig,
  validateOptionalHttpUrl,
} from '../core/aboutBlankCloaker';

const TITLE_PRESETS = [
  { label: 'New Tab', value: 'New Tab' },
  { label: 'Google', value: 'Google' },
  { label: 'Google Docs', value: 'Google Docs' },
  { label: 'Classroom', value: 'Home - Classroom' },
];

export function AboutBlankCloaker() {
  const [config, setConfig] = useState<AboutBlankConfig>(() => loadAboutBlankConfig());
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [statusTone, setStatusTone] = useState<'error' | 'info'>('info');
  const [showOptions, setShowOptions] = useState(false);
  const autoAttemptedRef = useRef(false);

  const updateConfig = useCallback((patch: Partial<AboutBlankConfig>) => {
    setConfig((prev) => {
      const next = { ...prev, ...patch };
      saveAboutBlankConfig(next);
      return next;
    });
  }, []);

  const handleLaunch = useCallback(
    (targetConfig: AboutBlankConfig = config) => {
      const faviconCheck = validateOptionalHttpUrl(targetConfig.faviconUrl);
      if (faviconCheck === null) {
        setStatusTone('error');
        setStatusMessage('ファビコンURLは http:// または https:// で始まるURLを指定してください。');
        return;
      }

      const redirectCheck = validateOptionalHttpUrl(targetConfig.redirectUrl);
      if (redirectCheck === null) {
        setStatusTone('error');
        setStatusMessage('移動先URLは http:// または https:// で始まるURLを指定してください。');
        return;
      }

      const result = launchAboutBlankCloak(targetConfig);
      if (result.ok) {
        setStatusTone('info');
        setStatusMessage('about:blank タブを開きました。');
        return;
      }

      setStatusTone('error');
      if (result.reason === 'popup_blocked') {
        setStatusMessage(
          'ポップアップがブロックされました。ブラウザでこのサイトのポップアップを許可して、もう一度押してください。'
        );
      } else if (result.reason === 'invalid_redirect') {
        setStatusMessage('移動先URLが正しくありません。');
      } else {
        setStatusMessage('about:blank タブへの書き込みがブラウザに制限されました。');
      }
    },
    [config]
  );

  useEffect(() => {
    if (autoAttemptedRef.current) return;
    autoAttemptedRef.current = true;
    if (!config.autoLaunch) return;
    if (window.self !== window.top) return;
    const result = launchAboutBlankCloak(config);
    if (!result.ok && result.reason === 'popup_blocked') {
      setStatusTone('error');
      setStatusMessage(
        '自動起動がブラウザにブロックされました。ボタンを押して開くか、ポップアップを許可してください。'
      );
    }
  }, [config]);

  const handleReset = useCallback(() => {
    setConfig({ ...DEFAULT_ABOUT_BLANK_CONFIG });
    saveAboutBlankConfig(DEFAULT_ABOUT_BLANK_CONFIG);
    setStatusMessage(null);
  }, []);

  const isInPreviewFrame = typeof window !== 'undefined' && window.self !== window.top;

  return (
    <div className="flex min-h-full w-full items-center justify-center bg-[#0a0a0c] px-5 py-10 text-zinc-100">
      <div className="w-full max-w-md rounded-2xl border border-white/10 bg-zinc-950/90 p-7 shadow-2xl">
        <div className="mb-6 flex items-center gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-white/10 bg-white/[0.04] text-zinc-200">
            <Shield className="h-5 w-5" />
          </div>
          <div className="min-w-0">
            <h1 className="text-base font-semibold tracking-tight text-white">
              about:blank ランチャー
            </h1>
            <p className="truncate font-mono text-xs text-zinc-500">
              {window.location.host}/aboutblank
            </p>
          </div>
        </div>

        <p className="mb-6 text-sm leading-relaxed text-zinc-400">
          新しい <span className="font-mono text-zinc-200">about:blank</span> タブを開き、その中に
          HorizonSRC をフルスクリーンで読み込みます。アドレスバーの表示とタブ名だけを隠します。
        </p>

        <button
          type="button"
          onClick={() => handleLaunch()}
          className="flex w-full cursor-pointer items-center justify-center gap-2 rounded-xl bg-white px-4 py-3 text-sm font-semibold text-zinc-950 hover:bg-zinc-200 active:scale-[0.99]"
        >
          <span>about:blank で開く</span>
          <ExternalLink className="h-4 w-4" />
        </button>

        {statusMessage && (
          <div
            role="status"
            className={`mt-4 rounded-xl border px-3.5 py-2.5 text-xs leading-relaxed ${
              statusTone === 'error'
                ? 'border-red-500/30 bg-red-500/10 text-red-200'
                : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200'
            }`}
          >
            {statusMessage}
          </div>
        )}

        {isInPreviewFrame && (
          <p className="mt-4 text-xs leading-relaxed text-amber-300/80">
            プレビュー枠内ではポップアップ制限により動作しない場合があります。公開URL（単体タブ）で開くと確実に動作します。
          </p>
        )}

        <div className="mt-6 border-t border-white/10 pt-5">
          <div className="flex items-center justify-between">
            <button
              type="button"
              onClick={() => setShowOptions((prev) => !prev)}
              className="cursor-pointer text-xs font-medium text-zinc-400 hover:text-white"
            >
              {showOptions ? '詳細設定を閉じる' : 'タイトル・リダイレクト設定'}
            </button>
            <a
              href="/"
              className="inline-flex items-center gap-1 text-xs text-zinc-500 hover:text-zinc-200"
            >
              <span>通常画面を開く</span>
              <ArrowUpRight className="h-3.5 w-3.5" />
            </a>
          </div>

          {showOptions && (
            <div className="mt-4 space-y-4">
              <div>
                <label
                  htmlFor="ab-title"
                  className="mb-1.5 block text-xs font-medium text-zinc-300"
                >
                  タブのタイトル
                </label>
                <input
                  id="ab-title"
                  type="text"
                  value={config.title}
                  onChange={(e) => updateConfig({ title: e.target.value })}
                  placeholder="New Tab"
                  className="w-full rounded-lg border border-white/10 bg-zinc-900 px-3 py-2 text-sm text-white placeholder-zinc-500 outline-none focus:border-white/30"
                />
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {TITLE_PRESETS.map((preset) => (
                    <button
                      key={preset.value}
                      type="button"
                      onClick={() => updateConfig({ title: preset.value })}
                      className={`cursor-pointer rounded-md border px-2 py-1 text-[11px] ${
                        config.title === preset.value
                          ? 'border-white/30 bg-white/10 text-white'
                          : 'border-white/10 bg-white/[0.02] text-zinc-400 hover:text-white'
                      }`}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <label
                  htmlFor="ab-favicon"
                  className="mb-1.5 block text-xs font-medium text-zinc-300"
                >
                  ファビコンURL（任意）
                </label>
                <input
                  id="ab-favicon"
                  type="url"
                  value={config.faviconUrl}
                  onChange={(e) => updateConfig({ faviconUrl: e.target.value })}
                  placeholder="https://www.google.com/favicon.ico"
                  className="w-full rounded-lg border border-white/10 bg-zinc-900 px-3 py-2 font-mono text-xs text-white placeholder-zinc-600 outline-none focus:border-white/30"
                />
              </div>

              <div>
                <label
                  htmlFor="ab-redirect"
                  className="mb-1.5 block text-xs font-medium text-zinc-300"
                >
                  元のタブの移動先URL（任意）
                </label>
                <input
                  id="ab-redirect"
                  type="url"
                  value={config.redirectUrl}
                  onChange={(e) => updateConfig({ redirectUrl: e.target.value })}
                  placeholder="https://www.google.com"
                  className="w-full rounded-lg border border-white/10 bg-zinc-900 px-3 py-2 font-mono text-xs text-white placeholder-zinc-600 outline-none focus:border-white/30"
                />
                <p className="mt-1 text-[11px] text-zinc-500">
                  指定すると、起動後にこのタブを指定したURLへ切り替えます。
                </p>
              </div>

              <label className="flex cursor-pointer items-start gap-2.5 pt-1">
                <input
                  type="checkbox"
                  checked={config.autoLaunch}
                  onChange={(e) => updateConfig({ autoLaunch: e.target.checked })}
                  className="mt-0.5 h-4 w-4 rounded border-white/20 bg-zinc-900 accent-white"
                />
                <span className="text-xs leading-relaxed text-zinc-400">
                  次回 <span className="font-mono text-zinc-300">/aboutblank</span> を開いたときに自動で起動する
                </span>
              </label>

              <div className="flex justify-end pt-1">
                <button
                  type="button"
                  onClick={handleReset}
                  className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-zinc-500 hover:text-zinc-200"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  <span>設定をリセット</span>
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
