// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ImageItem, ItemDownloadState, TabSessionSnapshot, VideoItem, VideoVariant } from '@shared/types';
import { App } from '../App';

const panel = vi.hoisted(() => ({
  snapshot: null as TabSessionSnapshot | null,
  triggerRescan: vi.fn(),
  toggleSelection: vi.fn(),
  selectAllVisible: vi.fn(),
  deselectVisible: vi.fn(),
  clearAllSelection: vi.fn(),
  enqueueDownloads: vi.fn(),
}));

vi.mock('../hooks/useActiveTabId', () => ({
  useActiveTabId: () => ({ activeTabId: panel.snapshot?.tabId ?? null, isPinned: false }),
}));
vi.mock('../hooks/useTabSession', () => ({ useTabSession: () => panel }));
vi.mock('../hooks/usePanelActivity', () => ({ usePanelActivity: () => true }));
vi.mock('../hooks/useBlobStreamBridge', () => ({ useBlobStreamBridge: () => {} }));

// Happy DOM has no measured viewport. Render all rows so the real cards can receive clicks.
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 200,
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, key: index, start: index * 200 })),
    measureElement: () => {},
  }),
}));

function image(order: number, name: string, width: number | null, height = width): ImageItem {
  const url = `https://example.com/${name}.jpg`;
  return {
    itemId: `item_${order}`,
    primaryUrl: url,
    selectedUrl: url,
    variants: [{ url, roles: ['src'], descriptors: [], format: 'jpeg', naturalWidth: width, naturalHeight: height }],
    sources: ['img'],
    occurrenceCount: 1,
    firstSeenOrder: order,
  };
}

function video(order: number, filename: string, durationSec: number | null, variant: Partial<VideoVariant> = {}): VideoItem {
  const url = `https://example.com/${filename}`;
  return {
    itemId: `vid_${order}`,
    primaryUrl: url,
    selectedUrl: url,
    durationSec,
    variants: [{
      url,
      format: 'mp4',
      deliveryType: 'direct',
      readiness: 'ready',
      roles: ['src'],
      descriptors: [],
      videoWidth: null,
      videoHeight: null,
      fileSizeBytes: null,
      ...variant,
    }],
    sources: ['video-element'],
    occurrenceCount: 1,
    firstSeenOrder: order,
  };
}

describe('side panel media views', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const preferences = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => preferences.get(key) ?? null,
      setItem: (key: string, value: string) => preferences.set(key, value),
    });
    vi.clearAllMocks();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  function render(overrides: Partial<TabSessionSnapshot>) {
    panel.snapshot = {
      tabId: 1,
      revision: 1,
      scanEpoch: 1,
      scanStatus: 'watching',
      items: [],
      videos: [],
      selectedIds: [],
      selectedVideoIds: [],
      downloads: {},
      ...overrides,
    };
    act(() => root.render(<App />));
  }

  function clickButton(text: string, selector = 'button') {
    const button = [...container.querySelectorAll<HTMLButtonElement>(selector)]
      .find((candidate) => !candidate.closest('[hidden]') && candidate.textContent?.includes(text));
    expect(button).toBeDefined();
    act(() => button!.click());
  }

  it('disables repeat saves and counts only available images in the batch download button', () => {
    const saved = image(1, 'saved', 800);
    const next = image(2, 'next', 800);
    const items = [saved, next];
    const selectedIds = items.map(({ itemId }) => itemId);
    const completed: ItemDownloadState = {
      itemId: saved.itemId, targetUrl: saved.selectedUrl, status: 'completed', retryable: false, updatedAt: 1,
    };
    const downloads = { [saved.itemId]: completed };
    render({ items, selectedIds, downloads });

    const savedButton = container.querySelector<HTMLButtonElement>('button[title="保存済み"]');
    expect(savedButton?.disabled).toBe(true);
    clickButton('ダウンロード (1)');
    expect(panel.enqueueDownloads).toHaveBeenCalledWith([next.itemId]);

    render({ items, selectedIds, downloads: {
      ...downloads,
      [next.itemId]: { ...completed, itemId: next.itemId, targetUrl: next.selectedUrl, status: 'starting' },
    } });
    expect(container.querySelector<HTMLButtonElement>('button[title="保存処理中"]')?.disabled).toBe(true);
    clickButton('ダウンロード (0)');
    expect(panel.enqueueDownloads).toHaveBeenCalledOnce();
  });

  it('can request a rescan while the panel is still searching for images', () => {
    render({ scanStatus: 'scanning' });
    expect(container.textContent).toContain('画像を探しています...');
    clickButton('再スキャン');
    expect(panel.triggerRescan).toHaveBeenCalledOnce();

    render({ scanStatus: 'restricted' });
    clickButton('再スキャン');
    expect(panel.triggerRescan).toHaveBeenCalledOnce();
  });

  it('keeps selection and scan actions accessible with collapsed options and 500 px defaults on both axes', () => {
    const matching = image(1, 'matching', 500);
    const tooNarrow = image(2, 'too-narrow', 499, 800);
    const tooShort = image(3, 'too-short', 800, 499);
    render({ items: [matching, tooNarrow, tooShort], selectedIds: [matching.itemId] });

    const optionsToggle = container.querySelector<HTMLButtonElement>('.panel-options-toggle')!;
    const options = document.getElementById(optionsToggle.getAttribute('aria-controls')!)!;
    const thumbnails = () => [...container.querySelectorAll<HTMLImageElement>('img[alt="Thumbnail"]')]
      .map((img) => img.src);
    expect(optionsToggle.getAttribute('aria-expanded')).toBe('false');
    expect(options.hidden).toBe(true);
    expect(container.querySelector('.scan-toolbar')).not.toBeNull();
    expect(container.querySelectorAll('.scan-action-btn')).toHaveLength(3);
    expect(thumbnails()).toEqual([matching.selectedUrl]);

    clickButton('表示中を全選択 (1件)');
    expect(panel.selectAllVisible).toHaveBeenCalledWith([matching.itemId], 'image');
    clickButton('ダウンロード (1)');
    expect(panel.enqueueDownloads).toHaveBeenCalledWith([matching.itemId]);

    clickButton('フィルター・設定');
    expect(optionsToggle.getAttribute('aria-expanded')).toBe('true');
    expect(options.hidden).toBe(false);
    expect(container.querySelector<HTMLInputElement>('input[aria-label="最小幅"]')!.value).toBe('500');
    expect(container.querySelector<HTMLInputElement>('input[aria-label="最小高"]')!.value).toBe('500');
    expect(container.querySelectorAll('.scan-action-btn')).toHaveLength(3);
    clickButton('フィルター・設定');
    expect(options.hidden).toBe(true);

    render({ items: [tooNarrow, tooShort] });
    expect(thumbnails()).toEqual([]);
    clickButton('フィルターをクリア');
    expect(thumbnails()).toEqual([tooNarrow.selectedUrl, tooShort.selectedUrl]);

    act(() => root.unmount());
    root = createRoot(container);
    render({ items: [tooNarrow, tooShort] });
    expect(thumbnails()).toEqual([tooNarrow.selectedUrl, tooShort.selectedUrl]);
  });

  it('applies saved width filters to the list, selection, and batch download', () => {
    localStorage.setItem('wic_filter_preferences', JSON.stringify({
      minWidth: 600, minHeight: null, formats: ['jpeg'], includeUnknownDimensions: false,
      urlQuery: 'a previous search',
    }));
    localStorage.setItem('wic_sort_order', 'filename_asc');
    const images = [
      image(1, 'small', 300, null), image(2, 'frame10', 800, null), image(3, 'frame1', null), image(4, 'frame2', 800),
    ];
    render({ items: images, selectedIds: ['item_1', 'item_2', 'item_3'] });

    const visibleImages = () => [...container.querySelectorAll<HTMLImageElement>('img[src^="https://example.com/"]')]
      .map((img) => img.src);
    expect(visibleImages()).toEqual([images[3]!.selectedUrl, images[1]!.selectedUrl]);
    expect(container.textContent).toContain('条件外 2件');

    expect(container.textContent).toContain('寸法不明のため判定できない画像: 1件');
    clickButton('ダウンロード (1)');
    expect(panel.enqueueDownloads).toHaveBeenCalledWith(['item_2']);

    // Unknown-dimension images can be toggled directly without opening settings.
    act(() => container.querySelector<HTMLInputElement>('.scan-unknown-toggle input[type="checkbox"]')!.click());
    expect(visibleImages()).toEqual([images[2]!.selectedUrl, images[3]!.selectedUrl, images[1]!.selectedUrl]);
    expect(JSON.parse(localStorage.getItem('wic_filter_preferences')!)).toEqual({
      minWidth: 600, minHeight: null, formats: ['jpeg'], includeUnknownDimensions: true,
    });
    const unknown = container.querySelector<HTMLInputElement>('input[aria-label="ダウンロード対象として選択"]')!;
    expect(unknown.disabled).toBe(true);
    expect(unknown.checked).toBe(false);
    clickButton('表示中を全選択 (2件)');
    expect(panel.selectAllVisible).toHaveBeenCalledWith(['item_4', 'item_2'], 'image');

    clickButton('フィルター・設定');
    expect(container.querySelectorAll('.scan-unknown-banner')).toHaveLength(1);
    clickButton('表示中を解除');
    expect(panel.deselectVisible).toHaveBeenCalledWith(['item_2'], 'image');

    const minimum = container.querySelector<HTMLInputElement>('input[aria-label="最小幅"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(minimum, '900');
      minimum.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(visibleImages()).toEqual([images[2]!.selectedUrl]);
    clickButton('ダウンロード (0)');
    expect(panel.enqueueDownloads).toHaveBeenCalledOnce();
    clickButton('全解除');
    expect(panel.clearAllSelection).toHaveBeenCalledWith('image');
  });

  it('hides the previous page’s images and selection when the tab navigates', () => {
    render({ scanStatus: 'stale', items: [image(1, 'previous-page', 800)], selectedIds: ['item_1'] });
    expect(container.querySelector('img[src="https://example.com/previous-page.jpg"]')).toBeNull();
    expect(container.querySelector('.selection-toolbar')).toBeNull();
    expect(container.textContent).toContain('再スキャンを試行');
  });

  it('keeps the video duration boundaries and sorts resolution hints before unknown values', () => {
    localStorage.setItem('wic_media_mode', 'video');
    localStorage.setItem('wic_video_filter_preferences', JSON.stringify({ durationRange: 'medium' }));
    localStorage.setItem('wic_video_sort_order', 'resolution_desc');
    render({ videos: [
      video(1, 'low.mp4', 60, { videoWidth: 640, videoHeight: 480 }),
      video(2, 'descriptor-360p.mp4', 120, { descriptors: ['1080p'] }),
      video(3, 'in-url-1080p.mp4', 600),
      video(4, 'unknown-resolution.mp4', 120),
      video(5, 'unknown-duration.mp4', null),
      video(6, 'too-long.mp4', 601),
    ] });

    const visibleNames = () => [...container.querySelectorAll('[title^="https://example.com/"]')]
      .map((node) => node.textContent);
    expect(visibleNames()).toEqual(['descriptor-360p.mp4', 'in-url-1080p.mp4', 'low.mp4', 'unknown-resolution.mp4']);
    clickButton('フィルター・設定');
    expect(container.textContent).toContain('画質・長さ未取得の動画が 1 件非表示です');

    const sort = container.querySelector<HTMLOptionElement>('option[value="resolution_asc"]')!.closest('select')!;
    act(() => {
      sort.value = 'resolution_asc';
      sort.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(visibleNames()).toEqual(['low.mp4', 'descriptor-360p.mp4', 'in-url-1080p.mp4', 'unknown-resolution.mp4']);
    expect(localStorage.getItem('wic_video_sort_order')).toBe('resolution_asc');
  });

  it('selects downloadable videos in display order and resets the Shift anchor on mode and tab changes', () => {
    localStorage.setItem('wic_media_mode', 'video');
    localStorage.setItem('wic_video_sort_order', 'position_desc');
    const videos = [
      video(1, 'first.mp4', 20),
      video(2, 'stream.mpd', 20, { readiness: 'stream_manifest', deliveryType: 'adaptive_dash', format: 'dash' }),
      video(3, 'last.mp4', 20),
    ];
    render({ videos });

    function clickVideoCheckbox(index: number, shiftKey = false) {
      const checkbox = container.querySelectorAll<HTMLInputElement>('input[title="ダウンロード対象として選択"]')[index];
      expect(checkbox).toBeDefined();
      act(() => checkbox!.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey })));
    }

    clickButton('表示中を全選択 (2件)');
    clickVideoCheckbox(1);
    expect(panel.toggleSelection).toHaveBeenLastCalledWith('vid_1', 'video');
    clickVideoCheckbox(0, true);
    expect(panel.selectAllVisible.mock.calls).toEqual([
      [['vid_3', 'vid_1'], 'video'],
      [['vid_3', 'vid_1'], 'video'],
    ]);

    clickButton('画像', '[role="tab"]');
    clickButton('動画', '[role="tab"]');
    clickVideoCheckbox(1, true);
    expect(panel.toggleSelection).toHaveBeenLastCalledWith('vid_1', 'video');

    render({ tabId: 2, videos });
    clickVideoCheckbox(0, true);
    expect(panel.toggleSelection.mock.calls).toEqual([
      ['vid_1', 'video'], ['vid_1', 'video'], ['vid_3', 'video'],
    ]);
    expect(panel.selectAllVisible).toHaveBeenCalledTimes(2);
  });

  it('selects HLS videos individually and with the visible list, and queues them for saving', () => {
    localStorage.setItem('wic_media_mode', 'video');
    const hls = { readiness: 'stream_manifest', deliveryType: 'adaptive_hls', format: 'hls' } as const;
    const videos = [
      video(1, 'clip.m3u8', 20, hls),
      video(2, 'clip.mp4', 20),
      { ...video(3, 'live.m3u8', null, hls), isLive: true },
    ];
    render({ videos });

    const [hlsCheckbox] = container.querySelectorAll<HTMLInputElement>('input[title="ダウンロード対象として選択"]');
    expect(hlsCheckbox?.closest('.media-card')?.textContent).toContain('clip.m3u8');
    act(() => hlsCheckbox!.click());
    expect(panel.toggleSelection).toHaveBeenCalledWith('vid_1', 'video');

    clickButton('表示中を全選択 (2件)');
    expect(panel.selectAllVisible).toHaveBeenCalledWith(['vid_1', 'vid_2'], 'video');

    clickButton('結合保存');
    expect(panel.enqueueDownloads).toHaveBeenLastCalledWith(['vid_1']);
    render({ videos, selectedVideoIds: ['vid_1', 'vid_2'] });
    clickButton('ダウンロード (2)');
    expect(panel.enqueueDownloads).toHaveBeenLastCalledWith(['vid_1', 'vid_2']);
  });

  it('automatically selects scanned images by default, and can be toggled off via checkbox', () => {
    const images = [image(1, 'auto1', 800), image(2, 'auto2', 800)];
    render({ items: images, selectedIds: [] });

    expect(panel.selectAllVisible).toHaveBeenCalledWith(['item_1', 'item_2'], 'image');
    panel.selectAllVisible.mockClear();

    clickButton('フィルター・設定');
    const label = [...container.querySelectorAll('label')].find((l) => l.textContent?.includes('スキャン時に全選択'));
    expect(label).toBeDefined();
    const autoSelectCheckbox = label!.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(autoSelectCheckbox).toBeDefined();
    expect(autoSelectCheckbox!.checked).toBe(true);

    act(() => autoSelectCheckbox!.click());
    expect(localStorage.getItem('wic_image_auto_select_all')).toBe('false');

    const newImages = [image(3, 'auto3', 800)];
    render({ scanEpoch: 2, items: newImages, selectedIds: [] });
    expect(panel.selectAllVisible).not.toHaveBeenCalled();
  });

  it('shows bottom-left scroll edge controls in both image and video grids when scrollable', () => {
    const images = Array.from({ length: 10 }, (_, idx) => image(idx + 1, `img${idx + 1}`, 800));
    const videos = Array.from({ length: 10 }, (_, idx) => video(idx + 1, `vid${idx + 1}.mp4`, 30));
    render({ items: images, videos });

    const getScrollContainer = () =>
      [...container.querySelectorAll<HTMLDivElement>('div')].find(
        (el) => el.style.overflowY === 'auto',
      )!;

    const imageScrollEl = getScrollContainer();
    expect(imageScrollEl).toBeDefined();
    Object.defineProperty(imageScrollEl, 'clientHeight', { value: 400, configurable: true });
    Object.defineProperty(imageScrollEl, 'scrollHeight', { value: 2000, configurable: true });
    const scrollToMock = vi.fn();
    imageScrollEl.scrollTo = scrollToMock as unknown as typeof imageScrollEl.scrollTo;

    act(() => {
      imageScrollEl.dispatchEvent(new Event('scroll'));
    });

    const bottomBtn = container.querySelector<HTMLButtonElement>('button[aria-label="一番下へ移動"]');
    expect(bottomBtn).not.toBeNull();
    act(() => bottomBtn!.click());
    expect(scrollToMock).toHaveBeenCalledWith({ top: 1600, behavior: 'smooth' });

    // Switch to video mode and verify VideoGrid also provides scroll edge controls
    clickButton('動画', '[role="tab"]');
    const videoScrollEl = getScrollContainer();
    Object.defineProperty(videoScrollEl, 'clientHeight', { value: 400, configurable: true });
    Object.defineProperty(videoScrollEl, 'scrollHeight', { value: 2000, configurable: true });
    const videoScrollToMock = vi.fn();
    videoScrollEl.scrollTo = videoScrollToMock as unknown as typeof videoScrollEl.scrollTo;

    act(() => {
      videoScrollEl.dispatchEvent(new Event('scroll'));
    });

    const videoBottomBtn = container.querySelector<HTMLButtonElement>('button[aria-label="一番下へ移動"]');
    expect(videoBottomBtn).not.toBeNull();
    act(() => videoBottomBtn!.click());
    expect(videoScrollToMock).toHaveBeenCalledWith({ top: 1600, behavior: 'smooth' });
  });

  it('scales image thumbnails to card width in medium and large modes without leaving oversized empty frames', () => {
    render({ items: [image(1, 'sample', 800, 600)] });
    clickButton('フィルター・設定');
    const sizeButtons = '[role="group"][aria-label="表示サイズ"] button';

    clickButton('中', sizeButtons);
    const mediumImg = container.querySelector<HTMLImageElement>('img[alt="Thumbnail"]')!;
    expect(mediumImg.style.width).toBe('100%');
    expect(mediumImg.style.height).toBe('100%');
    expect(mediumImg.style.objectFit).toBe('contain');

    clickButton('大', sizeButtons);
    const largeImg = container.querySelector<HTMLImageElement>('img[alt="Thumbnail"]')!;
    expect(largeImg.style.width).toBe('100%');
    expect(largeImg.style.height).toBe('auto');
    expect(largeImg.style.maxHeight).toBe('460px');
    expect(largeImg.style.objectFit).toBe('contain');
    expect(largeImg.parentElement!.style.height).toBe('');
    expect(largeImg.parentElement!.style.maxHeight).toBe('460px');
  });

  it('shows X photos with unmeasured high-resolution variants under the default size filter', () => {
    const thumbnail = 'https://pbs.twimg.com/media/Photo?format=jpg&name=small';
    const highResolution = 'https://pbs.twimg.com/media/Photo?format=jpg&name=4096x4096';
    const photo = image(1, 'photo', null);
    photo.primaryUrl = thumbnail;
    photo.selectedUrl = highResolution;
    photo.variants = [
      { ...photo.variants[0]!, url: highResolution, roles: ['link-target'] },
      { ...photo.variants[0]!, url: thumbnail, naturalWidth: 680, naturalHeight: 453 },
    ];
    render({ pageUrl: 'https://x.com/example/media?filter=photo', items: [photo] });

    expect(container.querySelector<HTMLImageElement>('img[alt="Thumbnail"]')?.src).toBe(thumbnail);
    expect(container.querySelector<HTMLSelectElement>('.card-variant-select')?.value).toBe(highResolution);
    expect(panel.selectAllVisible).toHaveBeenCalledExactlyOnceWith([photo.itemId], 'image');

    const allowUnmeasured = container.querySelector<HTMLInputElement>('.scan-unknown-select-toggle input')!;
    expect(allowUnmeasured.checked).toBe(true);
    act(() => allowUnmeasured.click());
    expect(container.querySelector('img[alt="Thumbnail"]')).toBeNull();
    expect(localStorage.getItem('wic_filter_preferences')).toBeNull();
  });

  it('applies a custom size filter to X photos', () => {
    localStorage.setItem('wic_filter_preferences', JSON.stringify({ minWidth: 1000, minHeight: 500 }));
    render({ pageUrl: 'https://x.com/example/media?filter=photo', items: [image(1, 'unmeasured', null)] });

    expect(container.querySelector('img[alt="Thumbnail"]')).toBeNull();
    expect(panel.selectAllVisible).not.toHaveBeenCalled();
  });

  it('allows selecting unknown-dimension images per page without changing saved size filters', () => {
    const unknown1 = image(1, 'album1', null);
    const unknown2 = image(2, 'album2', null);
    const smallKnown = image(3, 'icon', 100, 100);
    render({ tabId: 1, scanEpoch: 1, items: [unknown1, unknown2, smallKnown], selectedIds: [] });

    const thumbnails = () => [...container.querySelectorAll<HTMLImageElement>('img[alt="Thumbnail"]')]
      .map((img) => img.src);

    expect(thumbnails()).toEqual([]);
    expect(panel.selectAllVisible).not.toHaveBeenCalled();
    expect(container.textContent).toContain('寸法不明のため判定できない画像: 2件');

    // Enabling per-page unknown selection from the empty view reveals & unlocks only unknown items (keeps 100x100 filtered out).
    clickButton('このページで未確認画像を表示・選択');
    expect(thumbnails()).toEqual([unknown1.selectedUrl, unknown2.selectedUrl]);
    expect(panel.selectAllVisible).toHaveBeenCalledWith([unknown1.itemId, unknown2.itemId], 'image');
    expect(localStorage.getItem('wic_filter_preferences')).toBeNull();

    const checkboxes = [...container.querySelectorAll<HTMLInputElement>('input[aria-label="ダウンロード対象として選択"]')];
    expect(checkboxes).toHaveLength(2);
    expect(checkboxes.every((cb) => !cb.disabled)).toBe(true);

    panel.selectAllVisible.mockClear();
    clickButton('表示中を全選択 (2件)');
    expect(panel.selectAllVisible).toHaveBeenCalledWith([unknown1.itemId, unknown2.itemId], 'image');

    // Switching to another tab keeps the default 500x500 safety guard intact.
    const otherUnknown = image(4, 'other-site', null);
    render({ tabId: 2, scanEpoch: 1, items: [otherUnknown], selectedIds: [] });
    expect(thumbnails()).toEqual([]);

    // Switching back to tab 1 preserves the per-page override for that scan.
    render({ tabId: 1, scanEpoch: 1, items: [unknown1, unknown2, smallKnown], selectedIds: [] });
    expect(thumbnails()).toEqual([unknown1.selectedUrl, unknown2.selectedUrl]);

    // A fresh scan epoch on the same tab resets the temporary override.
    render({ tabId: 1, scanEpoch: 2, items: [unknown1, unknown2, smallKnown], selectedIds: [] });
    expect(thumbnails()).toEqual([]);
  });
});
