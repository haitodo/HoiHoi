const SOURCE_TAG_PREFIX = '#hoihoi-v1-';

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function ownBlobPrefix(): string {
  return `blob:chrome-extension://${chrome.runtime.id}/`;
}

export async function mediaSourceTag(targetUrl: string): Promise<string> {
  const bytes = new TextEncoder().encode(targetUrl);
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  const hex = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${SOURCE_TAG_PREFIX}${hex}`;
}

export function tagMediaBlobUrl(downloadableUrl: string, sourceTag?: string): string {
  // Chrome resolves Blob URLs without the fragment and retains it in the download URL.
  return sourceTag && downloadableUrl.startsWith(ownBlobPrefix())
    ? `${downloadableUrl}${sourceTag}`
    : downloadableUrl;
}

export async function findSavedSource(
  targetUrl: string,
  sourceTag: string,
  allowDirect: boolean,
): Promise<chrome.downloads.DownloadItem | undefined> {
  const taggedBlob = `${escapeRegex(ownBlobPrefix())}[^#]+${escapeRegex(sourceTag)}`;
  const urlRegex = allowDirect ? `^(?:${escapeRegex(targetUrl)}|${taggedBlob})$` : `^${taggedBlob}$`;
  return findSavedDownload({ urlRegex });
}

export async function findSavedResolvedUrl(url: string): Promise<chrome.downloads.DownloadItem | undefined> {
  return findSavedDownload({ url });
}

export async function findLegacySavedBlob(
  filename: string,
  totalBytes: number,
): Promise<chrome.downloads.DownloadItem | undefined> {
  const prefix = ownBlobPrefix();
  const separator = String.raw`[/\\]`;
  const parts = filename.split('/');
  const basename = parts.pop()!;
  const extensionStart = basename.lastIndexOf('.');
  const stem = extensionStart > 0 ? basename.slice(0, extensionStart) : basename;
  const extension = extensionStart > 0 ? basename.slice(extensionStart) : '';
  const path = [...parts, stem].map(escapeRegex).join(separator);
  const filenameRegex = `(?:^|${separator})${path}(?: \\([1-9][0-9]*\\))?${escapeRegex(extension)}$`;

  return findSavedDownload({ filenameRegex, fileSize: totalBytes }, (item) =>
    item.url.startsWith(prefix) && !item.url.includes(SOURCE_TAG_PREFIX) && item.fileSize === totalBytes,
  );
}

async function findSavedDownload(
  query: chrome.downloads.DownloadQuery,
  matches?: (item: chrome.downloads.DownloadItem) => boolean,
): Promise<chrome.downloads.DownloadItem | undefined> {
  try {
    const downloads = await chrome.downloads.search({ ...query, state: 'complete', exists: true });
    return downloads.find((item) => item.state === 'complete' && item.exists && (matches?.(item) ?? true));
  } catch {
    // When history is unavailable, Chrome can still handle a destination conflict.
    return undefined;
  }
}
