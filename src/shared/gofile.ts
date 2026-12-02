function getGofileAssetPath(value: string): { url: URL; id: string; filename: string } | undefined {
  try {
    const url = new URL(value);
    if (
      url.protocol !== 'https:' || url.port || url.username || url.password ||
      (url.hostname !== 'gofile.io' && !url.hostname.endsWith('.gofile.io'))
    ) return;

    const match = /^\/download\/(?:web|direct)\/([a-z\d-]+)\/([^/]+)$/i.exec(url.pathname);
    if (match?.[1] && match[2]) {
      return { url, id: match[1], filename: decodeURIComponent(match[2]) };
    }
  } catch {
    // Ignore malformed asset URLs.
  }
}

export function isGofileThumbnailUrl(value: string): boolean {
  if (!value.includes('gofile.io')) return false;
  const asset = getGofileAssetPath(value);
  return Boolean(asset && /^thumb_[a-f\d]+(?:\.(?:mp4|webm|mov))?$/i.test(asset.filename));
}

export function validateGofileOriginalUrl(link: string, id: string, filename: string): string | undefined {
  const asset = getGofileAssetPath(link);
  return asset?.id === id && asset.filename === filename ? asset.url.href : undefined;
}
