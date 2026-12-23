export const HOME_PROMPT_SAMPLES = [
  'example.com',
  'wikipedia.com',
  'ケーキの作り方',
  'github.com/trending',
  '天気予報 東京',
  'news.ycombinator.com',
] as const;

export type TypewriterPhase = 'typing' | 'pausing' | 'deleting' | 'waiting';

export interface TypewriterState {
  phraseIndex: number;
  charCount: number;
  phase: TypewriterPhase;
}

export const TYPEWRITER_TIMINGS = {
  typeCharMs: 82,
  pauseMs: 1850,
  deleteCharMs: 42,
  waitBetweenMs: 360,
} as const;

export function createInitialTypewriterState(phraseIndex = 0): TypewriterState {
  return {
    phraseIndex,
    charCount: 0,
    phase: 'typing',
  };
}

export function getVisiblePromptText(
  state: TypewriterState,
  phrases: readonly string[] = HOME_PROMPT_SAMPLES
): string {
  if (phrases.length === 0) return '';
  const safeIndex = ((state.phraseIndex % phrases.length) + phrases.length) % phrases.length;
  const chars = Array.from(phrases[safeIndex]);
  if (state.charCount <= 0) return '';
  return chars.slice(0, state.charCount).join('');
}

export function getTypewriterDelayMs(state: TypewriterState): number {
  switch (state.phase) {
    case 'typing':
      return TYPEWRITER_TIMINGS.typeCharMs;
    case 'pausing':
      return TYPEWRITER_TIMINGS.pauseMs;
    case 'deleting':
      return TYPEWRITER_TIMINGS.deleteCharMs;
    case 'waiting':
      return TYPEWRITER_TIMINGS.waitBetweenMs;
  }
}

export function stepTypewriter(
  state: TypewriterState,
  phrases: readonly string[] = HOME_PROMPT_SAMPLES
): TypewriterState {
  if (phrases.length === 0) return state;
  const safeIndex = ((state.phraseIndex % phrases.length) + phrases.length) % phrases.length;
  const phraseLen = Array.from(phrases[safeIndex]).length;

  if (state.phase === 'typing') {
    if (phraseLen === 0) {
      return { phraseIndex: safeIndex, charCount: 0, phase: 'pausing' };
    }
    const nextCount = Math.min(phraseLen, state.charCount + 1);
    return {
      phraseIndex: safeIndex,
      charCount: nextCount,
      phase: nextCount >= phraseLen ? 'pausing' : 'typing',
    };
  }

  if (state.phase === 'pausing') {
    if (phraseLen === 0) {
      return { phraseIndex: safeIndex, charCount: 0, phase: 'waiting' };
    }
    return {
      phraseIndex: safeIndex,
      charCount: phraseLen,
      phase: 'deleting',
    };
  }

  if (state.phase === 'deleting') {
    const nextCount = Math.max(0, state.charCount - 1);
    return {
      phraseIndex: safeIndex,
      charCount: nextCount,
      phase: nextCount <= 0 ? 'waiting' : 'deleting',
    };
  }

  // 'waiting' -> advance to next sample phrase
  return {
    phraseIndex: (safeIndex + 1) % phrases.length,
    charCount: 0,
    phase: 'typing',
  };
}
