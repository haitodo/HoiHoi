import type { ItemDownloadState } from './types';

export function isDownloadActive(download: ItemDownloadState | undefined): boolean {
  const status = download?.status;
  return status === 'queued' || status === 'starting' || status === 'in_progress';
}

export function isDownloadSaved(download: ItemDownloadState | undefined, targetUrl: string): boolean {
  return download?.status === 'completed' && download.targetUrl === targetUrl;
}
