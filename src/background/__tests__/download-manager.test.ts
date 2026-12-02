import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DownloadManager } from '../download-manager';
import { sessionStore } from '../session-store';
import { refererRuleManager } from '../referer-rules';
import { BLOB_DOWNLOAD_MAX_BYTES, STORAGE_KEYS, VIDEO_BLOB_MAX_BYTES } from '@shared/constants';

const EXTENSION_ID = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

describe('DownloadManager (Dual-Lane & Readiness Gate)', () => {
  let manager: DownloadManager;
  let nextDownloadId: number;
  let startedDownloads: Array<{ id: number; url: string; filename?: string }>;
  let runtimeMessages: unknown[];

  beforeEach(() => {
    nextDownloadId = 100;
    startedDownloads = [];
    runtimeMessages = [];
    const sessionData: Record<string, unknown> = {};

    (globalThis as unknown as { chrome: unknown }).chrome = {
      storage: {
        session: {
          get: vi.fn(async () => sessionData),
          set: vi.fn(async (items) => Object.assign(sessionData, items)),
          remove: vi.fn(async () => {}),
        },
      },
      downloads: {
        download: vi.fn(async (opts: { url: string; filename?: string }) => {
          const id = nextDownloadId++;
          startedDownloads.push({ id, url: opts.url, filename: opts.filename });
          return id;
        }),
        cancel: vi.fn(async () => {}),
        search: vi.fn(async () => []),
      },
      runtime: {
        id: EXTENSION_ID,
        sendMessage: vi.fn(async (msg: unknown) => {
          runtimeMessages.push(msg);
          return { ok: true };
        }),
      },
      tabs: {
        sendMessage: vi.fn(async () => ({ ok: true })),
      },
    };

    manager = new DownloadManager();
  });

  function image(tabId: number) {
    const pageUrl = 'https://www.v2ph.com/album/a54xex5z.html?hl=ja';
    const url = 'https://cdn.v2ph.com/photos/example.jpg?signature=keep';
    sessionStore.resetSessionForNewPage(tabId, pageUrl, 'watching', 'Gallery');
    sessionStore.mergeCandidateGroups(tabId, sessionStore.getSession(tabId)!.scanEpoch, [{
      occurrenceKey: 'photo', primaryUrl: url, domOrder: 1,
      variants: [{ url, role: 'src', source: 'img', naturalWidth: 100, naturalHeight: 100 }],
    }]);
    return { pageUrl, url, itemId: sessionStore.getSnapshot(tabId).items[0]!.itemId };
  }

  it('skips an existing Chrome download and allows a new save after Chrome reports removal', async () => {
    const tabId = 618;
    const { itemId, url } = image(tabId);
    const search = vi.mocked(chrome.downloads.search);
    search.mockImplementation(async (query) => {
      expect(new RegExp(query.urlRegex!).test(url)).toBe(true);
      expect(query).toMatchObject({ state: 'complete', exists: true });
      return [{ id: 50, url, state: 'complete', exists: true } as chrome.downloads.DownloadItem];
    });

    manager.enqueue(tabId, [itemId]);
    await vi.waitFor(() => expect(sessionStore.getSnapshot(tabId).downloads[itemId]).toMatchObject({
      status: 'completed', downloadId: 50,
    }));
    expect(chrome.downloads.download).not.toHaveBeenCalled();
    expect(chrome.runtime.sendMessage).not.toHaveBeenCalled();

    manager.handleDownloadDelta({ id: 50, exists: { current: false } });
    search.mockImplementation(async () => [{ id: 50, url, state: 'complete', exists: false } as chrome.downloads.DownloadItem]);
    manager.enqueue(tabId, [itemId]);
    await vi.waitFor(() => expect(startedDownloads).toHaveLength(1));
    expect(chrome.downloads.download).toHaveBeenCalledWith(expect.objectContaining({
      url, conflictAction: 'prompt', saveAs: false,
    }));
    manager.handleDownloadDelta({ id: startedDownloads[0]!.id, state: { current: 'complete' } });
  });

  it('finds a previously saved HTTP image by its source in Chrome history from a fresh session', async () => {
    const tabId = 619;
    const nextTabId = 620;
    const { itemId, url } = image(tabId);
    const objectUrl = `blob:chrome-extension://${EXTENSION_ID}/photo`;
    (chrome.runtime.sendMessage as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: true, data: {
      mode: 'object_url', objectUrl, finalUrl: url, totalBytes: 123,
    } });

    manager.enqueue(tabId, [itemId], 'first-panel');
    await vi.waitFor(() => expect(startedDownloads).toHaveLength(1));
    const first = startedDownloads[0]!;
    expect(first.url).toMatch(/#hoihoi-v1-[0-9a-f]{64}$/);
    manager.handleDownloadDelta({ id: first.id, state: { current: 'complete' } });

    vi.mocked(chrome.downloads.search).mockImplementation(async (query) => {
      if (!query.urlRegex || !new RegExp(query.urlRegex).test(first.url)) return [];
      return [{ ...first, state: 'complete', exists: true } as chrome.downloads.DownloadItem];
    });
    vi.mocked(chrome.runtime.sendMessage).mockClear();
    const next = image(nextTabId);
    new DownloadManager().enqueue(nextTabId, [next.itemId], 'new-panel');
    await vi.waitFor(() => expect(sessionStore.getSnapshot(nextTabId).downloads[next.itemId]).toMatchObject({
      status: 'completed', downloadId: first.id,
    }));
    expect(startedDownloads).toHaveLength(1);
    expect(chrome.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it.each([123, 456])('checks legacy object URL downloads against the destination name and file size (%i bytes)', async (fileSize) => {
    const tabId = 621 + fileSize;
    const { itemId, url } = image(tabId);
    const objectUrl = `blob:chrome-extension://${EXTENSION_ID}/photo`;
    const earlierFilename = 'C:\\Downloads\\Gallery\\example (2).jpg';
    vi.mocked(chrome.downloads.search).mockImplementation(async (query) => {
      if (!query.filenameRegex || !new RegExp(query.filenameRegex).test(earlierFilename)) return [];
      expect(query.fileSize).toBe(123);
      return [{ id: 51, state: 'complete', exists: true, fileSize, filename: earlierFilename,
        url: `blob:chrome-extension://${EXTENSION_ID}/legacy-photo` } as chrome.downloads.DownloadItem];
    });
    (chrome.runtime.sendMessage as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: true, data: {
      mode: 'object_url', objectUrl, finalUrl: url, totalBytes: 123,
    } });

    manager.enqueue(tabId, [itemId], 'image-panel');
    if (fileSize === 123) {
      await vi.waitFor(() => expect(sessionStore.getSnapshot(tabId).downloads[itemId]).toMatchObject({
        status: 'completed', downloadId: 51,
      }));
      expect(startedDownloads).toHaveLength(0);
      expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
        type: 'PANEL_REVOKE_OBJECT_URL', objectUrl,
      }));
    } else {
      await vi.waitFor(() => expect(startedDownloads).toHaveLength(1));
      manager.handleDownloadDelta({ id: startedDownloads[0]!.id, state: { current: 'complete' } });
    }
  });

  it('skips a completed image when another click submits it with a new image', async () => {
    const tabId = 616;
    const { itemId, url } = image(tabId);
    const nextUrl = 'https://cdn.v2ph.com/photos/next.jpg';
    sessionStore.mergeCandidateGroups(tabId, sessionStore.getSession(tabId)!.scanEpoch, [{
      occurrenceKey: 'next-photo', primaryUrl: nextUrl, domOrder: 2,
      variants: [{ url: nextUrl, role: 'src', source: 'img', naturalWidth: 100, naturalHeight: 100 }],
    }]);
    const nextItem = sessionStore.getSnapshot(tabId).items[1]!;

    manager.enqueue(tabId, [itemId]);
    await vi.waitFor(() => expect(startedDownloads).toHaveLength(1));
    manager.handleDownloadDelta({ id: startedDownloads[0]!.id, state: { current: 'complete' } });

    manager.enqueue(tabId, [itemId, nextItem.itemId]);
    await vi.waitFor(() => expect(sessionStore.getSnapshot(tabId).downloads[nextItem.itemId]?.status).toBe('in_progress'));
    expect(sessionStore.getSnapshot(tabId).downloads[itemId]?.status).toBe('completed');
    expect(startedDownloads.map((download) => download.url)).toEqual([url, nextUrl]);
    manager.handleDownloadDelta({ id: startedDownloads[1]!.id, state: { current: 'complete' } });
  });

  it('allows another URL for a saved image and allows retry after a failed download', async () => {
    const tabId = 617;
    const { itemId, url } = image(tabId);
    const otherUrl = 'https://cdn.v2ph.com/photos/example-large.jpg';
    sessionStore.mergeCandidateGroups(tabId, sessionStore.getSession(tabId)!.scanEpoch, [{
      occurrenceKey: 'large-photo', primaryUrl: url, domOrder: 1,
      variants: [{ url: otherUrl, role: 'src', source: 'img', naturalWidth: 1200, naturalHeight: 1200 }],
    }]);
    expect(sessionStore.selectVariant(tabId, itemId, url)).toBe(true);
    manager.enqueue(tabId, [itemId]);
    await vi.waitFor(() => expect(startedDownloads).toHaveLength(1));
    manager.handleDownloadDelta({ id: startedDownloads[0]!.id, state: { current: 'complete' } });

    expect(sessionStore.selectVariant(tabId, itemId, otherUrl)).toBe(true);
    manager.enqueue(tabId, [itemId]);
    await vi.waitFor(() => expect(startedDownloads).toHaveLength(2));
    manager.handleDownloadDelta({ id: startedDownloads[1]!.id, state: { current: 'interrupted' },
      error: { current: 'NETWORK_FAILED' } });

    manager.retryFailed(tabId, [itemId]);
    await vi.waitFor(() => expect(startedDownloads).toHaveLength(3));
    expect(startedDownloads.map((download) => download.url)).toEqual([url, otherUrl, otherUrl]);
    manager.handleDownloadDelta({ id: startedDownloads[2]!.id, state: { current: 'complete' } });
  });

  it('fetches HTTP images through their owning panel after installing the page Referer, then saves the bytes', async () => {
    const tabId = 610;
    const { pageUrl, url, itemId } = image(tabId);
    let allowFetch!: () => void;
    const acquire = vi.spyOn(refererRuleManager, 'acquireDownloadRule').mockImplementation(() =>
      new Promise<void>((resolve) => { allowFetch = resolve; }));
    const release = vi.spyOn(refererRuleManager, 'releaseDownloadRule').mockResolvedValue();
    try {
      (chrome.runtime.sendMessage as ReturnType<typeof vi.fn>).mockImplementation(async (msg) => {
        runtimeMessages.push(msg);
        return { ok: true, data: { mode: 'object_url', objectUrl: 'blob:photo', finalUrl: url,
          mimeType: 'image/jpeg', totalBytes: 123 } };
      });
      manager.enqueue(tabId, [itemId], 'image-panel');
      await vi.waitFor(() => expect(acquire).toHaveBeenCalledWith(`${tabId}:${itemId}`, pageUrl, url));
      expect(chrome.runtime.sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({
        type: 'PANEL_FETCH_HTTP_MEDIA_TO_OBJECT_URL',
      }));
      expect(startedDownloads).toHaveLength(0);
      allowFetch();
      await vi.waitFor(() => expect(startedDownloads).toHaveLength(1));
      expect(runtimeMessages).toContainEqual(expect.objectContaining({
        type: 'PANEL_FETCH_HTTP_MEDIA_TO_OBJECT_URL', mediaMode: 'image',
        recipientPanelId: 'image-panel', tabId, itemId, url, maxBytes: BLOB_DOWNLOAD_MAX_BYTES,
      }));
      expect(startedDownloads[0]).toMatchObject({ url: 'blob:photo', filename: 'Gallery/example.jpg' });
      expect(sessionStore.getSnapshot(tabId).downloads[itemId]).toMatchObject({
        targetUrl: url, status: 'in_progress', totalBytes: 123,
      });
      expect(release).toHaveBeenCalledWith(`${tabId}:${itemId}`);
      manager.handleDownloadDelta({ id: startedDownloads[0]!.id, state: { current: 'complete' } });
      expect(runtimeMessages).toContainEqual(expect.objectContaining({
        type: 'PANEL_REVOKE_OBJECT_URL', objectUrl: 'blob:photo',
      }));
    } finally { acquire.mockRestore(); release.mockRestore(); }
  });

  it('keeps image Referer rules for oversized direct downloads and releases them on interruption', async () => {
    const tabId = 611;
    const { itemId, url } = image(tabId);
    const acquire = vi.spyOn(refererRuleManager, 'acquireDownloadRule').mockResolvedValue();
    const release = vi.spyOn(refererRuleManager, 'releaseDownloadRule').mockResolvedValue();
    try {
      (chrome.runtime.sendMessage as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: true,
        data: { mode: 'direct_url_fallback', finalUrl: url, totalBytes: BLOB_DOWNLOAD_MAX_BYTES + 1 } });
      manager.enqueue(tabId, [itemId], 'image-panel');
      await vi.waitFor(() => expect(startedDownloads).toHaveLength(1));
      expect(startedDownloads[0]!.url).toBe(url);
      expect(release).not.toHaveBeenCalled();
      manager.handleDownloadDelta({ id: startedDownloads[0]!.id, state: { current: 'interrupted' },
        error: { current: 'SERVER_FORBIDDEN' } });
      expect(release).toHaveBeenCalledWith(`${tabId}:${itemId}`);
    } finally { acquire.mockRestore(); release.mockRestore(); }
  });

  it('cancels an HTTP image fetch and disposes a late ObjectURL without starting a download', async () => {
    const tabId = 612;
    const { itemId, url } = image(tabId);
    let finish!: (value: unknown) => void;
    (chrome.runtime.sendMessage as ReturnType<typeof vi.fn>).mockImplementation(async (msg) => {
      runtimeMessages.push(msg);
      if (msg.type === 'PANEL_FETCH_HTTP_MEDIA_TO_OBJECT_URL') {
        return new Promise((resolve) => { finish = resolve; });
      }
      return { ok: true };
    });
    manager.enqueue(tabId, [itemId], 'image-panel');
    await vi.waitFor(() => expect(finish).toBeDefined());
    expect(await manager.cancelDownload(tabId, itemId)).toBe(true);
    expect(runtimeMessages).toContainEqual(expect.objectContaining({ type: 'PANEL_ABORT_HTTP_FETCH' }));
    finish({ ok: true, data: { mode: 'object_url', objectUrl: 'blob:late-photo', finalUrl: url } });
    await vi.waitFor(() => expect(runtimeMessages).toContainEqual(expect.objectContaining({
      type: 'PANEL_REVOKE_OBJECT_URL', objectUrl: 'blob:late-photo',
    })));
    expect(startedDownloads).toHaveLength(0);
    expect(sessionStore.getSnapshot(tabId).downloads[itemId]?.status).toBe('canceled');
  });

  it('reports denied image fetches as retryable failures without saving an error response', async () => {
    const tabId = 613;
    const { itemId } = image(tabId);
    (chrome.runtime.sendMessage as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: false, code: 'HTTP_403', error: 'HTTP 403',
    });
    manager.enqueue(tabId, [itemId], 'image-panel');
    await vi.waitFor(() => expect(sessionStore.getSnapshot(tabId).downloads[itemId]?.status).toBe('failed'));
    expect(sessionStore.getSnapshot(tabId).downloads[itemId]).toMatchObject({
      errorCode: 'HTTP_403', errorCategory: 'auth_or_forbidden', retryable: true,
    });
    expect(startedDownloads).toHaveLength(0);
  });

  it('uses a collected image’s source album page as its download Referer', async () => {
    const tabId = 614;
    const { itemId, url, pageUrl } = image(tabId);
    const sourcePageUrl = `${pageUrl}&page=2`;
    sessionStore.mergeCandidateGroups(tabId, sessionStore.getSession(tabId)!.scanEpoch, [{
      occurrenceKey: 'page2', primaryUrl: url, domOrder: 2,
      variants: [{ url, role: 'src', source: 'img', naturalWidth: null, naturalHeight: null, sourcePageUrl }],
    }]);
    const acquire = vi.spyOn(refererRuleManager, 'acquireDownloadRule').mockResolvedValue();
    const release = vi.spyOn(refererRuleManager, 'releaseDownloadRule').mockResolvedValue();
    try {
      (chrome.runtime.sendMessage as ReturnType<typeof vi.fn>).mockResolvedValue({
        ok: true, data: { mode: 'object_url', objectUrl: 'blob:album-photo', finalUrl: url, totalBytes: 10 },
      });
      manager.enqueue(tabId, [itemId], 'image-panel');
      await vi.waitFor(() => expect(startedDownloads).toHaveLength(1));
      expect(acquire).toHaveBeenCalledWith(`${tabId}:${itemId}`, sourcePageUrl, url);
      manager.handleDownloadDelta({ id: startedDownloads[0]!.id, state: { current: 'complete' } });
    } finally { acquire.mockRestore(); release.mockRestore(); }
  });

  it('normalizes only the download folder after manual page navigation and retains the displayed page title', async () => {
    const tabId = 615;
    image(tabId);
    sessionStore.resetSessionForNewPage(tabId, 'https://www.v2ph.com/album/example.html?page=2&hl=ja',
      'watching', '写真集 - 2ページ - 微图坊');
    sessionStore.mergeCandidateGroups(tabId, sessionStore.getSession(tabId)!.scanEpoch, [{
      occurrenceKey: 'page2photo', primaryUrl: 'https://cdn.example.com/photo.jpg', domOrder: 1,
      variants: [{ url: 'https://cdn.example.com/photo.jpg', role: 'src', source: 'img', naturalWidth: null, naturalHeight: null }],
    }]);
    const pageItemId = sessionStore.getSnapshot(tabId).items[0]!.itemId;
    manager.enqueue(tabId, [pageItemId], 'image-panel');
    await vi.waitFor(() => expect(startedDownloads).toHaveLength(1));
    expect(startedDownloads[0]?.filename).toBe('写真集 - 微图坊/photo.jpg');
    expect(sessionStore.getSnapshot(tabId).pageTitle).toBe('写真集 - 2ページ - 微图坊');
    manager.handleDownloadDelta({ id: startedDownloads[0]!.id, state: { current: 'complete' } });
  });

  it('blocks non-ready video streams at Readiness Gate while allowing ready MP4 and images concurrently', async () => {
    const tabId = 501;
    sessionStore.resetSessionForNewPage(
      tabId,
      'https://media.example.com/gallery',
      'watching',
      'Gallery Page',
    );

    sessionStore.mergeCandidateGroups(tabId, 1, [
      {
        occurrenceKey: 'img_1',
        primaryUrl: 'https://media.example.com/photo1.jpg',
        domOrder: 1,
        variants: [
          {
            url: 'https://media.example.com/photo1.jpg',
            role: 'src',
            source: 'img',
            naturalWidth: 1000,
            naturalHeight: 800,
          },
        ],
      },
    ]);

    sessionStore.mergeVideoCandidateGroups(
      tabId,
      1,
      [
        {
          occurrenceKey: 'vid_ready',
          primaryUrl: 'https://media.example.com/clip.mp4',
          domOrder: 2,
          durationSec: 15,
          variants: [
            {
              url: 'https://media.example.com/clip.mp4',
              role: 'src',
              source: 'video-element',
              videoWidth: 1920,
              videoHeight: 1080,
            },
          ],
        },
        {
          occurrenceKey: 'vid_manifest',
          primaryUrl: 'https://media.example.com/stream.mpd',
          domOrder: 3,
          durationSec: null,
          variants: [
            {
              url: 'https://media.example.com/stream.mpd',
              role: 'network',
              source: 'network-resource',
              videoWidth: null,
              videoHeight: null,
            },
          ],
        },
      ],
      'https://media.example.com/gallery',
    );

    manager.enqueue(tabId, ['item_1', 'vid_1', 'vid_2']);

    // Flush microtasks so async startChromeDownload executes
    await new Promise((r) => setTimeout(r, 20));

    const snap = sessionStore.getSnapshot(tabId);
    // DASH has no assembly path and remains blocked by the readiness gate.
    expect(snap.downloads['vid_2']?.status).toBe('failed');
    expect(snap.downloads['vid_2']?.errorCode).toBe('READINESS_GATE_BLOCKED');

    // Ready image ('item_1') and ready video ('vid_1') both started in parallel lanes
    expect(snap.downloads['item_1']?.status).toBe('in_progress');
    expect(snap.downloads['vid_1']?.status).toBe('in_progress');
    expect(startedDownloads).toHaveLength(2);

    // Cancel active video download
    const canceled = await manager.cancelDownload(tabId, 'vid_1');
    expect(canceled).toBe(true);
    expect(sessionStore.getSnapshot(tabId).downloads['vid_1']?.status).toBe('canceled');
  });

  it('holds image slots until Chrome reports completion and releases slots on failure/cancel', async () => {
    const tabId = 601;
    sessionStore.resetSessionForNewPage(tabId, 'https://example.com', 'watching');
    const epoch = sessionStore.getSession(tabId)!.scanEpoch;
    sessionStore.mergeCandidateGroups(tabId, epoch, Array.from({ length: 10 }, (_, i) => ({
      occurrenceKey: `img_${i}`, primaryUrl: `https://example.com/${i}.jpg`, domOrder: i,
      variants: [{ url: `https://example.com/${i}.jpg`, role: 'src', source: 'img', naturalWidth: 100, naturalHeight: 100 }],
    })));
    const ids = sessionStore.getSnapshot(tabId).items.map((item) => item.itemId);
    manager.enqueue(tabId, ids);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(startedDownloads).toHaveLength(3);
    manager.handleDownloadDelta({ id: startedDownloads[0]!.id, state: { current: 'complete' } });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(startedDownloads).toHaveLength(4);
    manager.handleDownloadDelta({ id: startedDownloads[1]!.id, state: { current: 'interrupted' },
      error: { current: 'NETWORK_FAILED' } });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(startedDownloads).toHaveLength(5);
    await manager.cancelDownload(tabId, ids[2]!);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(startedDownloads).toHaveLength(6);
    expect(Object.values(sessionStore.getSnapshot(tabId).downloads)
      .filter((download) => download.status === 'in_progress')).toHaveLength(3);
  });

  it('does not consume a slot permanently when the Downloads API rejects a start', async () => {
    const tabId = 602;
    sessionStore.resetSessionForNewPage(tabId, 'https://example.com', 'watching');
    sessionStore.mergeCandidateGroups(tabId, sessionStore.getSession(tabId)!.scanEpoch,
      Array.from({ length: 4 }, (_, i) => ({
        occurrenceKey: `img_${i}`, primaryUrl: `https://example.com/${i}.jpg`, domOrder: i,
        variants: [{ url: `https://example.com/${i}.jpg`, role: 'src', source: 'img', naturalWidth: 100, naturalHeight: 100 }],
      })));
    (chrome.downloads.download as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('start failed'));
    manager.enqueue(tabId, sessionStore.getSnapshot(tabId).items.map((item) => item.itemId));
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(startedDownloads).toHaveLength(3);
    expect(Object.values(sessionStore.getSnapshot(tabId).downloads)
      .filter((download) => download.status === 'failed')).toHaveLength(1);
  });

  it('keeps video slots and Referer rules until completion, routes work to one panel, and polls only while viewed', async () => {
    vi.useFakeTimers();
    const acquire = vi.spyOn(refererRuleManager, 'acquireDownloadRule').mockResolvedValue();
    const release = vi.spyOn(refererRuleManager, 'releaseDownloadRule').mockResolvedValue();
    try {
      const tabId = 603;
      sessionStore.resetSessionForNewPage(tabId, 'https://example.com', 'watching');
      sessionStore.mergeVideoCandidateGroups(tabId, sessionStore.getSession(tabId)!.scanEpoch,
        Array.from({ length: 5 }, (_, i) => ({
          occurrenceKey: `vid_${i}`, primaryUrl: `https://cdn.example.com/clip${i}.mp4`, domOrder: i, durationSec: 10,
          variants: [{ url: `https://cdn.example.com/clip${i}.mp4`, role: 'src', source: 'video-element', videoWidth: 100, videoHeight: 100 }],
        })));
      (chrome.runtime.sendMessage as ReturnType<typeof vi.fn>).mockImplementation(async (msg) => {
        runtimeMessages.push(msg);
        return { ok: true, data: { mode: 'direct_url_fallback', finalUrl: msg.url, totalBytes: 1000 } };
      });
      (chrome.downloads.search as ReturnType<typeof vi.fn>).mockResolvedValue([{ state: 'in_progress', bytesReceived: 1, totalBytes: 1000 }]);
      manager.enqueue(tabId, sessionStore.getSnapshot(tabId).videos.map((video) => video.itemId), 'panel-owner');
      await vi.waitFor(() => expect(startedDownloads).toHaveLength(2));
      expect(runtimeMessages).toEqual(expect.arrayContaining([expect.objectContaining({ recipientPanelId: 'panel-owner' })]));
      expect(release).not.toHaveBeenCalled();
      vi.mocked(chrome.downloads.search).mockClear();
      await vi.advanceTimersByTimeAsync(2000);
      expect(chrome.downloads.search).not.toHaveBeenCalled();
      manager.setProgressSubscribers(new Set([tabId]));
      await vi.advanceTimersByTimeAsync(500);
      expect(chrome.downloads.search).toHaveBeenCalledTimes(2);
      manager.setProgressSubscribers(new Set());
      await vi.advanceTimersByTimeAsync(2000);
      expect(chrome.downloads.search).toHaveBeenCalledTimes(2);
      manager.handleDownloadDelta({ id: startedDownloads[0]!.id, state: { current: 'complete' } });
      await vi.waitFor(() => expect(startedDownloads).toHaveLength(3));
      expect(release).toHaveBeenCalledWith(expect.stringContaining(`${tabId}:`));
    } finally {
      acquire.mockRestore(); release.mockRestore(); vi.clearAllTimers(); vi.useRealTimers();
    }
  });

  it('does not resurrect a completed download when index persistence finishes late', async () => {
    const tabId = 604;
    sessionStore.resetSessionForNewPage(tabId, 'https://example.com', 'watching');
    sessionStore.mergeCandidateGroups(tabId, sessionStore.getSession(tabId)!.scanEpoch, [{
      occurrenceKey: 'img', primaryUrl: 'https://example.com/one.jpg', domOrder: 1,
      variants: [{ url: 'https://example.com/one.jpg', role: 'src', source: 'img', naturalWidth: 100, naturalHeight: 100 }],
    }]);
    let finish!: () => void;
    const set = chrome.storage.session.set as ReturnType<typeof vi.fn>;
    set.mockImplementation(async (entries) => {
      if (!finish && Object.hasOwn(entries, STORAGE_KEYS.ACTIVE_DOWNLOAD_INDEX)) {
        await new Promise<void>((resolve) => { finish = resolve; });
      }
    });
    const itemId = sessionStore.getSnapshot(tabId).items[0]!.itemId;
    manager.enqueue(tabId, [itemId]);
    await vi.waitFor(() => expect(finish).toBeDefined());
    manager.handleDownloadDelta({ id: startedDownloads[0]!.id, state: { current: 'complete' } });
    finish();
    await vi.waitFor(() => expect(set).toHaveBeenCalledWith({ [STORAGE_KEYS.ACTIVE_DOWNLOAD_INDEX]: {} }));
    expect(sessionStore.getSnapshot(tabId).downloads[itemId]?.status).toBe('completed');
  });

  it.each([
    { filenameHint: undefined, expectedName: 'episode1.ts' },
    { filenameHint: '撮影: 前編.mov', expectedName: '撮影_ 前編.ts' },
  ])('saves an assembled HLS stream as $expectedName and revokes its ObjectURL', async ({ filenameHint, expectedName }) => {
    const tabId = 502;
    const session = sessionStore.resetSessionForNewPage(
      tabId,
      'https://media.example.com/watch',
      'watching',
      'Stream Page',
    );

    const objectUrl = 'blob:chrome-extension://abcdef/assembled-123';
    const sourceManifestUrl = 'https://cdn.example.com/vod/master.m3u8';
    sessionStore.mergeVideoCandidateGroups(tabId, session.scanEpoch, [{
      occurrenceKey: 'stream', primaryUrl: sourceManifestUrl, domOrder: 1, filenameHint, durationSec: null,
      variants: [{
        url: sourceManifestUrl, source: 'site-listing', role: 'manifest-variant', videoWidth: null, videoHeight: null,
      }],
    }]);
    const itemId = sessionStore.getSnapshot(tabId).videos[0]!.itemId;
    const sendMessage = vi.mocked(chrome.runtime.sendMessage);
    sendMessage.mockImplementation(async (message) => {
      runtimeMessages.push(message);
      return { ok: true, data: {
        mode: 'object_url', objectUrl, containerExtension: '.ts', mimeType: 'video/mp2t',
        totalBytes: 12_345_678, finalUrl: 'https://cdn.example.com/vod/episode1.m3u8',
      } };
    });
    manager.enqueue(tabId, [itemId], 'video-panel');
    await vi.waitFor(() => expect(startedDownloads).toHaveLength(1));
    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: 'PANEL_FETCH_HTTP_MEDIA_TO_OBJECT_URL', assembleHls: true, url: sourceManifestUrl,
      recipientPanelId: 'video-panel', itemId,
    }));

    expect(startedDownloads).toHaveLength(1);
    expect(startedDownloads[0]?.url).toBe(objectUrl);
    expect(startedDownloads[0]?.filename).toBe(`Stream Page/${expectedName}`);

    const dlId = startedDownloads[0]!.id;
    manager.handleDownloadDelta({
      id: dlId,
      state: { current: 'complete', previous: 'in_progress' },
    });

    expect(sessionStore.getSnapshot(tabId).downloads[itemId]?.status).toBe('completed');
    expect(runtimeMessages).toContainEqual({
      channel: 'WIC_BG_TO_PANEL_RPC',
      type: 'PANEL_REVOKE_OBJECT_URL',
      objectUrl,
    });
  });

  it('limits HLS assembly to the video lane, cancels in-flight work, and never saves a playlist as a fallback', async () => {
    const tabId = 615;
    const session = sessionStore.resetSessionForNewPage(tabId, 'https://example.com/gallery', 'watching');
    const urls = ['first', 'second', 'third'].map((name) => `https://media.example.com/${name}.m3u8`);
    sessionStore.mergeVideoCandidateGroups(tabId, session.scanEpoch, urls.map((url, index) => ({
      occurrenceKey: url, primaryUrl: url, domOrder: index, durationSec: 20,
      variants: [{ url, source: 'site-listing', role: 'manifest-variant', videoWidth: null, videoHeight: null }],
    })));
    const ids = session.videos.map((video) => video.itemId);
    const finish = new Map<string, (value: unknown) => void>();
    (chrome.runtime.sendMessage as ReturnType<typeof vi.fn>).mockImplementation(async (message) => {
      runtimeMessages.push(message);
      if (message.type === 'PANEL_FETCH_HTTP_MEDIA_TO_OBJECT_URL') {
        return new Promise((resolve) => { finish.set(message.itemId, resolve); });
      }
      return { ok: true };
    });
    manager.enqueue(tabId, ids, 'video-panel');
    await vi.waitFor(() => expect([...finish.keys()]).toEqual(ids.slice(0, 2)));
    expect(session.downloads.get(ids[2]!)?.status).toBe('queued');

    expect(await manager.cancelDownload(tabId, ids[0]!)).toBe(true);
    expect(runtimeMessages).toContainEqual(expect.objectContaining({
      type: 'PANEL_ABORT_HTTP_FETCH', recipientPanelId: 'video-panel',
    }));
    finish.get(ids[0]!)!({ ok: true, data: { mode: 'object_url', objectUrl: 'blob:late-hls' } });
    await vi.waitFor(() => expect(finish.has(ids[2]!)).toBe(true));
    expect(runtimeMessages).toContainEqual(expect.objectContaining({
      type: 'PANEL_REVOKE_OBJECT_URL', objectUrl: 'blob:late-hls',
    }));

    finish.get(ids[1]!)!(undefined);
    finish.get(ids[2]!)!({ ok: false, code: 'HLS_ASSEMBLY_FAILED', error: '配信サーバーが応答しません' });
    await vi.waitFor(() => expect(session.downloads.get(ids[2]!)?.status).toBe('failed'));
    expect(ids.map((id) => session.downloads.get(id)?.status)).toEqual(['canceled', 'failed', 'failed']);
    expect(startedDownloads).toHaveLength(0);
  });

  it('streams Referer-protected HTTP video to ObjectURL with redirected filename and mid-stream cancel', async () => {
    const tabId = 503;
    const redirectedCdnUrl =
      'https://www47.tokyomotion.net/video/test-cdn-path/test-session/iphone/1234567.mp4?md5=test&expires=2000000000';
    const mintedObjectUrl = 'blob:chrome-extension://ext123/tmo-1234567';

    sessionStore.resetSessionForNewPage(
      tabId,
      'https://www.tokyomotion.net/video/1234567/sample',
      'watching',
      'Sample Video Title',
    );
    sessionStore.mergeVideoCandidateGroups(
      tabId,
      1,
      [
        {
          occurrenceKey: 'vid_tmo_1',
          primaryUrl: 'https://www.tokyomotion.net/vsrc/sd/test-sd-source',
          domOrder: 1,
          durationSec: 285.05,
          variants: [
            {
              url: 'https://www.tokyomotion.net/vsrc/sd/test-sd-source',
              role: 'source-tag',
              source: 'video-source',
              descriptor: 'SD',
              mimeHint: 'video/mp4',
              videoWidth: null,
              videoHeight: null,
            },
          ],
        },
        {
          occurrenceKey: 'vid_tmo_2',
          primaryUrl: 'https://www.tokyomotion.net/vsrc/sd/999999999',
          domOrder: 2,
          durationSec: 120,
          variants: [
            {
              url: 'https://www.tokyomotion.net/vsrc/sd/999999999',
              role: 'source-tag',
              source: 'video-source',
              descriptor: 'SD',
              mimeHint: 'video/mp4',
              videoWidth: null,
              videoHeight: null,
            },
          ],
        },
      ],
      'https://www.tokyomotion.net/video/1234567/sample',
    );

    let resolveSecondStream: ((res: unknown) => void) | undefined;
    (chrome.runtime.sendMessage as ReturnType<typeof vi.fn>).mockImplementation(
      async (msg: { type?: string; transferId?: string; itemId?: string }) => {
        runtimeMessages.push(msg);
        if (msg?.type === 'PANEL_FETCH_HTTP_MEDIA_TO_OBJECT_URL') {
          if (msg.itemId === 'vid_1') {
            manager.handleHttpFetchProgress(tabId, 'vid_1', msg.transferId!, 6_000_000, 13_364_887);
            return {
              ok: true,
              data: {
                mode: 'object_url',
                objectUrl: mintedObjectUrl,
                finalUrl: redirectedCdnUrl,
                mimeType: 'video/mp4',
                totalBytes: 13_364_887,
              },
            };
          }
          return new Promise((resolve) => {
            resolveSecondStream = resolve;
          });
        }
        return { ok: true };
      },
    );

    manager.enqueue(tabId, ['vid_1', 'vid_2']);
    await new Promise((r) => setTimeout(r, 25));

    // vid_1 resolved opaque /vsrc/sd/... into Sample Video Title/1234567.mp4 via minted ObjectURL
    expect(runtimeMessages).toContainEqual(expect.objectContaining({
      type: 'PANEL_FETCH_HTTP_MEDIA_TO_OBJECT_URL', itemId: 'vid_1', maxBytes: VIDEO_BLOB_MAX_BYTES,
    }));
    expect(startedDownloads).toHaveLength(1);
    expect(startedDownloads[0]?.url).toBe(mintedObjectUrl);
    expect(startedDownloads[0]?.filename).toBe('Sample Video Title/1234567.mp4');

    // Complete vid_1 and verify ObjectURL revocation
    manager.handleDownloadDelta({
      id: startedDownloads[0]!.id,
      state: { current: 'complete', previous: 'in_progress' },
    });
    expect(sessionStore.getSnapshot(tabId).downloads['vid_1']?.status).toBe('completed');
    expect(runtimeMessages).toContainEqual({
      channel: 'WIC_BG_TO_PANEL_RPC',
      type: 'PANEL_REVOKE_OBJECT_URL',
      objectUrl: mintedObjectUrl,
    });

    manager.enqueue(tabId, ['vid_1', 'vid_2']);
    expect(sessionStore.getSnapshot(tabId).downloads['vid_1']?.status).toBe('completed');

    // Cancel vid_2 mid-HTTP-stream and mark canceled immediately
    const canceledMidStream = await manager.cancelDownload(tabId, 'vid_2');
    expect(canceledMidStream).toBe(true);
    expect(sessionStore.getSnapshot(tabId).downloads['vid_2']?.status).toBe('canceled');
    expect(
      runtimeMessages.some(
        (m) => (m as { type?: string }).type === 'PANEL_ABORT_HTTP_FETCH',
      ),
    ).toBe(true);

    resolveSecondStream?.({ ok: false, error: 'aborted', code: 'USER_CANCELED' });
    await new Promise((r) => setTimeout(r, 10));
    expect(startedDownloads).toHaveLength(1);
  });
});
