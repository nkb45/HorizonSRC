export type UiLang = 'en' | 'ja';

const UI_LANG_STORAGE_KEY = 'horizonsrc.ui.lang';

export function loadSavedUiLang(): UiLang {
  try {
    const saved = window.localStorage.getItem(UI_LANG_STORAGE_KEY);
    if (saved === 'en' || saved === 'ja') return saved;
  } catch {
    // Ignore storage access errors.
  }
  return 'en';
}

export function saveUiLang(lang: UiLang): void {
  try {
    window.localStorage.setItem(UI_LANG_STORAGE_KEY, lang);
  } catch {
    // Ignore storage access errors.
  }
}
