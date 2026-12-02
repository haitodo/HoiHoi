import { MAX_VIDEOS_PER_TAB } from '@shared/constants';
import { isGofileThumbnailUrl, validateGofileOriginalUrl } from '@shared/gofile';
import type { RawVideoCandidateGroup } from '@shared/types';

interface GofileVideo {
  id: string;
  name: string;
  link: string;
  mimetype: string;
  size?: number;
  thumbnail?: string;
}

interface GofileListing {
  data?: {
    public?: boolean;
    canAccess?: boolean;
    children?: Record<string, Partial<GofileVideo> & {
      type?: string;
      canAccess?: boolean;
      isFrozen?: boolean;
      overloaded?: boolean;
    }>;
  };
}

// Chrome serializes this function into the Gofile tab's main world. Keep it self-contained.
async function readGofileVideosInPage(
  pageUrl: string, contentId: string, limit: number,
): Promise<GofileVideo[]> {
  if (location.href !== pageUrl || location.origin !== 'https://gofile.io') return [];
  const rowSelector = '#fm-root .fm-row[data-type="file"][data-id]';
  if (!document.querySelector(rowSelector)) {
    await new Promise<void>((resolve) => {
      const done = () => {
        observer.disconnect();
        clearTimeout(timer);
        resolve();
      };
      const observer = new MutationObserver(() => {
        if (location.href !== pageUrl || document.querySelector(rowSelector)) done();
      });
      const timer = setTimeout(done, 4_000);
      observer.observe(document, { childList: true, subtree: true });
    });
  }

  const root = document.getElementById('fm-root');
  if (location.href !== pageUrl || !root || !root.querySelector('[data-action="download"]')) return [];

  // Use the same modules as the file manager so the site's session and access checks apply.
  const load = (path: string) => import(/* @vite-ignore */ new URL(path, location.origin).href);
  const [{ FileManager }, { getActiveAccount }, { readListingCache }, { getFolder }] = await Promise.all([
    load('/js/files/manager.js'),
    load('/js/accounts/accountStore.js'),
    load('/js/files/listingCache.js'),
    load('/js/services/contents.js'),
  ]);
  const account = getActiveAccount();
  if (!account?.token || location.href !== pageUrl) return [];

  // The constructor reads the current URL and display preferences. The live manager handles rendering.
  const { state } = new FileManager({ root, params: { contentId } });
  const query = {
    filter: state.filter || undefined,
    page: state.page,
    pageSize: state.pageSize,
    sortField: state.sort.field,
    sortDirection: state.sort.direction,
  };
  const cacheKey = [account.token, contentId, JSON.stringify(query)].join('|');
  const listing: GofileListing = readListingCache(cacheKey) ?? await getFolder(account.token, contentId, query);
  const data = listing.data;
  if (location.href !== pageUrl || getActiveAccount()?.id !== account.id ||
    data?.canAccess !== true || data.public !== true || !data.children) return [];

  const videos: GofileVideo[] = [];
  for (const row of document.querySelectorAll(rowSelector)) {
    const id = row.getAttribute('data-id');
    if (!id || !row.querySelector('[data-action="download"]')) continue;
    const item = data.children[id];
    if (item?.type !== 'file' || item.canAccess !== true || item.isFrozen || item.overloaded ||
      typeof item.name !== 'string' || typeof item.link !== 'string' ||
      typeof item.mimetype !== 'string' || !item.mimetype.startsWith('video/')) continue;

    videos.push({ id, name: item.name, link: item.link, mimetype: item.mimetype,
      size: item.size, thumbnail: item.thumbnail });
    if (videos.length >= limit) break;
  }
  return videos;
}

export async function collectGofileVideoGroups(tabId: number, pageUrl: string): Promise<RawVideoCandidateGroup[]> {
  const url = new URL(pageUrl);
  const contentId = /^\/d\/([a-z\d-]{1,64})\/?$/i.exec(url.pathname)?.[1];
  if (url.origin !== 'https://gofile.io' || !contentId) return [];

  const [frame] = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: readGofileVideosInPage,
    args: [pageUrl, contentId, MAX_VIDEOS_PER_TAB],
    injectImmediately: true,
  });
  const files = frame?.result;
  if (!Array.isArray(files)) return [];

  const groups: RawVideoCandidateGroup[] = [];
  for (const item of files.slice(0, MAX_VIDEOS_PER_TAB)) {
    if (!item || typeof item.link !== 'string' || typeof item.id !== 'string' ||
      typeof item.name !== 'string' || typeof item.mimetype !== 'string' || !item.mimetype.startsWith('video/')) continue;
    const link = validateGofileOriginalUrl(item.link, item.id, item.name);
    if (!link) continue;

    groups.push({
      occurrenceKey: `gofile::${item.id}::${link}`,
      primaryUrl: link,
      domOrder: groups.length + 1,
      durationSec: null,
      posterUrl: typeof item.thumbnail === 'string' && isGofileThumbnailUrl(item.thumbnail)
        ? item.thumbnail : undefined,
      variants: [{
        url: link,
        source: 'site-listing',
        role: 'link-target',
        mimeHint: item.mimetype,
        videoWidth: null,
        videoHeight: null,
        fileSizeBytes: typeof item.size === 'number' && Number.isSafeInteger(item.size) && item.size > 0
          ? item.size : null,
      }],
    });
  }
  return groups;
}
