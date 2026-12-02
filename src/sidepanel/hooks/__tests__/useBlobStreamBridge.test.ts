import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PANEL_INSTANCE_ID } from '../../panel-instance';
import { BUFFERED_VIDEO_MAX_BYTES, PORT_NAMES, VIDEO_BLOB_MAX_BYTES } from '@shared/constants';

const hook = vi.hoisted(() => ({ cleanup: undefined as (() => void) | undefined }));
vi.mock('react', () => ({ useEffect: (effect: () => (() => void)) => { hook.cleanup = effect(); } }));
import { useBlobStreamBridge } from '../useBlobStreamBridge';

function event() {
  const listeners = new Set<(...args: any[]) => unknown>();
  return { addListener: (callback: (...args: any[]) => unknown) => listeners.add(callback),
    removeListener: (callback: (...args: any[]) => unknown) => listeners.delete(callback),
    emit: (...args: any[]) => [...listeners].map((callback) => callback(...args)), size: () => listeners.size };
}

describe('panel transfer isolation', () => {
  let connections: ReturnType<typeof event>;
  let messages: ReturnType<typeof event>;

  beforeEach(() => {
    connections = event(); messages = event();
    vi.stubGlobal('window', { setInterval, clearInterval });
    vi.stubGlobal('chrome', { runtime: { onConnect: connections, onMessage: messages, sendMessage: vi.fn(async () => {}) } });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array([1, 2, 3]),
      { headers: { 'content-type': 'video/mp4', 'content-length': '3' } })));
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:isolated');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    useBlobStreamBridge();
  });
  afterEach(() => { hook.cleanup?.(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  function connect(name = `${PORT_NAMES.BLOB_STREAM}:${PANEL_INSTANCE_ID}`) {
    const port = { name, onMessage: event(), onDisconnect: event(), postMessage: vi.fn() };
    connections.emit(port);
    return port;
  }

  it('ignores other panels rather than duplicating fetches or decoding their streams', () => {
    const response = vi.fn();
    expect(messages.emit({ channel: 'WIC_BG_TO_PANEL_RPC', type: 'PANEL_FETCH_HTTP_MEDIA_TO_OBJECT_URL', mediaMode: 'video',
      recipientPanelId: 'another-panel', tabId: 1, itemId: 'vid_1', transferId: 'one', url: 'https://example.com/a.mp4', maxBytes: 100 },
    {}, response)).toEqual([false]);
    expect(fetch).not.toHaveBeenCalled();
    expect(response).not.toHaveBeenCalled();
    expect(connect(`${PORT_NAMES.BLOB_STREAM}:another-panel`).onMessage.size()).toBe(0);
  });

  function fetchImage(maxBytes = 100) {
    const response = vi.fn();
    messages.emit({ channel: 'WIC_BG_TO_PANEL_RPC', type: 'PANEL_FETCH_HTTP_MEDIA_TO_OBJECT_URL',
      mediaMode: 'image', recipientPanelId: PANEL_INSTANCE_ID, tabId: 1, itemId: 'item_1',
      transferId: 'photo', url: 'https://cdn.v2ph.com/photos/example.jpg?signature=keep', maxBytes }, {}, response);
    return response;
  }

  function fetchVideo(maxBytes = VIDEO_BLOB_MAX_BYTES) {
    const response = vi.fn();
    messages.emit({ channel: 'WIC_BG_TO_PANEL_RPC', type: 'PANEL_FETCH_HTTP_MEDIA_TO_OBJECT_URL',
      mediaMode: 'video', recipientPanelId: PANEL_INSTANCE_ID, tabId: 1, itemId: 'vid_1',
      transferId: 'video', url: 'https://example.com/a.mp4', maxBytes }, {}, response);
    return response;
  }

  function fetchHls(manifestUrl: string) {
    const response = vi.fn();
    expect(messages.emit({ channel: 'WIC_BG_TO_PANEL_RPC', type: 'PANEL_FETCH_HTTP_MEDIA_TO_OBJECT_URL',
      mediaMode: 'video', recipientPanelId: PANEL_INSTANCE_ID, tabId: 1, itemId: 'vid_1', transferId: 'hls',
      url: manifestUrl, maxBytes: VIDEO_BLOB_MAX_BYTES, assembleHls: true }, {}, response)).toEqual([true]);
    return response;
  }

  function mockTemporaryMediaFile() {
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    const writer = {
      write: vi.fn(async (chunk: Uint8Array<ArrayBuffer>) => { chunks.push(chunk); }),
      close: vi.fn(async () => {}),
      abort: vi.fn(async () => {}),
    };
    const file = {
      createWritable: vi.fn(async () => writer),
      getFile: vi.fn(async () => new Blob(chunks)),
    };
    const directory = {
      getFileHandle: vi.fn(async () => file),
      removeEntry: vi.fn(async () => {}),
    };
    vi.stubGlobal('navigator', {
      storage: { getDirectory: async () => ({ getDirectoryHandle: async () => directory }) },
    });
    return { writer, directory };
  }

  it('fetches images with cookies and preserves their original bytes and MIME type', async () => {
    const bytes = new Uint8Array([255, 216, 255, 217]);
    vi.mocked(fetch).mockResolvedValueOnce(new Response(bytes, { headers: { 'content-type': 'image/jpeg' } }));
    const response = fetchImage();
    await vi.waitFor(() => expect(response).toHaveBeenCalled());
    expect(fetch).toHaveBeenCalledWith('https://cdn.v2ph.com/photos/example.jpg?signature=keep',
      expect.objectContaining({ credentials: 'include', signal: expect.any(AbortSignal) }));
    const blob = vi.mocked(URL.createObjectURL).mock.calls[0]![0] as Blob;
    expect(blob.type).toBe('image/jpeg');
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(bytes);
    expect(response).toHaveBeenCalledWith({ ok: true, data: expect.objectContaining({
      mode: 'object_url', mimeType: 'image/jpeg', totalBytes: bytes.length,
    }) });
    messages.emit({ channel: 'WIC_BG_TO_PANEL_RPC', type: 'PANEL_REVOKE_OBJECT_URL',
      objectUrl: 'blob:isolated' }, {}, vi.fn());
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:isolated');
  });

  it('assembles an HLS request into one video and disposes it after the download', async () => {
    const { directory } = mockTemporaryMediaFile();
    const manifestUrl = 'https://example.com/video.m3u8';
    const manifest = '#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:10,\na.ts\n#EXTINF:10,\nb.ts\n#EXT-X-ENDLIST';
    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response(manifest))
      .mockResolvedValueOnce(new Response(new Uint8Array([1, 2])))
      .mockResolvedValueOnce(new Response(new Uint8Array([3, 4])));
    const response = fetchHls(manifestUrl);

    await vi.waitFor(() => expect(response).toHaveBeenCalledWith({ ok: true, data: {
      mode: 'object_url', objectUrl: 'blob:isolated', finalUrl: manifestUrl, mimeType: 'video/mp2t',
      totalBytes: 4, containerExtension: '.ts',
    } }));
    expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).toEqual([manifestUrl, 'https://example.com/a.ts', 'https://example.com/b.ts']);
    const blob = vi.mocked(URL.createObjectURL).mock.calls[0]![0] as Blob;
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]));
    messages.emit({ channel: 'WIC_BG_TO_PANEL_RPC', type: 'PANEL_REVOKE_OBJECT_URL',
      objectUrl: 'blob:isolated' }, {}, vi.fn());
    expect(directory.removeEntry).toHaveBeenCalledOnce();
  });

  it('streams HLS past the HTTP video limit when a temporary file is available', async () => {
    const { writer } = mockTemporaryMediaFile();
    const manifest = '#EXTM3U\n#EXTINF:10,\nlarge.ts\n#EXTINF:10,\nlast.ts\n#EXT-X-ENDLIST';
    // Model a large chunk at the buffer boundary without allocating a gigabyte in the test.
    const large = new Uint8Array([1]);
    Object.defineProperty(large, 'byteLength', { value: VIDEO_BLOB_MAX_BYTES });
    const largeSegment = new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(large);
      controller.close();
    } });
    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response(manifest))
      .mockResolvedValueOnce(new Response(largeSegment))
      .mockResolvedValueOnce(new Response(new Uint8Array([2])));

    const response = fetchHls('https://example.com/large.m3u8');
    await vi.waitFor(() => expect(response).toHaveBeenCalledWith({ ok: true, data: expect.objectContaining({
      totalBytes: VIDEO_BLOB_MAX_BYTES + 1,
    }) }));
    expect(writer.write).toHaveBeenCalledTimes(2);
    expect(writer.close).toHaveBeenCalledOnce();
  });

  it('reports temporary storage exhaustion during HLS assembly and clears the partial file', async () => {
    const { writer, directory } = mockTemporaryMediaFile();
    writer.write.mockRejectedValueOnce(new DOMException('Quota reached', 'QuotaExceededError'));
    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response('#EXTM3U\n#EXTINF:10,\na.ts\n#EXT-X-ENDLIST'))
      .mockResolvedValueOnce(new Response(new Uint8Array([1])));

    const response = fetchHls('https://example.com/video.m3u8');
    await vi.waitFor(() => expect(response).toHaveBeenCalledWith(expect.objectContaining({
      ok: false, code: 'FILE_NO_SPACE',
    })));
    expect(writer.abort).toHaveBeenCalledOnce();
    expect(directory.removeEntry).toHaveBeenCalledOnce();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it.each([
    [403, 'text/plain', 'HTTP_403'],
    [200, 'text/html; charset=utf-8', 'HTML_RESPONSE'],
  ])('rejects image error responses (%s, %s) without creating a file', async (status, mime, code) => {
    const cancel = vi.fn();
    vi.mocked(fetch).mockResolvedValueOnce(new Response(new ReadableStream({ cancel }),
      { status, headers: { 'content-type': mime } }));
    const response = fetchImage();
    await vi.waitFor(() => expect(response).toHaveBeenCalled());
    expect(response).toHaveBeenCalledWith(expect.objectContaining({ ok: false, code }));
    expect(cancel).toHaveBeenCalledOnce();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it('stops buffering images at the byte limit even without Content-Length', async () => {
    const cancel = vi.fn();
    vi.mocked(fetch).mockResolvedValueOnce(new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array([1, 2, 3])); }, cancel,
    }), { headers: { 'content-type': 'image/jpeg' } }));
    const response = fetchImage(2);
    await vi.waitFor(() => expect(response).toHaveBeenCalled());
    expect(response).toHaveBeenCalledWith(expect.objectContaining({ ok: true,
      data: expect.objectContaining({ mode: 'direct_url_fallback' }) }));
    expect(cancel).toHaveBeenCalledOnce();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it('acknowledges bounded chunks and exposes only the completed stream to its owner', () => {
    const port = connect();
    port.onMessage.emit({ type: 'BLOB_STREAM_INIT', transferId: 'one', totalBytes: 3, mimeType: 'video/mp4' });
    expect(port.postMessage).toHaveBeenLastCalledWith({ type: 'BLOB_STREAM_ACK', transferId: 'one', index: -1 });
    port.onMessage.emit({ type: 'BLOB_STREAM_CHUNK', transferId: 'one', index: 0, base64Chunk: 'AQID' });
    expect(port.postMessage).toHaveBeenLastCalledWith({ type: 'BLOB_STREAM_ACK', transferId: 'one', index: 0 });
    port.onMessage.emit({ type: 'BLOB_STREAM_COMPLETE', transferId: 'one' });
    const response = vi.fn();
    messages.emit({ channel: 'WIC_BG_TO_PANEL_RPC', type: 'PANEL_CREATE_OBJECT_URL_FROM_TRANSFER',
      recipientPanelId: PANEL_INSTANCE_ID, transferId: 'one' }, {}, response);
    expect(response).toHaveBeenCalledWith({ ok: true, data: 'blob:isolated' });
  });

  it('rejects incomplete transfers promptly when the source tab disconnects', () => {
    const port = connect();
    port.onMessage.emit({ type: 'BLOB_STREAM_INIT', transferId: 'one', totalBytes: 3 });
    const response = vi.fn();
    messages.emit({ channel: 'WIC_BG_TO_PANEL_RPC', type: 'PANEL_CREATE_OBJECT_URL_FROM_TRANSFER',
      recipientPanelId: PANEL_INSTANCE_ID, transferId: 'one' }, {}, response);
    port.onDisconnect.emit();
    expect(response).toHaveBeenCalledWith(expect.objectContaining({ ok: false }));
  });

  it('saves a video above the memory limit from its first HTTP response', async () => {
    const { writer, directory } = mockTemporaryMediaFile();
    const chunk = new Uint8Array(1024 * 1024);
    const lastByte = new Uint8Array([62]);
    const totalBytes = BUFFERED_VIDEO_MAX_BYTES + lastByte.byteLength;
    let remaining = BUFFERED_VIDEO_MAX_BYTES;
    const body = new ReadableStream({
      pull(controller) {
        if (remaining > 0) {
          controller.enqueue(chunk);
          remaining -= chunk.byteLength;
        } else {
          controller.enqueue(lastByte);
          controller.close();
        }
      },
    });
    vi.mocked(fetch).mockResolvedValueOnce(new Response(body, {
      headers: { 'content-type': 'video/mp4', 'content-length': String(totalBytes) },
    }));

    const response = fetchVideo();
    await vi.waitFor(() => expect(response).toHaveBeenCalledWith({
      ok: true, data: expect.objectContaining({ mode: 'object_url', objectUrl: 'blob:isolated', totalBytes }),
    }));
    expect(fetch).toHaveBeenCalledOnce();
    expect(writer.write).toHaveBeenLastCalledWith(lastByte);
    expect(writer.close).toHaveBeenCalledOnce();
    const blob = vi.mocked(URL.createObjectURL).mock.calls[0]![0] as Blob;
    expect(blob.size).toBe(totalBytes);
    expect(blob.type).toBe('video/mp4');
    expect(directory.removeEntry).not.toHaveBeenCalled();

    messages.emit({ channel: 'WIC_BG_TO_PANEL_RPC', type: 'PANEL_REVOKE_OBJECT_URL',
      objectUrl: 'blob:isolated' }, {}, vi.fn());
    await vi.waitFor(() => expect(directory.removeEntry).toHaveBeenCalledOnce());
  });

  it('removes the temporary file when the video save is canceled during finalization', async () => {
    const { writer, directory } = mockTemporaryMediaFile();
    let finishFile!: () => void;
    writer.close.mockImplementation(() => new Promise<void>((resolve) => { finishFile = resolve; }));
    vi.mocked(fetch).mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3]), {
      headers: { 'content-type': 'video/mp4' },
    }));

    const response = fetchVideo();
    await vi.waitFor(() => expect(writer.close).toHaveBeenCalledOnce());
    messages.emit({ channel: 'WIC_BG_TO_PANEL_RPC', type: 'PANEL_ABORT_HTTP_FETCH',
      transferId: 'video' }, {}, vi.fn());
    finishFile();

    await vi.waitFor(() => expect(response).toHaveBeenCalledWith(
      expect.objectContaining({ ok: false, code: 'USER_CANCELED' }),
    ));
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:isolated');
    expect(directory.removeEntry).toHaveBeenCalledOnce();
  });

  it('cancels a response above the video size limit before opening a temporary file', async () => {
    const { directory } = mockTemporaryMediaFile();
    const cancel = vi.fn();
    vi.mocked(fetch).mockResolvedValueOnce(new Response(new ReadableStream({ cancel }),
      { headers: { 'content-type': 'video/mp4', 'content-length': String(VIDEO_BLOB_MAX_BYTES + 1) } }));
    const response = fetchVideo();
    await vi.waitFor(() => expect(response).toHaveBeenCalled());
    expect(response).toHaveBeenCalledWith(expect.objectContaining({ ok: true, data: expect.objectContaining({ mode: 'direct_url_fallback' }) }));
    expect(cancel).toHaveBeenCalledOnce();
    expect(directory.getFileHandle).not.toHaveBeenCalled();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });
});
