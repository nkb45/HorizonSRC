import {
  AlertCircle,
  ArrowUpRight,
  ChevronLeft,
  ChevronRight,
  Globe,
  ImageOff,
  Play,
  RefreshCw,
  Search,
  Sparkles,
  Video,
} from 'lucide-react';
import { type FormEvent, useEffect, useMemo, useRef, useState } from 'react';
import { buildGetProxyAssetUrl } from '../core/bridgeTransport';
import type { EncryptPayloadFn } from '../core/headlessClient';
import {
  fetchSearxngResults,
  type SearchCategory,
  type SearchLang,
  type SearchResponse,
  type SearchResultItem,
} from '../core/searchClient';
import type { ProxyMode } from '../core/types';
import { buildSearchUrl, type ParsedSearchUrl } from '../core/urlUtils';

interface SearchResultsViewportProps {
  parsedSearch: ParsedSearchUrl;
  mode: ProxyMode;
  isActive: boolean;
  reloadKey: number;
  onSearchNavigate: (searchUrl: string) => void;
  onOpenUrl: (url: string, options?: { newTab?: boolean }) => void;
  onLoadingChange?: (isLoading: boolean) => void;
  encryptPayload?: EncryptPayloadFn;
  isProxyReady?: boolean;
  onGoHome?: () => void;
}

const LOGO_SRC = '/assets/aistudio/1000001548-Photoroom_54767667.png';

function getDomainInitial(host: string): string {
  const cleaned = host.replace(/^www\./i, '').trim();
  return (cleaned[0] || '?').toUpperCase();
}

function formatPublishedDate(raw: string | null): string | null {
  if (!raw) return null;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    return raw.length > 24 ? null : raw;
  }
  return parsed.toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

function isSafeHttpUrl(raw: string | null | undefined): raw is string {
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function ProxiedSearchImage({
  candidates,
  proxiedMap,
  alt,
  className,
  fallback,
}: {
  candidates: Array<string | null | undefined>;
  proxiedMap: Record<string, string>;
  alt: string;
  className: string;
  fallback: React.ReactNode;
}) {
  const uniqueSources = useMemo(
    () =>
      Array.from(
        new Set(
          candidates
            .filter((u): u is string => isSafeHttpUrl(u))
            .map((u) => proxiedMap[u])
            .filter((p): p is string => Boolean(p))
        )
      ),
    [candidates, proxiedMap]
  );

  const [attempt, setAttempt] = useState(0);
  const sourcesKey = uniqueSources.join('\0');

  useEffect(() => {
    setAttempt(0);
  }, [sourcesKey]);

  const currentSrc = uniqueSources[attempt];
  if (!currentSrc) {
    return <>{fallback}</>;
  }

  return (
    <img
      src={currentSrc}
      alt={alt}
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      className={className}
      onError={() => setAttempt((prev) => prev + 1)}
    />
  );
}

function ImageResultTile({
  item,
  proxiedMap,
  onOpenUrl,
}: {
  item: SearchResultItem;
  proxiedMap: Record<string, string>;
  onOpenUrl: (url: string, options?: { newTab?: boolean }) => void;
}) {
  return (
    <div className="group flex flex-col overflow-hidden rounded-lg border border-white/[0.10] bg-neutral-950/28 shadow-[inset_0_1px_0_rgba(255,255,255,0.06)] backdrop-blur-md transition-colors hover:border-white/[0.22] hover:bg-neutral-950/46">
      <button
        type="button"
        onClick={(e) => onOpenUrl(item.url, { newTab: e.metaKey || e.ctrlKey })}
        onAuxClick={(e) => {
          if (e.button === 1) {
            e.preventDefault();
            onOpenUrl(item.url, { newTab: true });
          }
        }}
        className="relative aspect-[4/3] w-full cursor-pointer overflow-hidden bg-white/[0.05] text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-white/70"
      >
        <ProxiedSearchImage
          candidates={[item.thumbnailSrc, item.imgSrc]}
          proxiedMap={proxiedMap}
          alt={item.title}
          className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
          fallback={
            <div className="flex h-full w-full flex-col items-center justify-center gap-1.5 px-3 text-center text-white/45">
              <ImageOff className="h-5 w-5 opacity-70" aria-hidden="true" />
              <span className="line-clamp-2 text-[10px] leading-tight text-white/50">
                Preview unavailable
              </span>
            </div>
          }
        />
        {item.resolution && (
          <span className="pointer-events-none absolute right-1.5 bottom-1.5 rounded bg-black/70 px-1.5 py-0.5 font-mono text-[9.5px] text-white/90 backdrop-blur-sm">
            {item.resolution}
          </span>
        )}
      </button>

      <div className="flex items-start justify-between gap-1.5 px-2.5 py-2">
        <button
          type="button"
          onClick={(e) => onOpenUrl(item.url, { newTab: e.metaKey || e.ctrlKey })}
          onAuxClick={(e) => {
            if (e.button === 1) {
              e.preventDefault();
              onOpenUrl(item.url, { newTab: true });
            }
          }}
          className="min-w-0 flex-1 cursor-pointer text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60"
        >
          <p className="line-clamp-2 text-[11.5px] leading-snug font-medium text-white/90 group-hover:text-white">
            {item.title}
          </p>
          <p className="mt-0.5 truncate font-mono text-[10px] text-white/52">
            {item.displayHost}
          </p>
        </button>

        <button
          type="button"
          onClick={() => onOpenUrl(item.url, { newTab: true })}
          title="Open in new tab"
          aria-label={`Open in new tab: ${item.title}`}
          className="mt-0.5 flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center text-white/50 opacity-75 transition-all hover:text-white focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60 sm:opacity-0 sm:group-focus-within:opacity-100 sm:group-hover:opacity-100"
        >
          <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

function VideoResultCard({
  item,
  proxiedMap,
  onOpenUrl,
}: {
  item: SearchResultItem;
  proxiedMap: Record<string, string>;
  onOpenUrl: (url: string, options?: { newTab?: boolean }) => void;
}) {
  const formattedDate = formatPublishedDate(item.publishedDate);
  const metaParts: string[] = [item.displayHost];
  if (item.author && item.author.toLowerCase() !== item.displayHost.toLowerCase()) {
    metaParts.push(item.author);
  }
  if (item.engines.length > 0) {
    metaParts.push(item.engines.join(', '));
  }

  return (
    <li className="group flex flex-col gap-3 rounded-lg border border-white/[0.08] bg-neutral-950/24 p-3 shadow-[inset_0_1px_0_rgba(255,255,255,0.06)] backdrop-blur-md transition-colors hover:border-white/[0.18] hover:bg-neutral-950/42 sm:flex-row sm:items-start">
      <button
        type="button"
        onClick={(e) => onOpenUrl(item.url, { newTab: e.metaKey || e.ctrlKey })}
        onAuxClick={(e) => {
          if (e.button === 1) {
            e.preventDefault();
            onOpenUrl(item.url, { newTab: true });
          }
        }}
        className="relative aspect-video w-full shrink-0 cursor-pointer overflow-hidden rounded-md bg-white/[0.06] sm:w-48 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/70"
      >
        <ProxiedSearchImage
          candidates={[item.thumbnailSrc, item.imgSrc]}
          proxiedMap={proxiedMap}
          alt={item.title}
          className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
          fallback={
            <div className="flex h-full w-full flex-col items-center justify-center gap-1 text-white/45">
              <Video className="h-5 w-5 opacity-70" aria-hidden="true" />
              <span className="text-[10px] text-white/50">No thumbnail</span>
            </div>
          }
        />

        <span
          className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/0 transition-colors group-hover:bg-black/28"
          aria-hidden="true"
        >
          <span className="flex h-8 w-8 items-center justify-center rounded-full bg-black/55 text-white/90 opacity-0 backdrop-blur-sm transition-opacity group-hover:opacity-100">
            <Play className="ml-0.5 h-3.5 w-3.5 fill-current" aria-hidden="true" />
          </span>
        </span>

        {item.duration && (
          <span className="pointer-events-none absolute right-1.5 bottom-1.5 rounded bg-black/78 px-1.5 py-0.5 font-mono text-[10px] font-medium text-white backdrop-blur-sm">
            {item.duration}
          </span>
        )}
      </button>

      <div className="flex min-w-0 flex-1 items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <button
            type="button"
            onClick={(e) => onOpenUrl(item.url, { newTab: e.metaKey || e.ctrlKey })}
            onAuxClick={(e) => {
              if (e.button === 1) {
                e.preventDefault();
                onOpenUrl(item.url, { newTab: true });
              }
            }}
            className="w-full cursor-pointer text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60"
          >
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10.5px] text-white/62">
              <span
                className="flex h-4 w-4 shrink-0 items-center justify-center rounded-sm border border-white/[0.16] bg-white/[0.10] font-mono text-[9px] font-medium text-white/85"
                aria-hidden="true"
              >
                {getDomainInitial(item.displayHost)}
              </span>
              <span className="truncate font-mono text-white/78">
                {metaParts.join(' · ')}
              </span>
            </div>

            <h3 className="mt-1.5 line-clamp-2 text-[14.5px] leading-snug font-medium text-sky-100 [text-shadow:0_1px_8px_rgba(0,0,0,0.65)] transition-colors group-hover:text-white group-hover:underline group-hover:decoration-white/45 group-hover:underline-offset-4">
              {item.title}
            </h3>
          </button>

          {item.snippet && (
            <p className="mt-1.5 line-clamp-2 text-[12px] leading-relaxed text-white/78">
              {item.snippet}
            </p>
          )}

          {formattedDate && (
            <p className="mt-1.5 font-mono text-[10px] text-white/50">
              {formattedDate}
            </p>
          )}
        </div>

        <button
          type="button"
          onClick={() => onOpenUrl(item.url, { newTab: true })}
          title="Open in new tab"
          aria-label={`Open in new tab: ${item.title}`}
          className="mt-1 flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center text-white/55 opacity-75 transition-all hover:text-white focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60 sm:opacity-0 sm:group-focus-within:opacity-100 sm:group-hover:opacity-100"
        >
          <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>
    </li>
  );
}

export function SearchResultsViewport({
  parsedSearch,
  isActive,
  reloadKey,
  onSearchNavigate,
  onOpenUrl,
  onLoadingChange,
  encryptPayload,
  isProxyReady = false,
  onGoHome,
}: SearchResultsViewportProps) {
  const [draftQuery, setDraftQuery] = useState(parsedSearch.query);
  const [data, setData] = useState<SearchResponse | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [localRetry, setLocalRetry] = useState(0);
  const [proxiedMediaMap, setProxiedMediaMap] = useState<Record<string, string>>({});
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const onLoadingChangeRef = useRef(onLoadingChange);
  onLoadingChangeRef.current = onLoadingChange;
  const encryptPayloadRef = useRef(encryptPayload);
  encryptPayloadRef.current = encryptPayload;

  const { query, page, category, lang } = parsedSearch;

  useEffect(() => {
    setDraftQuery(query);
  }, [query]);

  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;

    setIsLoading(true);
    setError(null);
    setProxiedMediaMap({});
    onLoadingChangeRef.current?.(true);

    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0;
    }

    fetchSearxngResults({ query, page, category, lang }, controller.signal)
      .then((res) => {
        if (cancelled) return;
        setData(res);
        setIsLoading(false);
        onLoadingChangeRef.current?.(false);
      })
      .catch(() => {
        if (cancelled || controller.signal.aborted) return;
        setData(null);
        setError('failed');
        setIsLoading(false);
        onLoadingChangeRef.current?.(false);
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [category, lang, localRetry, page, query, reloadKey]);

  // Encrypt all image and video thumbnail URLs for strict /proxy/asset routing (never load external URLs directly)
  useEffect(() => {
    if (!data || (category !== 'images' && category !== 'videos')) {
      setProxiedMediaMap({});
      return;
    }
    const encryptFn = encryptPayloadRef.current;
    if (!isProxyReady || !encryptFn) {
      return;
    }

    const mediaUrls = Array.from(
      new Set(
        data.results
          .flatMap((item) => [item.thumbnailSrc, item.imgSrc])
          .filter((u): u is string => isSafeHttpUrl(u))
      )
    );
    if (mediaUrls.length === 0) {
      setProxiedMediaMap({});
      return;
    }

    let cancelled = false;
    void (async () => {
      const nextMap: Record<string, string> = {};
      await Promise.all(
        mediaUrls.map(async (rawUrl) => {
          try {
            const encrypted = await encryptFn(rawUrl);
            if (encrypted) {
              nextMap[rawUrl] = buildGetProxyAssetUrl(encrypted.sessionId, encrypted.token);
            }
          } catch {
            // Skip failed encryption — UI renders safe fallback placeholder
          }
        })
      );
      if (!cancelled) {
        setProxiedMediaMap(nextMap);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [category, data, isProxyReady]);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const nextQ = draftQuery.trim();
    if (!nextQ) return;
    if (nextQ === query && page === 1) {
      setLocalRetry((n) => n + 1);
      return;
    }
    onSearchNavigate(buildSearchUrl(nextQ, { category, lang, page: 1 }));
  };

  const handleCategoryChange = (nextCategory: SearchCategory) => {
    if (nextCategory === category) return;
    onSearchNavigate(buildSearchUrl(query, { category: nextCategory, lang, page: 1 }));
  };

  const handleLangChange = (nextLang: SearchLang) => {
    if (nextLang === lang) return;
    onSearchNavigate(buildSearchUrl(query, { category, lang: nextLang, page: 1 }));
  };

  const handlePageChange = (nextPage: number) => {
    if (nextPage < 1 || nextPage === page) return;
    onSearchNavigate(buildSearchUrl(query, { category, lang, page: nextPage }));
  };

  return (
    <div
      ref={scrollContainerRef}
      className={`h-full w-full flex-1 overflow-y-auto bg-neutral-950/38 text-white backdrop-blur-xl backdrop-saturate-150 ${
        isActive ? 'block' : 'hidden'
      }`}
    >
      <div className="mx-auto flex w-full max-w-[980px] flex-col px-4 pt-5 pb-16 sm:px-7">
        <div className="border-b border-white/[0.14] pb-3.5">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:gap-4">
            <button
              type="button"
              onClick={onGoHome}
              aria-label="Return to home"
              className="relative aspect-[1160/147] w-[148px] shrink-0 cursor-pointer overflow-hidden self-start drop-shadow-[0_2px_14px_rgba(0,0,0,0.65)] transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/70 sm:self-center"
            >
              <img
                src={LOGO_SRC}
                alt="HorizonSRC"
                className="pointer-events-none absolute top-[-162.59%] left-[-36.21%] h-auto w-[172.41%] max-w-none select-none"
              />
            </button>

            <form
              onSubmit={handleSubmit}
              className="flex h-9 w-full min-w-0 flex-1 items-center gap-2 rounded-lg border border-white/[0.20] bg-neutral-950/36 px-3 shadow-[0_8px_28px_rgba(0,0,0,0.28),inset_0_1px_0_rgba(255,255,255,0.16)] backdrop-blur-md transition-colors focus-within:border-white/42 focus-within:bg-neutral-950/52"
            >
              <Search className="h-3.5 w-3.5 shrink-0 text-white/55" aria-hidden="true" />
              <label htmlFor="horizon-search-query" className="sr-only">
                Search
              </label>
              <input
                id="horizon-search-query"
                type="text"
                value={draftQuery}
                onChange={(e) => setDraftQuery(e.target.value)}
                placeholder="Search..."
                autoComplete="off"
                spellCheck={false}
                className="h-full min-w-0 flex-1 bg-transparent text-[13px] text-white placeholder:text-white/48 focus:outline-none"
              />
            </form>
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-3.5 text-[11px]">
            <div role="tablist" aria-label="Search category" className="flex items-center gap-3">
              {(
                [
                  { id: 'general', label: 'Web' },
                  { id: 'news', label: 'News' },
                  { id: 'images', label: 'Images' },
                  { id: 'videos', label: 'Videos' },
                ] as const
              ).map((item) => {
                const active = category === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => handleCategoryChange(item.id)}
                    className={`cursor-pointer border-b pb-1 [text-shadow:0_1px_6px_rgba(0,0,0,0.75)] transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60 ${
                      active
                        ? 'border-white font-medium text-white'
                        : 'border-transparent text-white/62 hover:text-white/95'
                    }`}
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>

            <span className="h-3 w-px bg-white/[0.18]" aria-hidden="true" />

            <div role="group" aria-label="Result language" className="flex items-center gap-2.5">
              {(
                [
                  { id: 'auto', label: 'All' },
                  { id: 'en', label: 'EN' },
                  { id: 'ja', label: 'JA' },
                ] as const
              ).map((item) => {
                const active = lang === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => handleLangChange(item.id)}
                    className={`cursor-pointer pb-1 [text-shadow:0_1px_6px_rgba(0,0,0,0.75)] transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60 ${
                      active
                        ? 'font-medium text-white underline decoration-white/70 underline-offset-4'
                        : 'text-white/55 hover:text-white/90'
                    }`}
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {isLoading && category === 'images' && (
          <div
            className="mt-5 grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4"
            aria-busy="true"
            aria-label="Loading image results"
          >
            {[0, 1, 2, 3, 4, 5, 6, 7].map((idx) => (
              <div
                key={idx}
                className="overflow-hidden rounded-lg border border-white/[0.10] bg-neutral-950/24 backdrop-blur-md"
              >
                <div className="aspect-[4/3] w-full animate-pulse bg-white/[0.10]" />
                <div className="space-y-1.5 p-2.5">
                  <div className="h-3 w-4/5 animate-pulse rounded bg-white/[0.14]" />
                  <div className="h-2.5 w-1/2 animate-pulse rounded bg-white/[0.08]" />
                </div>
              </div>
            ))}
          </div>
        )}

        {isLoading && category === 'videos' && (
          <div className="mt-5 flex flex-col gap-2.5" aria-busy="true" aria-label="Loading video results">
            {[0, 1, 2, 3, 4].map((idx) => (
              <div
                key={idx}
                className="flex flex-col gap-3 rounded-lg border border-white/[0.10] bg-neutral-950/24 p-3 backdrop-blur-md sm:flex-row"
              >
                <div className="aspect-video w-full shrink-0 animate-pulse rounded-md bg-white/[0.10] sm:w-48" />
                <div className="flex-1 space-y-2 py-0.5">
                  <div className="h-3 w-36 animate-pulse rounded bg-white/[0.12]" />
                  <div className="h-4 w-3/4 animate-pulse rounded bg-white/[0.16]" />
                  <div className="h-3 w-full animate-pulse rounded bg-white/[0.08]" />
                </div>
              </div>
            ))}
          </div>
        )}

        {isLoading && category !== 'images' && category !== 'videos' && (
          <div className="mt-5 flex flex-col gap-3" aria-busy="true" aria-label="Loading search results">
            {[0, 1, 2, 3, 4].map((idx) => (
              <div
                key={idx}
                className="rounded-lg border border-white/[0.10] bg-neutral-950/24 px-4 py-3.5 backdrop-blur-md"
              >
                <div className="h-3 w-44 animate-pulse rounded bg-white/[0.12]" />
                <div className="mt-2.5 h-4 w-3/4 animate-pulse rounded bg-white/[0.16]" />
                <div className="mt-2 h-3 w-full animate-pulse rounded bg-white/[0.08]" />
                <div className="mt-1.5 h-3 w-2/3 animate-pulse rounded bg-white/[0.08]" />
              </div>
            ))}
          </div>
        )}

        {!isLoading && error !== null && (
          <div
            role="alert"
            className="mt-6 flex flex-col items-start gap-3 rounded-lg border border-red-400/28 bg-neutral-950/48 p-4 text-xs text-red-100 backdrop-blur-md"
          >
            <div className="flex items-start gap-2.5">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-300" aria-hidden="true" />
              <div className="space-y-1">
                <p className="font-medium text-red-100">Unable to load results</p>
                <p className="text-white/75">Search is temporarily unavailable. Please try again.</p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setLocalRetry((n) => n + 1)}
              className="flex cursor-pointer items-center gap-1.5 rounded-md border border-white/[0.18] bg-white/[0.10] px-3 py-1.5 text-[11px] font-medium text-white hover:bg-white/[0.18] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/70"
            >
              <RefreshCw className="h-3 w-3" aria-hidden="true" />
              <span>Retry</span>
            </button>
          </div>
        )}

        {!isLoading && error === null && data && (
          <>
            {data.answers.length > 0 && category !== 'images' && category !== 'videos' && (
              <div className="mt-5 rounded-lg border border-white/[0.16] bg-neutral-950/32 px-4 py-3 backdrop-blur-md">
                <div className="flex items-center gap-1.5 text-[10px] font-medium tracking-wide text-white/62 uppercase">
                  <Sparkles className="h-3 w-3" aria-hidden="true" />
                  <span>Answer</span>
                </div>
                <div className="mt-1.5 space-y-1.5 text-[13px] leading-relaxed text-white/95">
                  {data.answers.map((ans, idx) => (
                    <p key={idx}>{ans}</p>
                  ))}
                </div>
              </div>
            )}

            {data.infobox && category !== 'images' && category !== 'videos' && (
              <div className="mt-4 rounded-lg border border-white/[0.16] bg-neutral-950/32 px-4 py-3.5 backdrop-blur-md">
                <div className="flex items-start justify-between gap-3">
                  <h2 className="text-[14px] font-semibold text-white">{data.infobox.title}</h2>
                  {data.infobox.url && (
                    <button
                      type="button"
                      onClick={() => onOpenUrl(data.infobox!.url!)}
                      aria-label={`Open ${data.infobox.title}`}
                      className="flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded text-white/70 transition-colors hover:text-white focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60"
                    >
                      <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  )}
                </div>
                {data.infobox.content && (
                  <p className="mt-1.5 text-[12px] leading-relaxed text-white/78">
                    {data.infobox.content}
                  </p>
                )}
              </div>
            )}

            {data.results.length === 0 ? (
              <div className="mt-10 flex flex-col items-center gap-2 text-center text-white/75 [text-shadow:0_1px_8px_rgba(0,0,0,0.75)]">
                <Globe className="h-6 w-6 opacity-60" aria-hidden="true" />
                <p className="text-[13px]">No results found for &ldquo;{query}&rdquo;.</p>
                <p className="text-[11px] text-white/55">
                  Try different keywords or switch the result language.
                </p>
              </div>
            ) : category === 'images' ? (
              <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4">
                {data.results.map((item) => (
                  <ImageResultTile
                    key={`${item.url}-${item.imgSrc || item.thumbnailSrc || ''}`}
                    item={item}
                    proxiedMap={proxiedMediaMap}
                    onOpenUrl={onOpenUrl}
                  />
                ))}
              </div>
            ) : category === 'videos' ? (
              <ul className="mt-4 flex flex-col gap-2.5">
                {data.results.map((item) => (
                  <VideoResultCard
                    key={item.url}
                    item={item}
                    proxiedMap={proxiedMediaMap}
                    onOpenUrl={onOpenUrl}
                  />
                ))}
              </ul>
            ) : (
              <ul className="mt-4 flex flex-col gap-2">
                {data.results.map((item) => {
                  const formattedDate = formatPublishedDate(item.publishedDate);
                  return (
                    <li
                      key={item.url}
                      className="group rounded-lg border border-white/[0.08] bg-neutral-950/24 px-4 py-3 shadow-[inset_0_1px_0_rgba(255,255,255,0.06)] backdrop-blur-md transition-colors hover:border-white/[0.18] hover:bg-neutral-950/42"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <button
                          type="button"
                          onClick={(e) =>
                            onOpenUrl(item.url, { newTab: e.metaKey || e.ctrlKey })
                          }
                          onAuxClick={(e) => {
                            if (e.button === 1) {
                              e.preventDefault();
                              onOpenUrl(item.url, { newTab: true });
                            }
                          }}
                          className="min-w-0 flex-1 cursor-pointer text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60"
                        >
                          <div className="flex items-center gap-2 text-[11px] text-white/62">
                            <span
                              className="flex h-4 w-4 shrink-0 items-center justify-center rounded-sm border border-white/[0.16] bg-white/[0.10] font-mono text-[9px] font-medium text-white/85"
                              aria-hidden="true"
                            >
                              {getDomainInitial(item.displayHost)}
                            </span>
                            <span className="truncate font-mono text-[10.5px] text-white/80">
                              {item.displayHost}
                            </span>
                            {item.displayPath && (
                              <span className="truncate font-mono text-[10px] text-white/48">
                                {item.displayPath}
                              </span>
                            )}
                          </div>

                          <h3 className="mt-1.5 text-[15px] leading-snug font-medium text-sky-100 [text-shadow:0_1px_8px_rgba(0,0,0,0.65)] transition-colors group-hover:text-white group-hover:underline group-hover:decoration-white/45 group-hover:underline-offset-4">
                            {item.title}
                          </h3>
                        </button>

                        <button
                          type="button"
                          onClick={() => onOpenUrl(item.url, { newTab: true })}
                          title="Open in new tab"
                          aria-label={`Open in new tab: ${item.title}`}
                          className="mt-4 flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center text-white/55 opacity-75 transition-all hover:text-white focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60 sm:opacity-0 sm:group-focus-within:opacity-100 sm:group-hover:opacity-100"
                        >
                          <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      </div>

                      {item.snippet && (
                        <p className="mt-1.5 line-clamp-3 text-[12.5px] leading-relaxed text-white/80">
                          {item.snippet}
                        </p>
                      )}

                      {formattedDate && (
                        <p className="mt-1.5 font-mono text-[10px] text-white/50">
                          {formattedDate}
                        </p>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}

            {data.suggestions.length > 0 && (
              <div className="mt-6 border-t border-white/[0.12] pt-4">
                <p className="text-[11px] font-medium text-white/65 [text-shadow:0_1px_6px_rgba(0,0,0,0.7)]">
                  Related
                </p>
                <div className="mt-2.5 flex flex-wrap gap-2">
                  {data.suggestions.map((suggestion) => (
                    <button
                      key={suggestion}
                      type="button"
                      onClick={() =>
                        onSearchNavigate(buildSearchUrl(suggestion, { category, lang, page: 1 }))
                      }
                      className="flex cursor-pointer items-center gap-1.5 rounded-md border border-white/[0.14] bg-neutral-950/32 px-2.5 py-1 text-[11.5px] text-white/88 backdrop-blur-md transition-colors hover:border-white/[0.28] hover:bg-neutral-950/50 hover:text-white"
                    >
                      <Search className="h-3 w-3 text-white/55" aria-hidden="true" />
                      <span>{suggestion}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="mt-8 flex items-center justify-between border-t border-white/[0.12] pt-4 text-[11.5px]">
              <button
                type="button"
                disabled={page <= 1}
                onClick={() => handlePageChange(page - 1)}
                className="flex cursor-pointer items-center gap-1 rounded-md border border-white/[0.16] bg-neutral-950/32 px-3 py-1.5 text-white/90 backdrop-blur-md hover:bg-neutral-950/52 disabled:cursor-not-allowed disabled:opacity-35"
              >
                <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Previous</span>
              </button>
              <span className="font-mono text-[11px] text-white/70 [text-shadow:0_1px_6px_rgba(0,0,0,0.7)]">
                Page {page}
              </span>
              <button
                type="button"
                disabled={!data.hasMore}
                onClick={() => handlePageChange(page + 1)}
                className="flex cursor-pointer items-center gap-1 rounded-md border border-white/[0.16] bg-neutral-950/32 px-3 py-1.5 text-white/90 backdrop-blur-md hover:bg-neutral-950/52 disabled:cursor-not-allowed disabled:opacity-35"
              >
                <span>Next</span>
                <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
