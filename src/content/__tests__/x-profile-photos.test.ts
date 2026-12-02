// @vitest-environment happy-dom
import type { Window as HappyWindow } from 'happy-dom';
import { expect, it, vi } from 'vitest';
import type { ContentToBackgroundMessage, PanelInternalRequestMessage } from '@shared/messages';
import { DownloadManager } from '../../background/download-manager';
import { sessionStore } from '../../background/session-store';
import { createChunkRunner } from '../chunk-runner';

it('collects X photo tiles as they appear and saves the selected high-resolution variant', async () => {
  const pageUrl = 'https://x.com/example/media?filter=photo';
  (window as unknown as HappyWindow).happyDOM.setURL(pageUrl);
  const thumbnail = 'https://pbs.twimg.com/media/FirstPhoto?format=jpg&name=small';
  const highResolution = 'https://pbs.twimg.com/media/FirstPhoto?format=jpg&name=4096x4096';
  document.body.innerHTML = `
    <img src="https://pbs.twimg.com/profile_images/123/avatar_normal.jpg">
    <a href="/example/status/123/photo/1">
      <div style='background-image: url("https://pbs.twimg.com/media/FirstPhoto?format=jpg&name=360x360")'></div>
      <img id="photo" src="${thumbnail}">
    </a>`;
  Object.defineProperties(document.querySelector('#photo')!, {
    complete: { value: true },
    currentSrc: { value: thumbnail },
    naturalWidth: { value: 680 },
    naturalHeight: { value: 453 },
  });

  const tabId = 1;
  const { scanEpoch } = sessionStore.resetSessionForNewPage(tabId, pageUrl, 'scanning');
  const snapshot = () => sessionStore.getSnapshot(tabId);
  const scanner = createChunkRunner({ largeDataUrlStore: new Map() });
  const downloadId = 42;
  const download = vi.fn(async () => downloadId);
  const objectUrl = 'blob:chrome-extension://test/photo';
  const sendMessage = vi.fn(async (message: ContentToBackgroundMessage | PanelInternalRequestMessage) => {
    if (message.type === 'CONTENT_SCAN_BATCH') {
      sessionStore.mergeCandidateGroups(tabId, message.scanEpoch, message.groups);
    } else if (message.type === 'PANEL_FETCH_HTTP_MEDIA_TO_OBJECT_URL') {
      return { ok: true, data: { mode: 'object_url', objectUrl, finalUrl: message.url, mimeType: 'image/jpeg' } };
    }
    return { ok: true };
  });
  vi.stubGlobal('chrome', {
    runtime: { id: 'test', sendMessage },
    downloads: { download },
    storage: { session: { set: vi.fn(async () => {}) } },
  });
  try {
    scanner.startOrRescan(scanEpoch);
    await vi.waitFor(() => expect(snapshot().items[0]?.variants).toHaveLength(3));
    expect(snapshot().items).toHaveLength(1);
    const item = snapshot().items[0]!;
    expect(item.selectedUrl).toBe(highResolution);
    expect(item.variants).toEqual(expect.arrayContaining([
      expect.objectContaining({ url: highResolution, naturalWidth: null, naturalHeight: null }),
      expect.objectContaining({ url: thumbnail, naturalWidth: 680, naturalHeight: 453 }),
    ]));

    document.body.insertAdjacentHTML('beforeend', `
      <div style='background-image: url("https://pbs.twimg.com/media/SecondPhoto?format=png&name=small")'></div>`);
    await vi.waitFor(() => expect(snapshot().items.map((photo) => photo.selectedUrl)).toEqual([
      highResolution,
      'https://pbs.twimg.com/media/SecondPhoto?format=png&name=4096x4096',
    ]));

    const downloads = new DownloadManager();
    downloads.enqueue(tabId, [item.itemId]);
    await vi.waitFor(() => expect(snapshot().downloads[item.itemId]).toMatchObject({
      status: 'in_progress', targetUrl: highResolution,
    }));
    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: 'PANEL_FETCH_HTTP_MEDIA_TO_OBJECT_URL', url: highResolution,
    }));
    expect(download).toHaveBeenCalledWith(expect.objectContaining({
      url: expect.stringContaining(`${objectUrl}#hoihoi-v1-`),
    }));
    downloads.handleDownloadDelta({ id: downloadId, state: { current: 'complete' } });
  } finally {
    scanner.destroy();
    await sessionStore.flush();
    document.body.replaceChildren();
    vi.unstubAllGlobals();
  }
});
