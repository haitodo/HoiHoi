import { describe, expect, it } from 'vitest';
import { getXPhotoHighResolutionUrl, isXProfilePhotoPage } from '../x-photo-utils';

describe('X profile photos', () => {
  it('recognizes photo galleries on X and Twitter', () => {
    expect(isXProfilePhotoPage('https://x.com/example/media?filter=photo')).toBe(true);
    expect(isXProfilePhotoPage('https://twitter.com/example/media')).toBe(true);
    expect(isXProfilePhotoPage('https://x.com/example/media?filter=video')).toBe(false);
    expect(isXProfilePhotoPage('https://x.com/example/status/123/photo/1')).toBe(false);
    expect(isXProfilePhotoPage('https://example.com/example/media?filter=photo')).toBe(false);
  });

  it('changes the rendition while retaining the format and other parameters', () => {
    expect(getXPhotoHighResolutionUrl('https://pbs.twimg.com/media/Photo_1?format=webp&name=small&other=value'))
      .toBe('https://pbs.twimg.com/media/Photo_1?format=webp&name=4096x4096&other=value');
    expect(getXPhotoHighResolutionUrl('https://pbs.twimg.com/media/Photo-2.jpg:large'))
      .toBe('https://pbs.twimg.com/media/Photo-2.jpg?name=4096x4096');
    const original = 'https://pbs.twimg.com/media/Photo-2?format=png&name=orig';
    expect(getXPhotoHighResolutionUrl(original)).toBe(original);
  });

  it('ignores avatars, video thumbnails and other hosts', () => {
    expect(getXPhotoHighResolutionUrl('https://pbs.twimg.com/profile_images/123/avatar_normal.jpg')).toBeNull();
    expect(getXPhotoHighResolutionUrl('https://pbs.twimg.com/ext_tw_video_thumb/123/pu/img/thumb.jpg')).toBeNull();
    expect(getXPhotoHighResolutionUrl('https://example.com/media/Photo_1?format=jpg&name=small')).toBeNull();
  });
});
