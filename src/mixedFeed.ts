import type { Post, ShopProduct, VideoItem } from './types';

export type MixedFeedItem =
  | { type: 'post'; post: Post; publishedAt: number }
  | { type: 'video'; video: VideoItem; publishedAt: number };

export type MixedFeedEntry =
  | MixedFeedItem
  | { type: 'product'; product: ShopProduct; afterVideoId: string };

const getTimestamp = (createdAt: number | undefined, displayDate: string): number => {
  if (typeof createdAt === 'number' && Number.isFinite(createdAt)) return createdAt;
  const parsedDate = Date.parse(displayDate);
  return Number.isFinite(parsedDate) ? parsedDate : 0;
};

export const buildMixedFeed = (posts: Post[], videos: VideoItem[]): MixedFeedItem[] => [
  ...posts.map((post): MixedFeedItem => ({
    type: 'post',
    post,
    publishedAt: getTimestamp(post.createdAt, post.date),
  })),
  ...videos.map((video): MixedFeedItem => ({
    type: 'video',
    video,
    publishedAt: getTimestamp(video.createdAt, video.uploadDate),
  })),
].sort((a, b) => {
  const timestampOrder = b.publishedAt - a.publishedAt;
  if (timestampOrder !== 0) return timestampOrder;

  const aId = a.type === 'post' ? a.post.id : a.video.id;
  const bId = b.type === 'post' ? b.post.id : b.video.id;
  if (a.type !== b.type) return a.type === 'post' ? -1 : 1;
  return aId < bId ? -1 : aId > bId ? 1 : 0;
});

export const insertProductInterstitials = (
  items: MixedFeedItem[],
  products: ShopProduct[],
): MixedFeedEntry[] => {
  const availableProducts = products.filter((product) => product.inStock);
  const entries: MixedFeedEntry[] = [];
  let videoCount = 0;
  let productIndex = 0;

  for (const item of items) {
    entries.push(item);
    if (item.type !== 'video') continue;

    videoCount += 1;
    if (videoCount % 7 !== 0 || availableProducts.length === 0) continue;

    const product = availableProducts[productIndex % availableProducts.length];
    entries.push({ type: 'product', product, afterVideoId: item.video.id });
    productIndex += 1;
  }

  return entries;
};
