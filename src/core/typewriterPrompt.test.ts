import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createInitialTypewriterState,
  getVisiblePromptText,
  HOME_PROMPT_SAMPLES,
  stepTypewriter,
} from './typewriterPrompt';

test('HOME_PROMPT_SAMPLES includes requested examples', () => {
  assert.ok(HOME_PROMPT_SAMPLES.includes('example.com'));
  assert.ok(HOME_PROMPT_SAMPLES.includes('wikipedia.com'));
  assert.ok(HOME_PROMPT_SAMPLES.includes('ケーキの作り方'));
});

test('typewriter types character by character, pauses, deletes from right, and loops cleanly', () => {
  const phrases = ['ab', 'ケーキ'];
  let state = createInitialTypewriterState(0);

  assert.equal(getVisiblePromptText(state, phrases), '');
  assert.equal(state.phase, 'typing');

  state = stepTypewriter(state, phrases);
  assert.equal(getVisiblePromptText(state, phrases), 'a');
  assert.equal(state.phase, 'typing');

  state = stepTypewriter(state, phrases);
  assert.equal(getVisiblePromptText(state, phrases), 'ab');
  assert.equal(state.phase, 'pausing');

  state = stepTypewriter(state, phrases);
  assert.equal(getVisiblePromptText(state, phrases), 'ab');
  assert.equal(state.phase, 'deleting');

  state = stepTypewriter(state, phrases);
  assert.equal(getVisiblePromptText(state, phrases), 'a');
  assert.equal(state.phase, 'deleting');

  state = stepTypewriter(state, phrases);
  assert.equal(getVisiblePromptText(state, phrases), '');
  assert.equal(state.phase, 'waiting');

  state = stepTypewriter(state, phrases);
  assert.equal(state.phraseIndex, 1);
  assert.equal(state.phase, 'typing');

  // Verify Japanese multi-character phrase slices cleanly one char at a time
  state = stepTypewriter(state, phrases);
  assert.equal(getVisiblePromptText(state, phrases), 'ケ');
  state = stepTypewriter(state, phrases);
  assert.equal(getVisiblePromptText(state, phrases), 'ケー');
  state = stepTypewriter(state, phrases);
  assert.equal(getVisiblePromptText(state, phrases), 'ケーキ');
  assert.equal(state.phase, 'pausing');

  state = stepTypewriter(state, phrases);
  assert.equal(state.phase, 'deleting');
  state = stepTypewriter(state, phrases);
  assert.equal(getVisiblePromptText(state, phrases), 'ケー');
  state = stepTypewriter(state, phrases);
  assert.equal(getVisiblePromptText(state, phrases), 'ケ');
  state = stepTypewriter(state, phrases);
  assert.equal(getVisiblePromptText(state, phrases), '');
  assert.equal(state.phase, 'waiting');

  // Loops back to index 0
  state = stepTypewriter(state, phrases);
  assert.equal(state.phraseIndex, 0);
  assert.equal(state.phase, 'typing');
});
