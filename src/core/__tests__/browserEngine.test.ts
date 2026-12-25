import assert from 'node:assert/strict';
import test from 'node:test';
import { createEmptyTab, tabsReducer } from '../browserEngine.ts';
import {
  buildSearchUrl,
  normalizeAndValidateClientUrl,
  parseSearchUrl,
  resolveInputToUrlOrSearch,
} from '../urlUtils.ts';

test('normalizeAndValidateClientUrl normalizes domains and blocks unsafe protocols/local hosts', () => {
  const ok1 = normalizeAndValidateClientUrl('example.com/test');
  assert.equal(ok1.ok, true);
  if (ok1.ok) {
    assert.equal(ok1.normalizedUrl, 'https://example.com/test');
  }

  const badJs = normalizeAndValidateClientUrl('javascript:alert(1)');
  assert.equal(badJs.ok, false);

  const badLocal = normalizeAndValidateClientUrl('http://localhost:3000');
  assert.equal(badLocal.ok, false);

  const badMeta = normalizeAndValidateClientUrl('http://169.254.169.254/latest/meta-data');
  assert.equal(badMeta.ok, false);
});

test('tabsReducer manages tab creation, navigation stack, back/forward state, and closing', () => {
  let state = {
    tabs: [createEmptyTab('t1')],
    activeTabId: 't1',
  };

  state = tabsReducer(state, {
    type: 'START_NAVIGATION',
    id: 't1',
    targetUrl: 'https://example.com/',
    proxySrc: '/proxy?u=1',
    pushHistory: true,
  });
  state = tabsReducer(state, {
    type: 'PAGE_LOADED_META',
    id: 't1',
    title: 'Example Domain',
    displayUrl: 'https://example.com/',
  });

  state = tabsReducer(state, {
    type: 'START_NAVIGATION',
    id: 't1',
    targetUrl: 'https://iana.org/',
    proxySrc: '/proxy?u=2',
    pushHistory: true,
  });

  assert.equal(state.tabs[0].historyStack.length, 2);
  assert.equal(state.tabs[0].historyIndex, 1);

  state = tabsReducer(state, { type: 'CREATE_TAB', id: 't2', title: 'Second' });
  assert.equal(state.tabs.length, 2);
  assert.equal(state.activeTabId, 't2');

  state = tabsReducer(state, { type: 'CLOSE_TAB', id: 't2', fallbackId: 't3' });
  assert.equal(state.tabs.length, 1);
  assert.equal(state.activeTabId, 't1');
});

test('tabsReducer supports unified proxy mode switching, URL display updates, and home reset', () => {
  let state = {
    tabs: [createEmptyTab('t1')],
    activeTabId: 't1',
  };

  state = tabsReducer(state, {
    type: 'START_NAVIGATION',
    id: 't1',
    targetUrl: 'https://example.com/',
    proxySrc: '/proxy?u=1',
    proxyMode: 'html',
    pushHistory: true,
  });
  assert.equal(state.tabs[0].proxyMode, 'html');
  assert.equal(state.tabs[0].isLoading, true);

  state = tabsReducer(state, { type: 'CLEAR_TAB_LOADING', id: 't1' });
  assert.equal(state.tabs[0].isLoading, false);

  state = tabsReducer(state, {
    type: 'START_NAVIGATION',
    id: 't1',
    targetUrl: 'https://example.com/',
    proxySrc: '/browser/view?t=2',
    proxyMode: 'browser',
    pushHistory: false,
  });
  assert.equal(state.tabs[0].proxyMode, 'browser');
  assert.equal(state.tabs[0].historyStack.length, 1);

  state = tabsReducer(state, {
    type: 'SET_TAB_URL_DISPLAY',
    id: 't1',
    displayUrl: 'https://example.com/about',
  });
  assert.equal(state.tabs[0].currentUrl, 'https://example.com/about');
  assert.equal(state.tabs[0].urlInput, 'https://example.com/about');

  state = tabsReducer(state, { type: 'SET_TAB_ERROR', id: 't1', error: 'Blocked' });
  assert.equal(state.tabs[0].error, 'Blocked');
  state = tabsReducer(state, { type: 'CLEAR_TAB_ERROR', id: 't1' });
  assert.equal(state.tabs[0].error, null);

  state = tabsReducer(state, { type: 'RESET_TAB_HOME', id: 't1' });
  assert.equal(state.tabs[0].proxySrc, '');
  assert.equal(state.tabs[0].currentUrl, '');
  assert.equal(state.tabs[0].title, 'New Tab');
  assert.equal(state.tabs[0].proxyMode, undefined);
});

test('resolveInputToUrlOrSearch routes non-URLs to internal SearXNG search URLs while keeping URLs and blocks intact', () => {
  const domain = resolveInputToUrlOrSearch('example.com/path');
  assert.deepEqual(domain, { ok: true, normalizedUrl: 'https://example.com/path' });

  const fullUrl = resolveInputToUrlOrSearch('http://info.cern.ch/');
  assert.deepEqual(fullUrl, { ok: true, normalizedUrl: 'http://info.cern.ch/' });

  const singleWord = resolveInputToUrlOrSearch('weather');
  assert.deepEqual(singleWord, {
    ok: true,
    normalizedUrl: buildSearchUrl('weather'),
    isSearch: true,
    query: 'weather',
  });

  const multiWord = resolveInputToUrlOrSearch('東京 天気');
  assert.deepEqual(multiWord, {
    ok: true,
    normalizedUrl: buildSearchUrl('東京 天気'),
    isSearch: true,
    query: '東京 天気',
  });
  assert.deepEqual(parseSearchUrl(multiWord.ok ? multiWord.normalizedUrl : ''), {
    query: '東京 天気',
    page: 1,
    category: 'general',
    lang: 'auto',
  });

  const page2News = buildSearchUrl('AI', { page: 2, category: 'news', lang: 'en' });
  assert.deepEqual(parseSearchUrl(page2News), {
    query: 'AI',
    page: 2,
    category: 'news',
    lang: 'en',
  });

  const imagesUrl = buildSearchUrl('tokyo tower', { category: 'images', lang: 'ja' });
  assert.deepEqual(parseSearchUrl(imagesUrl), {
    query: 'tokyo tower',
    page: 1,
    category: 'images',
    lang: 'ja',
  });

  const videosUrl = buildSearchUrl('nature 4k', { page: 3, category: 'videos' });
  assert.deepEqual(parseSearchUrl(videosUrl), {
    query: 'nature 4k',
    page: 3,
    category: 'videos',
    lang: 'auto',
  });

  const badJs = resolveInputToUrlOrSearch('javascript:alert(1)');
  assert.equal(badJs.ok, false);

  const badLocal = resolveInputToUrlOrSearch('localhost:3000');
  assert.equal(badLocal.ok, false);

  const badLocalUrl = resolveInputToUrlOrSearch('http://127.0.0.1/');
  assert.equal(badLocalUrl.ok, false);
});
