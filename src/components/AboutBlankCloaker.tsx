import {
  ArrowUpRight,
  ChevronDown,
  ExternalLink,
  Globe,
  RotateCcw,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  type AboutBlankConfig,
  DEFAULT_ABOUT_BLANK_CONFIG,
  launchAboutBlankCloak,
  loadAboutBlankConfig,
  saveAboutBlankConfig,
  validateOptionalHttpUrl,
} from '../core/aboutBlankCloaker';
import { loadSavedUiLang, saveUiLang, type UiLang } from '../core/uiLang';
import {
  HOME_WALLPAPERS,
  loadCustomWallpapers,
  loadSavedWallpaperId,
} from '../core/wallpapers';

const LOGO_SRC = '/assets/aistudio/1000001548-Photoroom_54767667.png';

interface TabPreset {
  id: string;
  label: string;
  title: string;
  faviconUrl: string;
}

const TAB_PRESETS: TabPreset[] = [
  { id: 'new-tab', label: 'New Tab', title: 'New Tab', faviconUrl: '' },
  {
    id: 'google',
    label: 'Google',
    title: 'Google',
    faviconUrl: 'https://www.google.com/favicon.ico',
  },
  {
    id: 'docs',
    label: 'Docs',
    title: 'Google Docs',
    faviconUrl: 'https://ssl.gstatic.com/docs/documents/images/kix-favicon7.ico',
  },
  {
    id: 'classroom',
    label: 'Classroom',
    title: 'Home - Classroom',
    faviconUrl: 'https://ssl.gstatic.com/classroom/favicon.png',
  },
];

const COPY = {
  en: {
    subtitle: 'about:blank Launcher',
    description:
      'Opens HorizonSRC inside a fresh about:blank tab. Only the address bar URL and tab title are masked.',
    launchButton: 'Open in about:blank',
    opened: 'Opened in a new about:blank tab.',
    invalidFavicon: 'Favicon URL must start with http:// or https://.',
    invalidRedirect: 'Redirect URL must start with http:// or https://.',
    popupBlocked: 'Popup was blocked. Allow popups for this site and try again.',
    documentError: 'Browser prevented writing to the about:blank tab.',
    autoBlocked: 'Auto-launch was blocked by the browser. Click the button or allow popups.',
    previewNote:
      'Popup restrictions may apply inside the preview frame. Use the standalone URL for best results.',
    tabPreviewLabel: 'Tab preview',
    customizeOpen: 'Customize tab & redirect',
    customizeClose: 'Hide options',
    normalLink: 'Open normally',
    titleLabel: 'Tab title',
    faviconLabel: 'Favicon URL (optional)',
    redirectLabel: 'Redirect original tab (optional)',
    redirectHint: 'Replaces this tab after launch to leave a neutral page behind.',
    autoLaunchLabel: 'Auto-launch next time /aboutblank is opened',
    reset: 'Reset',
    footerNote: 'Network traffic itself is not hidden.',
  },
  ja: {
    subtitle: 'about:blank ランチャー',
    description:
      '新しい about:blank タブの中に HorizonSRC を開きます。アドレスバーの表示とタブ名だけを隠します。',
    launchButton: 'about:blank で開く',
    opened: 'about:blank タブを開きました。',
    invalidFavicon: 'ファビコンURLは http:// または https:// で始めてください。',
    invalidRedirect: '移動先URLは http:// または https:// で始めてください。',
    popupBlocked:
      'ポップアップがブロックされました。このサイトのポップアップを許可してから再度押してください。',
    documentError: 'ブラウザの制限により about:blank タブへ書き込めませんでした。',
    autoBlocked:
      '自動起動がブラウザにブロックされました。ボタンを押して開くか、ポップアップを許可してください。',
    previewNote:
      'プレビュー枠内ではポップアップ制限により動作しない場合があります。公開URL（単体タブ）で開くと確実に動作します。',
    tabPreviewLabel: 'タブのプレビュー',
    customizeOpen: 'タイトル・リダイレクト設定',
    customizeClose: '設定を閉じる',
    normalLink: '通常画面を開く',
    titleLabel: 'タブのタイトル',
    faviconLabel: 'ファビコンURL（任意）',
    redirectLabel: '元のタブの移動先URL（任意）',
    redirectHint: '指定すると、起動後にこのタブを指定URLへ切り替えます。',
    autoLaunchLabel: '次回 /aboutblank を開いたときに自動で起動する',
    reset: 'リセット',
    footerNote: '実際の通信先やネットワークログは隠せません。',
  },
} as const;

export function AboutBlankCloaker() {
  const [lang, setLang] = useState<UiLang>(() => loadSavedUiLang());
  const [config, setConfig] = useState<AboutBlankConfig>(() => loadAboutBlankConfig());
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [statusTone, setStatusTone] = useState<'error' | 'info'>('info');
  const [showOptions, setShowOptions] = useState(false);
  const [faviconBroken, setFaviconBroken] = useState(false);
  const autoAttemptedRef = useRef(false);

  const t = COPY[lang];

  const wallpaper = useMemo(() => {
    const all = [...HOME_WALLPAPERS, ...loadCustomWallpapers()];
    const savedId = loadSavedWallpaperId();
    return all.find((item) => item.id === savedId) ?? HOME_WALLPAPERS[0];
  }, []);

  const handleLangChange = useCallback((next: UiLang) => {
    setLang(next);
    saveUiLang(next);
    setStatusMessage(null);
  }, []);

  const updateConfig = useCallback((patch: Partial<AboutBlankConfig>) => {
    setConfig((prev) => {
      const next = { ...prev, ...patch };
      saveAboutBlankConfig(next);
      return next;
    });
  }, []);

  useEffect(() => {
    setFaviconBroken(false);
  }, [config.faviconUrl]);

  const handleLaunch = useCallback(
    (targetConfig: AboutBlankConfig = config) => {
      const faviconCheck = validateOptionalHttpUrl(targetConfig.faviconUrl);
      if (faviconCheck === null) {
        setStatusTone('error');
        setStatusMessage(t.invalidFavicon);
        return;
      }

      const redirectCheck = validateOptionalHttpUrl(targetConfig.redirectUrl);
      if (redirectCheck === null) {
        setStatusTone('error');
        setStatusMessage(t.invalidRedirect);
        return;
      }

      const result = launchAboutBlankCloak(targetConfig);
      if (result.ok) {
        setStatusTone('info');
        setStatusMessage(t.opened);
        return;
      }

      setStatusTone('error');
      if (result.reason === 'popup_blocked') {
        setStatusMessage(t.popupBlocked);
      } else if (result.reason === 'invalid_redirect') {
        setStatusMessage(t.invalidRedirect);
      } else {
        setStatusMessage(t.documentError);
      }
    },
    [config, t]
  );

  useEffect(() => {
    if (autoAttemptedRef.current) return;
    autoAttemptedRef.current = true;
    if (!config.autoLaunch) return;
    if (window.self !== window.top) return;
    const result = launchAboutBlankCloak(config);
    if (!result.ok && result.reason === 'popup_blocked') {
      setStatusTone('error');
      setStatusMessage(t.autoBlocked);
    }
  }, [config, t.autoBlocked]);

  const handleReset = useCallback(() => {
    setConfig({ ...DEFAULT_ABOUT_BLANK_CONFIG });
    saveAboutBlankConfig(DEFAULT_ABOUT_BLANK_CONFIG);
    setStatusMessage(null);
  }, []);

  const validPreviewFavicon = useMemo(() => {
    const validated = validateOptionalHttpUrl(config.faviconUrl);
    return validated ? validated : '';
  }, [config.faviconUrl]);

  const isInPreviewFrame = typeof window !== 'undefined' && window.self !== window.top;
  const previewTitle = config.title.trim() || 'about:blank';

  return (
    <div
      className="relative flex min-h-full w-full items-center justify-center overflow-y-auto bg-[#0a0a0c] px-4 py-10 text-white"
      style={{ backgroundImage: wallpaper.fallbackGradient }}
    >
      <img
        src={wallpaper.src}
        alt=""
        aria-hidden="true"
        className="pointer-events-none fixed inset-0 h-full w-full scale-[1.03] object-cover opacity-80 blur-[2px] select-none"
        style={{ objectPosition: wallpaper.objectPosition }}
      />
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-0 bg-[radial-gradient(circle_at_center,rgba(8,10,14,0.45)_0%,rgba(6,8,12,0.82)_100%)]"
      />

      <main className="relative z-10 w-full max-w-[410px] overflow-hidden rounded-2xl border border-white/22 bg-neutral-950/50 shadow-[0_28px_84px_rgba(0,0,0,0.58),inset_0_1px_0_rgba(255,255,255,0.22)] backdrop-blur-2xl backdrop-saturate-150">
        <div className="flex items-start justify-between gap-3 border-b border-white/12 px-5 pt-5 pb-4">
          <div className="min-w-0">
            <div
              className="relative aspect-[1160/147] w-[148px] overflow-hidden drop-shadow-[0_2px_12px_rgba(0,0,0,0.55)]"
              aria-hidden="true"
            >
              <img
                src={LOGO_SRC}
                alt=""
                className="pointer-events-none absolute top-[-162.59%] left-[-36.21%] h-auto w-[172.41%] max-w-none select-none"
              />
            </div>
            <div className="mt-2 flex items-center gap-2">
              <span className="text-[11.5px] font-medium text-white/85">{t.subtitle}</span>
              <span className="truncate font-mono text-[10px] text-white/45">/aboutblank</span>
            </div>
          </div>

          <div
            role="group"
            aria-label="Language"
            className="flex shrink-0 items-center rounded-md border border-white/14 bg-white/[0.06] p-0.5 text-[10px]"
          >
            <button
              type="button"
              aria-pressed={lang === 'en'}
              onClick={() => handleLangChange('en')}
              className={`cursor-pointer rounded-[4px] px-2 py-0.5 font-medium transition-colors ${
                lang === 'en' ? 'bg-white/22 text-white' : 'text-white/60 hover:text-white'
              }`}
            >
              EN
            </button>
            <button
              type="button"
              aria-pressed={lang === 'ja'}
              onClick={() => handleLangChange('ja')}
              className={`cursor-pointer rounded-[4px] px-2 py-0.5 font-medium transition-colors ${
                lang === 'ja' ? 'bg-white/22 text-white' : 'text-white/60 hover:text-white'
              }`}
            >
              日本語
            </button>
          </div>
        </div>

        <div className="px-5 py-4.5">
          <div className="mb-4">
            <div className="mb-1.5 text-[9.5px] font-medium tracking-wider text-white/45 uppercase">
              {t.tabPreviewLabel}
            </div>
            <div className="overflow-hidden rounded-lg border border-white/12 bg-black/38 shadow-[inset_0_1px_0_rgba(255,255,255,0.08)]">
              <div className="flex h-7 items-end gap-1 border-b border-white/10 bg-white/[0.03] px-2 pt-1">
                <div className="flex h-full max-w-[200px] min-w-[132px] items-center gap-1.5 rounded-t-[5px] border border-b-0 border-white/14 bg-neutral-900/90 px-2 text-[10.5px] text-white/90">
                  {validPreviewFavicon && !faviconBroken ? (
                    <img
                      src={validPreviewFavicon}
                      alt=""
                      referrerPolicy="no-referrer"
                      onError={() => setFaviconBroken(true)}
                      className="h-3 w-3 shrink-0 rounded-[2px] object-contain"
                    />
                  ) : (
                    <Globe className="h-3 w-3 shrink-0 text-white/45" aria-hidden="true" />
                  )}
                  <span className="flex-1 truncate">{previewTitle}</span>
                  <X className="h-2.5 w-2.5 shrink-0 text-white/35" aria-hidden="true" />
                </div>
              </div>
              <div className="flex h-6.5 items-center gap-2 px-2.5 font-mono text-[10px] text-white/52">
                <span className="truncate">about:blank</span>
              </div>
            </div>
          </div>

          <p className="mb-4 text-[11.5px] leading-relaxed text-white/70">{t.description}</p>

          <button
            type="button"
            onClick={() => handleLaunch()}
            className="flex h-10 w-full cursor-pointer items-center justify-center gap-2 rounded-xl bg-white px-4 text-[12.5px] font-semibold text-neutral-950 shadow-[0_8px_24px_rgba(0,0,0,0.28)] transition-all hover:bg-white/92 active:scale-[0.99] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80"
          >
            <span>{t.launchButton}</span>
            <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
          </button>

          {statusMessage && (
            <div
              role="status"
              className={`mt-3 rounded-lg border px-3 py-2 text-[11px] leading-relaxed ${
                statusTone === 'error'
                  ? 'border-red-400/30 bg-red-500/12 text-red-100'
                  : 'border-emerald-400/30 bg-emerald-500/12 text-emerald-100'
              }`}
            >
              {statusMessage}
            </div>
          )}

          {isInPreviewFrame && (
            <p className="mt-3 text-[10.5px] leading-relaxed text-amber-200/80">
              {t.previewNote}
            </p>
          )}

          <div className="mt-4 border-t border-white/10 pt-3.5">
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                aria-expanded={showOptions}
                onClick={() => setShowOptions((prev) => !prev)}
                className="inline-flex cursor-pointer items-center gap-1 text-[11px] font-medium text-white/68 hover:text-white focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/70"
              >
                <span>{showOptions ? t.customizeClose : t.customizeOpen}</span>
                <ChevronDown
                  aria-hidden="true"
                  className={`h-3 w-3 transition-transform duration-150 ${
                    showOptions ? 'rotate-180' : ''
                  }`}
                />
              </button>
              <a
                href="/"
                className="inline-flex items-center gap-1 text-[11px] text-white/50 hover:text-white/90 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/70"
              >
                <span>{t.normalLink}</span>
                <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
              </a>
            </div>

            {showOptions && (
              <div className="mt-3.5 space-y-3 rounded-xl border border-white/10 bg-black/24 p-3.5">
                <div>
                  <div className="mb-1.5 flex items-center justify-between">
                    <label
                      htmlFor="ab-title"
                      className="text-[10.5px] font-medium text-white/75"
                    >
                      {t.titleLabel}
                    </label>
                  </div>
                  <input
                    id="ab-title"
                    type="text"
                    value={config.title}
                    onChange={(e) => updateConfig({ title: e.target.value })}
                    placeholder="New Tab"
                    className="h-8 w-full rounded-lg border border-white/12 bg-white/[0.06] px-2.5 text-[11.5px] text-white placeholder-white/35 outline-none focus:border-white/35 focus:bg-black/40"
                  />
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {TAB_PRESETS.map((preset) => {
                      const active =
                        config.title === preset.title &&
                        config.faviconUrl === preset.faviconUrl;
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          onClick={() =>
                            updateConfig({
                              title: preset.title,
                              faviconUrl: preset.faviconUrl,
                            })
                          }
                          className={`cursor-pointer rounded-md border px-2 py-0.5 text-[10px] transition-colors ${
                            active
                              ? 'border-white/35 bg-white/16 text-white'
                              : 'border-white/10 bg-white/[0.03] text-white/60 hover:border-white/25 hover:text-white'
                          }`}
                        >
                          {preset.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div>
                  <label
                    htmlFor="ab-favicon"
                    className="mb-1.5 block text-[10.5px] font-medium text-white/75"
                  >
                    {t.faviconLabel}
                  </label>
                  <input
                    id="ab-favicon"
                    type="url"
                    value={config.faviconUrl}
                    onChange={(e) => updateConfig({ faviconUrl: e.target.value })}
                    placeholder="https://www.google.com/favicon.ico"
                    className="h-8 w-full rounded-lg border border-white/12 bg-white/[0.06] px-2.5 font-mono text-[10.5px] text-white placeholder-white/30 outline-none focus:border-white/35 focus:bg-black/40"
                  />
                </div>

                <div>
                  <label
                    htmlFor="ab-redirect"
                    className="mb-1.5 block text-[10.5px] font-medium text-white/75"
                  >
                    {t.redirectLabel}
                  </label>
                  <input
                    id="ab-redirect"
                    type="url"
                    value={config.redirectUrl}
                    onChange={(e) => updateConfig({ redirectUrl: e.target.value })}
                    placeholder="https://www.google.com"
                    className="h-8 w-full rounded-lg border border-white/12 bg-white/[0.06] px-2.5 font-mono text-[10.5px] text-white placeholder-white/30 outline-none focus:border-white/35 focus:bg-black/40"
                  />
                  <p className="mt-1 text-[10px] leading-snug text-white/45">
                    {t.redirectHint}
                  </p>
                </div>

                <div className="flex items-center justify-between gap-3 border-t border-white/8 pt-2.5">
                  <label className="flex cursor-pointer items-center gap-2">
                    <input
                      type="checkbox"
                      checked={config.autoLaunch}
                      onChange={(e) => updateConfig({ autoLaunch: e.target.checked })}
                      className="h-3.5 w-3.5 rounded border-white/25 bg-black/40 accent-white"
                    />
                    <span className="text-[10.5px] leading-snug text-white/70">
                      {t.autoLaunchLabel}
                    </span>
                  </label>
                  <button
                    type="button"
                    onClick={handleReset}
                    className="inline-flex shrink-0 cursor-pointer items-center gap-1 text-[10px] text-white/48 hover:text-white"
                  >
                    <RotateCcw className="h-2.5 w-2.5" aria-hidden="true" />
                    <span>{t.reset}</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-white/10 bg-black/18 px-5 py-2.5 text-[10px] text-white/45">
          <span className="truncate">{t.footerNote}</span>
          <span className="shrink-0 font-mono text-white/38">{window.location.host}</span>
        </div>
      </main>
    </div>
  );
}
