import { afterEach, describe, expect, it, vi } from 'vitest';
import { downloadAndAssembleHlsVod } from '../hls-saver';
import { createMediaBuffer } from '../media-buffer';

vi.mock('../media-buffer', () => ({ createMediaBuffer: vi.fn() }));
afterEach(() => { vi.clearAllMocks(); vi.unstubAllGlobals(); });

const manifest = '#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:10,\na.ts\n#EXTINF:10,\nb.ts\n#EXT-X-ENDLIST\n';
function setup() {
  const sink = { byteLimit: 1024, write: vi.fn(async () => {}), finish: vi.fn(async () => ({
    objectUrl: 'blob:hls', totalBytes: 4, dispose: vi.fn(async () => {}),
  })), abort: vi.fn(async () => {}) };
  vi.mocked(createMediaBuffer).mockResolvedValue(sink);
  const fetcher = vi.fn(async (url: string) => new Response(url.endsWith('.m3u8') ? manifest : new Uint8Array([1, 2])));
  vi.stubGlobal('fetch', fetcher);
  return { sink, fetcher };
}

describe('streamed HLS saving', () => {
  it('writes segments in order and returns temporary-file cleanup with the download', async () => {
    const { sink, fetcher } = setup();
    const result = await downloadAndAssembleHlsVod({ tabId: 0,
      manifestUrl: 'https://example.com/video.m3u8', signal: new AbortController().signal });
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      'https://example.com/video.m3u8', 'https://example.com/a.ts', 'https://example.com/b.ts',
    ]);
    expect(sink.write).toHaveBeenCalledTimes(2);
    expect(result.totalBytes).toBe(4);
    expect(result.dispose).toBe((await sink.finish.mock.results[0]!.value).dispose);
    expect(sink.abort).not.toHaveBeenCalled();
  });

  it('assembles a VOD playlist with 1259 segments', async () => {
    const { sink, fetcher } = setup();
    const segmentCount = 1259;
    const segments = Array.from({ length: segmentCount }, (_, index) => `#EXTINF:4,\n${index + 1}.ts`);
    const playlist = ['#EXTM3U', '#EXT-X-TARGETDURATION:4', ...segments, '#EXT-X-ENDLIST'].join('\n');
    fetcher.mockImplementation(async (url) => new Response(url.endsWith('.m3u8') ? playlist : new Uint8Array([1])));
    const onProgress = vi.fn();

    await downloadAndAssembleHlsVod({
      tabId: 0, manifestUrl: 'https://example.com/video.m3u8',
      signal: new AbortController().signal, onProgress,
    });

    expect(fetcher).toHaveBeenCalledTimes(segmentCount + 1);
    expect(fetcher.mock.lastCall?.[0]).toBe('https://example.com/1259.ts');
    expect(sink.write).toHaveBeenCalledTimes(segmentCount);
    expect(sink.finish).toHaveBeenCalledWith('video/mp2t');
    expect(onProgress).toHaveBeenLastCalledWith({
      completedSegments: segmentCount, totalSegments: segmentCount, bytesReceived: segmentCount,
    });
  });

  it('stops later requests and removes partial files if a segment fails', async () => {
    const { sink, fetcher } = setup();
    fetcher.mockImplementation(async (url) => new Response(url.endsWith('.m3u8') ? manifest : '',
      { status: url.endsWith('a.ts') ? 500 : 200 }));
    await expect(downloadAndAssembleHlsVod({ tabId: 0, manifestUrl: 'https://example.com/video.m3u8',
      signal: new AbortController().signal })).rejects.toThrow('HTTP 500');
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(sink.abort).toHaveBeenCalledOnce();
    expect(sink.finish).not.toHaveBeenCalled();
  });
});
