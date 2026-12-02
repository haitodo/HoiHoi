import { MAX_VIDEOS_PER_TAB } from '@shared/constants';
import { readTextLimited } from '@shared/response-utils';
import type { RawVideoCandidateGroup } from '@shared/types';

const API_BASE = 'https://mpnxcr.gofile.mov/app-api/flow/land-page';
const MEDIA_ORIGIN = 'https://vid.vidly.me';
const PAGE_SIZE = 20;
const SHORT_LINK = /^[a-z\d]{6}$/i;

interface VideoEntry {
  isFolder?: boolean;
  name?: string;
  length?: number | string;
  coverImage?: string;
  fileUrl?: string;
  m3u8Url?: string;
}

interface VideoDetails {
  rules?: { status?: string | number };
  info?: { netDiskInfo?: VideoEntry; extraInfo?: { externalLinks?: string } };
}

interface VideoListing {
  list?: (VideoEntry & { netDiskInfo?: VideoEntry })[];
  total?: number;
}

// Runs in the tab. Trust the listing API only when the page used it and rendered its content view.
function detectListingDomain(
  pageUrl: string, shortLink: string, detailsEndpoint: string,
): string | undefined | Promise<string | undefined> {
  const contentSelector = 'main.landing-content .landing-panel';
  const statusSelector = 'main.status-page';
  const hostname = location.hostname;
  const findDomain = (entries: PerformanceEntry[]): string | undefined => {
    for (const entry of entries) {
      if (!entry.name.startsWith(`${detailsEndpoint}?`)) continue;
      const { initiatorType } = entry as PerformanceResourceTiming;
      if (initiatorType !== 'fetch' && initiatorType !== 'xmlhttprequest') continue;

      const { searchParams } = new URL(entry.name);
      const domain = searchParams.get('domain');
      if (domain && (domain === hostname || (domain.includes('.') && hostname.endsWith(`.${domain}`))) &&
        searchParams.get('externalLinks') === shortLink && searchParams.get('forceRedirect') === '' &&
        !searchParams.has('password')) return domain;
    }
  };

  const checkView = (domain?: string): string | false | undefined => {
    if (location.href !== pageUrl || document.querySelector(statusSelector)) return false;
    if (domain && document.querySelector(contentSelector)) return domain;
    // Wait for a site that is still loading its app shell, without delaying scans of ordinary pages.
    if (!domain && document.readyState !== 'loading' &&
      !document.querySelector('script[type="module"][src^="/assets/"]')) return false;
  };

  let domain = findDomain(performance.getEntriesByType('resource'));
  const initial = checkView(domain);
  if (initial !== undefined) return initial || undefined;

  return new Promise<string | undefined>((resolve) => {
    const finish = (result?: string) => {
      mutationObserver.disconnect();
      resourceObserver.disconnect();
      document.removeEventListener('DOMContentLoaded', check);
      clearTimeout(timer);
      resolve(result);
    };
    const check = () => {
      const state = checkView(domain);
      if (state !== undefined) finish(state || undefined);
    };
    const mutationObserver = new MutationObserver(check);
    const resourceObserver = new PerformanceObserver((list) => {
      const found = findDomain(list.getEntries());
      if (!found) return;
      domain = found;
      check();
    });
    const timer = setTimeout(finish, 5_000);
    mutationObserver.observe(document, { childList: true, subtree: true });
    resourceObserver.observe({ type: 'resource', buffered: true });
    document.addEventListener('DOMContentLoaded', check, { once: true });
  });
}

async function getApiData<T>(
  path: string, domain: string, params: Record<string, string>, signal: AbortSignal,
): Promise<T | undefined> {
  const url = new URL(`${API_BASE}/${path}`);
  url.search = new URLSearchParams({ domain, ...params }).toString();
  const response = await fetch(url, { credentials: 'omit', redirect: 'error', cache: 'no-store', signal });
  if (!response.ok) return;
  const payload = JSON.parse(await readTextLimited(response, 256_000)) as {
    code?: number;
    data?: { data?: T } & T;
  };
  if (payload?.code === 0) return payload.data?.data ?? payload.data;
}

function getMediaUrl(value: unknown, extension: '.m3u8' | '.jpg'): string | undefined {
  if (typeof value !== 'string' || value.length > 2_048) return;
  try {
    const url = new URL(value);
    if (url.origin === MEDIA_ORIGIN && !url.username && !url.password && url.pathname.endsWith(extension)) {
      url.hash = '';
      return url.href;
    }
  } catch {
    // Ignore malformed URLs in API responses.
  }
}

export async function collectGofileLandingVideoGroups(tabId: number, pageUrl: string): Promise<RawVideoCandidateGroup[]> {
  const url = new URL(pageUrl);
  const shortLink = url.pathname.replace(/^\/|\/$/g, '');
  if (url.protocol !== 'https:' || url.port || url.username || url.password || !SHORT_LINK.test(shortLink)) return [];
  if (url.searchParams.has('link') ||
    url.searchParams.has('externalLinks') || url.searchParams.get('mock') === '1') return [];

  const [frame] = await chrome.scripting.executeScript({
    target: { tabId }, func: detectListingDomain, args: [pageUrl, shortLink, `${API_BASE}/getInfo`], injectImmediately: true,
  });
  const domain = frame?.result;
  if (!domain) return [];

  const signal = AbortSignal.timeout(8_000);
  const details = await getApiData<VideoDetails>('getInfo', domain, { externalLinks: shortLink, forceRedirect: '' }, signal);
  if (String(details?.rules?.status) !== '0') return [];

  const groups = new Map<string, RawVideoCandidateGroup>();
  const addVideo = (item: VideoEntry | undefined) => {
    if (item?.isFolder !== false || typeof item.name !== 'string') return;
    const mediaUrl = getMediaUrl(item.m3u8Url, '.m3u8') ?? getMediaUrl(item.fileUrl, '.m3u8');
    if (!mediaUrl || groups.has(mediaUrl) || groups.size >= MAX_VIDEOS_PER_TAB) return;
    const duration = Number(item.length);
    groups.set(mediaUrl, {
      occurrenceKey: `gofile-landing::${mediaUrl}`,
      primaryUrl: mediaUrl,
      domOrder: groups.size + 1,
      filenameHint: item.name.trim().slice(0, 255) || undefined,
      durationSec: Number.isFinite(duration) && duration > 0 ? duration : null,
      posterUrl: getMediaUrl(item.coverImage, '.jpg'),
      variants: [{
        url: mediaUrl, source: 'site-listing', role: 'manifest-variant', videoWidth: null, videoHeight: null,
      }],
    });
  };

  const current = details?.info?.netDiskInfo;
  if (typeof current?.isFolder !== 'boolean') return [];
  addVideo(current);
  const listingLink = current.isFolder ? shortLink : details?.info?.extraInfo?.externalLinks;
  if (typeof listingLink !== 'string' || !SHORT_LINK.test(listingLink)) return [...groups.values()];

  for (let page = 1; page <= Math.ceil(MAX_VIDEOS_PER_TAB / PAGE_SIZE) && groups.size < MAX_VIDEOS_PER_TAB; page++) {
    // The standard sort is stable across pages. The site's shuffled view can repeat entries.
    const listing = await getApiData<VideoListing>('list_by_links_page', domain, {
      externalLinks: listingLink, pageNo: String(page), pageSize: String(PAGE_SIZE), sortOrder: '2',
    }, signal).catch(() => undefined);
    if (!Array.isArray(listing?.list)) break;
    for (const entry of listing.list) addVideo(entry?.netDiskInfo ?? entry);
    if (listing.list.length < PAGE_SIZE || (listing.total && page * PAGE_SIZE >= listing.total)) break;
  }
  return [...groups.values()];
}
