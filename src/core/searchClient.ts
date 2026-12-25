export type SearchCategory = 'general' | 'news' | 'images' | 'videos';
export type SearchLang = 'auto' | 'ja' | 'en';

export interface SearchResultItem {
  title: string;
  url: string;
  displayHost: string;
  displayPath: string;
  snippet: string;
  engines: string[];
  publishedDate: string | null;
  imgSrc?: string | null;
  thumbnailSrc?: string | null;
  resolution?: string | null;
  duration?: string | null;
  author?: string | null;
}

export interface SearchInfobox {
  title: string;
  content: string;
  url: string | null;
}

export interface SearchResponse {
  ok: true;
  query: string;
  page: number;
  category: SearchCategory;
  lang: SearchLang;
  results: SearchResultItem[];
  suggestions: string[];
  answers: string[];
  infobox: SearchInfobox | null;
  hasMore: boolean;
  instance: string;
}

export async function fetchSearxngResults(
  params: {
    query: string;
    page: number;
    category: SearchCategory;
    lang: SearchLang;
  },
  signal?: AbortSignal
): Promise<SearchResponse> {
  const qs = new URLSearchParams({
    q: params.query,
    page: String(params.page),
    category: params.category,
    lang: params.lang,
  });

  const res = await fetch(`/api/search?${qs.toString()}`, {
    method: 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { Accept: 'application/json' },
    signal,
  });

  const body = (await res.json().catch(() => null)) as
    | (SearchResponse & { error?: string })
    | { ok: false; error?: string }
    | null;

  if (!res.ok || !body || body.ok !== true) {
    throw new Error(
      body && 'error' in body && typeof body.error === 'string' && body.error
        ? body.error
        : `Search failed (${res.status}).`
    );
  }

  return body;
}
