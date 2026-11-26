const X_PROFILE_HOSTS = new Set(['x.com', 'www.x.com', 'mobile.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com']);
const X_PHOTO_SIZE = '4096x4096';

export function isXProfilePhotoPage(pageUrl?: string): boolean {
  if (!pageUrl) return false;
  try {
    const url = new URL(pageUrl);
    const filter = url.searchParams.get('filter');
    return url.protocol === 'https:' && X_PROFILE_HOSTS.has(url.hostname) &&
      /^\/\w+\/media\/?$/.test(url.pathname) && (filter === null || filter === 'photo');
  } catch {
    return false;
  }
}

export function getXPhotoHighResolutionUrl(value: string): string | null {
  if (!value.startsWith('https://pbs.twimg.com/media/')) return null;
  const url = new URL(value);
  const path = /^\/media\/[\w-]+(?:\.(?:jpe?g|png|webp|avif)(?::(\w+))?)?$/i.exec(url.pathname);
  if (!path) return null;

  const size = url.searchParams.get('name') ?? path[1];
  if (size === 'orig' || size === X_PHOTO_SIZE) return url.href;

  // The large rendition supports the page's format, including transcoded previews.
  if (path[1]) url.pathname = url.pathname.slice(0, url.pathname.lastIndexOf(':'));
  url.searchParams.set('name', X_PHOTO_SIZE);
  return url.href;
}
