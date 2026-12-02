import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STORAGE_KEYS } from '@shared/constants';
import type { BackgroundToContentMessage } from '@shared/messages';

vi.mock('../referer-rules', () => ({
  refererRuleManager: { setActiveTabContext: vi.fn() },
}));

const tab = { id: 10, url: 'https://example.com/gallery' };
const getTab = vi.fn();
const sendToTab = vi.fn(async (_tabId: number, _message: BackgroundToContentMessage) => ({ ok: true }));
const executeScript = vi.fn();
const sendToPanel = vi.fn(async () => {});
const saveSessions = vi.fn(async () => {});
const detailsEndpoint = 'https://mpnxcr.gofile.mov/app-api/flow/land-page/getInfo';
const landingDomains = ['gofile.date', 'gofile.diy', 'gofile.guru', 'stream.example.org'];

function showLandingPage(url: string, resources: string[], statusPage = false) {
  vi.stubGlobal('location', new URL(url));
  vi.stubGlobal('document', {
    readyState: 'complete',
    querySelector: (selector: string) => (selector.startsWith(statusPage ? 'main.status-page' : 'main.landing-content') ? {} : null),
  });
  vi.spyOn(performance, 'getEntriesByType').mockReturnValue(resources.map((name) => ({
    name, initiatorType: 'fetch',
  }) as PerformanceResourceTiming));
  executeScript.mockImplementationOnce(async ({ func, args }) => [{ result: await func(...args) }]);
}

describe('scan startup', () => {
  let finishInjection: () => void;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers();
    getTab.mockResolvedValue(tab);
    sendToTab.mockRejectedValueOnce(new Error('No content receiver'));
    executeScript.mockImplementationOnce(() => new Promise<void>((resolve) => {
      finishInjection = resolve;
    }));
    vi.stubGlobal('chrome', {
      tabs: { get: getTab, sendMessage: sendToTab },
      scripting: { executeScript },
      runtime: { sendMessage: sendToPanel },
      storage: { session: { get: vi.fn(async () => ({})), set: saveSessions } },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('shares pending injection and allows a new scan while traversal is still in progress', async () => {
    const { bootstrapTabScan, triggerTabRescan } = await import('../tab-coordinator');
    const { sessionStore } = await import('../session-store');
    const bootstrap = bootstrapTabScan(tab as chrome.tabs.Tab);
    await vi.advanceTimersByTimeAsync(0);

    const rescan = triggerTabRescan(tab.id);
    await vi.advanceTimersByTimeAsync(0);
    expect(executeScript).toHaveBeenCalledOnce();
    expect(sendToTab).toHaveBeenCalledOnce();

    finishInjection();
    await bootstrap;
    await expect(rescan).resolves.toBe(true);
    expect(sendToPanel).toHaveBeenCalledOnce();
    const initial = sessionStore.getSnapshot(tab.id);
    expect(initial.scanStatus).toBe('scanning');
    await sessionStore.flush();
    saveSessions.mockClear();

    const onSessionEvent = vi.fn();
    sessionStore.onEvent(onSessionEvent);
    await expect(triggerTabRescan(tab.id)).resolves.toBe(true);
    expect(sendToTab).toHaveBeenLastCalledWith(tab.id, expect.objectContaining({
      type: 'BG_START_OR_RESCAN', scanEpoch: initial.scanEpoch + 1,
    }));
    const restarted = sessionStore.getSnapshot(tab.id);
    expect(restarted.revision).toBeGreaterThan(initial.revision);
    expect(onSessionEvent).toHaveBeenLastCalledWith(expect.objectContaining({
      type: 'EVENT_SESSION_REPLACED', snapshot: restarted,
    }));
    await sessionStore.flush();
    expect(saveSessions).toHaveBeenCalledWith({ [`${STORAGE_KEYS.TAB_SESSION_PREFIX}${tab.id}`]: restarted });
  });

  it('starts the new page only after pending injection for the previous page settles', async () => {
    const { bootstrapTabScan, handleTabNavigation, triggerTabRescan } = await import('../tab-coordinator');
    const { sessionStore } = await import('../session-store');
    const bootstrap = bootstrapTabScan(tab as chrome.tabs.Tab);
    await vi.advanceTimersByTimeAsync(0);

    const nextTab = { ...tab, url: `${tab.url}/next` };
    getTab.mockResolvedValue(nextTab);
    handleTabNavigation(tab.id);
    const rescan = triggerTabRescan(tab.id);
    await vi.advanceTimersByTimeAsync(0);
    expect(sendToTab).toHaveBeenCalledOnce();

    finishInjection();
    await bootstrap;
    await expect(rescan).resolves.toBe(true);
    const starts = sendToTab.mock.calls.map(([, message]) => message).filter((message) => message.type === 'BG_START_OR_RESCAN');
    expect(starts).toEqual([expect.objectContaining({ scanEpoch: 2 })]);
    expect(sessionStore.getSnapshot(tab.id).pageUrl).toBe(nextTab.url);
  });

  it('adds original Gofile files to the ordinary scan before media playback', async () => {
    const { bootstrapTabScan } = await import('../tab-coordinator');
    const { sessionStore } = await import('../session-store');
    const url = 'https://gofile.io/d/example';
    const link = 'https://file-ap-tyo-4.gofile.io/download/web/file-1/1%20%E5%8B%95%E7%94%BB.mov';
    const thumbnail = 'https://store10.gofile.io/download/web/file-1/thumb_abc123';
    executeScript.mockResolvedValueOnce([{ result: [
      { id: 'file-1', name: '1 動画.mov', link, mimetype: 'video/quicktime', size: 411_618, thumbnail },
      { id: 'file-2', name: 'video.mp4', link: link.replace('gofile.io', 'gofile.io.example.invalid'), mimetype: 'video/mp4' },
    ] }]);
    const scan = bootstrapTabScan({ ...tab, url } as chrome.tabs.Tab);
    await vi.advanceTimersByTimeAsync(0);
    finishInjection();
    await scan;

    expect(executeScript).toHaveBeenLastCalledWith(expect.objectContaining({
      target: { tabId: tab.id }, world: 'MAIN', args: [url, 'example', expect.any(Number)],
    }));
    expect(sessionStore.getSnapshot(tab.id).videos).toEqual([expect.objectContaining({
      primaryUrl: link, selectedUrl: link, posterUrl: thumbnail,
      variants: [expect.objectContaining({ format: 'mov', readiness: 'ready', fileSizeBytes: 411_618 })],
    })]);
  });

  it.each(landingDomains)('collects videos across pages with the same listing API on %s', async (domain) => {
    const { bootstrapTabScan } = await import('../tab-coordinator');
    const { sessionStore } = await import('../session-store');
    const url = `https://${domain}/abc123`;
    const videos = Array.from({ length: 21 }, (_, index) => ({
      name: `動画 ${index + 1}.mp4`, isFolder: false, length: '12',
      m3u8Url: `https://vid.vidly.me/video-${index + 1}/playlist.m3u8`,
    }));
    const currentVideo = { ...videos[0]!, fileUrl: videos[0]!.m3u8Url, m3u8Url: undefined };
    const apiFetch = vi.fn(async (request: URL) => {
      const data = request.pathname.endsWith('/getInfo')
        ? { rules: { status: '0' }, info: { netDiskInfo: currentVideo, extraInfo: { externalLinks: 'def456' } } }
        : {
            total: 22,
            list: request.searchParams.get('pageNo') === '1' ? videos.slice(0, 20) : [
              videos[20], { ...videos[0], m3u8Url: 'https://vid.vidly.me.example.invalid/video.m3u8' },
            ],
          };
      return Response.json({ code: 0, data: { data } });
    });
    vi.stubGlobal('fetch', apiFetch);
    showLandingPage(url, [`${detailsEndpoint}?domain=${domain}&externalLinks=abc123&forceRedirect=`]);

    const scan = bootstrapTabScan({ ...tab, url } as chrome.tabs.Tab);
    await vi.advanceTimersByTimeAsync(0);
    finishInjection();
    await scan;

    expect(apiFetch.mock.calls.map(([request]) => request.searchParams.get('externalLinks')))
      .toEqual(['abc123', 'def456', 'def456']);
    expect(apiFetch.mock.calls.map(([request]) => request.searchParams.get('domain')))
      .toEqual([domain, domain, domain]);
    expect(apiFetch.mock.calls[0]![0].searchParams.get('forceRedirect')).toBe('');
    expect(apiFetch.mock.calls.slice(1).map(([request]) => request.searchParams.get('sortOrder')))
      .toEqual(['2', '2']);
    expect(sessionStore.getSnapshot(tab.id).videos).toEqual(videos.map((entry) => expect.objectContaining({
      filenameHint: entry.name, primaryUrl: entry.m3u8Url, durationSec: 12,
      variants: [expect.objectContaining({ format: 'hls', readiness: 'stream_manifest' })],
    })));
  });

  it.each([false, true])('does not collect a protected listing (content view: %s)', async (viewReady) => {
    const { bootstrapTabScan } = await import('../tab-coordinator');
    const { sessionStore } = await import('../session-store');
    const apiFetch = vi.fn(async () => Response.json({ code: 0, data: { rules: { status: '4' } } }));
    vi.stubGlobal('fetch', apiFetch);
    const url = 'https://gofile.guru/abc123';
    showLandingPage(url, [`${detailsEndpoint}?domain=gofile.guru&externalLinks=abc123&forceRedirect=`], !viewReady);

    const scan = bootstrapTabScan({ ...tab, url } as chrome.tabs.Tab);
    await vi.advanceTimersByTimeAsync(0);
    finishInjection();
    await scan;

    expect(apiFetch).toHaveBeenCalledTimes(viewReady ? 1 : 0);
    expect(sessionStore.getSnapshot(tab.id).videos).toEqual([]);
  });

  it('does not call the listing API based on matching page markup alone or an unrelated request', async () => {
    const { bootstrapTabScan } = await import('../tab-coordinator');
    const apiFetch = vi.fn();
    vi.stubGlobal('fetch', apiFetch);
    const url = 'https://stream.example.org/abc123';
    showLandingPage(url, [
      `${detailsEndpoint}?domain=other.example.org&externalLinks=abc123&forceRedirect=`,
      `${detailsEndpoint}?domain=stream.example.org&externalLinks=old456&forceRedirect=`,
      `${detailsEndpoint}?domain=stream.example.org&externalLinks=abc123&forceRedirect=&password=example`,
      `https://other.example.org/app-api/flow/land-page/getInfo?domain=stream.example.org&externalLinks=abc123&forceRedirect=`,
    ]);

    const scan = bootstrapTabScan({ ...tab, url } as chrome.tabs.Tab);
    await vi.advanceTimersByTimeAsync(0);
    finishInjection();
    await scan;

    expect(apiFetch).not.toHaveBeenCalled();
  });

  it('injects immediately, times out stalled injection, and allows rescanning cleanly', async () => {
    const { bootstrapTabScan, triggerTabRescan } = await import('../tab-coordinator');
    const { sessionStore } = await import('../session-store');

    const bootstrap = bootstrapTabScan(tab as chrome.tabs.Tab);
    await vi.advanceTimersByTimeAsync(0);
    expect(executeScript).toHaveBeenCalledWith(expect.objectContaining({
      target: { tabId: tab.id },
      injectImmediately: true,
    }));

    // Simulate a stalled injection that never settles within 10s
    await vi.advanceTimersByTimeAsync(10_000);
    await bootstrap;
    expect(sessionStore.getSnapshot(tab.id).scanStatus).toBe('error');

    // Subsequent rescan must not be wedged by the timed-out pending start
    sendToTab.mockResolvedValue({ ok: true });
    executeScript.mockResolvedValueOnce(undefined);
    await expect(triggerTabRescan(tab.id)).resolves.toBe(true);
    expect(sessionStore.getSnapshot(tab.id).scanStatus).toBe('scanning');
  });
});
