import { MAX_VIDEOS_PER_TAB } from '@shared/constants';
import { readTextLimited } from '@shared/response-utils';
import type { RawVideoCandidateGroup } from '@shared/types';

const PAGE_ORIGIN = 'https://gofile.date';
const API_ORIGIN = 'https://mpnxcr.gofile.mov';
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

// Runs in the tab. Wait for the site's content view, which follows its access checks.
function waitForContentView(pageUrl: string): boolean | Promise<boolean> {
  const contentSelector = 'main.landing-content .landing-panel';
  const statusSelector = 'main.status-page';
  if (location.href !== pageUrl || document.querySelector(statusSelector)) return false;
  if (document.querySelector(contentSelector)) return true;

  return new Promise<boolean>((resolve) => {
    const finish = (ready: boolean) => {
      observer.disconnect();
      clearTimeout(timer);
      resolve(ready);
    };
    const observer = new MutationObserver(() => {
      if (location.href !== pageUrl || document.querySelector(statusSelector)) finish(false);
      else if (document.querySelector(contentSelector)) finish(true);
    });
    const timer = setTimeout(() => finish(false), 5_000);
    observer.observe(document, { childList: true, subtree: true });
  });
}

async function getApiData<T>(path: string, params: Record<string, string>, signal: AbortSignal): Promise<T | undefined> {
  const url = new URL(`/app-api/flow/land-page/${path}`, API_ORIGIN);
  url.search = new URLSearchParams({ domain: 'gofile.date', ...params }).toString();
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

export async function collectGofileDateVideoGroups(tabId: number, pageUrl: string): Promise<RawVideoCandidateGroup[]> {
  const url = new URL(pageUrl);
  const shortLink = url.pathname.replace(/^\/|\/$/g, '');
  if (url.origin !== PAGE_ORIGIN || !SHORT_LINK.test(shortLink) || url.searchParams.has('link') ||
    url.searchParams.has('externalLinks') || url.searchParams.get('mock') === '1') return [];

  const [frame] = await chrome.scripting.executeScript({
    target: { tabId }, func: waitForContentView, args: [pageUrl], injectImmediately: true,
  });
  if (frame?.result !== true) return [];

  const signal = AbortSignal.timeout(8_000);
  const details = await getApiData<VideoDetails>('getInfo', { externalLinks: shortLink, forceRedirect: '' }, signal);
  if (String(details?.rules?.status) !== '0') return [];

  const groups = new Map<string, RawVideoCandidateGroup>();
  const addVideo = (item: VideoEntry | undefined) => {
    if (item?.isFolder !== false || typeof item.name !== 'string') return;
    const mediaUrl = getMediaUrl(item.m3u8Url, '.m3u8') ?? getMediaUrl(item.fileUrl, '.m3u8');
    if (!mediaUrl || groups.has(mediaUrl) || groups.size >= MAX_VIDEOS_PER_TAB) return;
    const duration = Number(item.length);
    groups.set(mediaUrl, {
      occurrenceKey: `gofile-date::${mediaUrl}`,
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
  addVideo(current);
  const listingLink = current?.isFolder === true ? shortLink : details?.info?.extraInfo?.externalLinks;
  if (typeof listingLink !== 'string' || !SHORT_LINK.test(listingLink)) return [...groups.values()];

  for (let page = 1; page <= Math.ceil(MAX_VIDEOS_PER_TAB / PAGE_SIZE) && groups.size < MAX_VIDEOS_PER_TAB; page++) {
    // The standard sort is stable across pages. The site's shuffled view can repeat entries.
    const listing = await getApiData<VideoListing>('list_by_links_page', {
      externalLinks: listingLink, pageNo: String(page), pageSize: String(PAGE_SIZE), sortOrder: '2',
    }, signal).catch(() => undefined);
    if (!Array.isArray(listing?.list)) break;
    for (const entry of listing.list) addVideo(entry?.netDiskInfo ?? entry);
    if (listing.list.length < PAGE_SIZE || (listing.total && page * PAGE_SIZE >= listing.total)) break;
  }
  return [...groups.values()];
}
