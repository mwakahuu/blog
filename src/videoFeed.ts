import type { ShopProduct, VideoItem } from './types';

export type VideoFeedEntry =
  | { type: 'video'; video: VideoItem; videoNumber: number }
  | { type: 'product'; product: ShopProduct; afterVideoId: string };

export const buildVideoFeed = (
  videos: VideoItem[],
  products: ShopProduct[],
  excludedVideoId?: string,
): VideoFeedEntry[] => {
  const seenVideoIds = new Set<string>();
  const orderedVideos = videos
    .filter((video) => {
      if (seenVideoIds.has(video.id)) return false;
      seenVideoIds.add(video.id);
      return video.id !== excludedVideoId;
    })
    .map((video, index) => ({ video, index }))
    .sort((a, b) => (b.video.createdAt ?? 0) - (a.video.createdAt ?? 0) || a.index - b.index);

  const entries: VideoFeedEntry[] = [];
  let productIndex = 0;
  let videoNumber = 0;
  for (const { video } of orderedVideos) {
    videoNumber += 1;
    entries.push({ type: 'video', video, videoNumber });
    if (products.length > 0 && videoNumber % 6 === 0) {
      entries.push({
        type: 'product',
        product: products[productIndex % products.length],
        afterVideoId: video.id,
      });
      productIndex += 1;
    }
  }
  return entries;
};
