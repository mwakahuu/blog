import assert from 'node:assert/strict';
import test from 'node:test';
import { buildMixedFeed, insertProductInterstitials } from '../src/mixedFeed';
import type { Post, ShopProduct, VideoItem } from '../src/types';

const makePost = (id: string, createdAt: number): Post => ({
  id,
  createdAt,
  title: id,
  slug: id,
  categories: [],
  author: 'Author',
  date: '',
  readTime: '1 min',
  image: '',
  excerpt: '',
  content: [],
  views: 0,
  comments: [],
});

const makeVideo = (id: string, createdAt: number): VideoItem => ({
  id,
  createdAt,
  title: id,
  duration: '',
  views: '',
  uploadDate: '',
  thumbnail: '',
  channelName: '',
  description: '',
  likes: '',
});

const makeProduct = (id: string, inStock = true): ShopProduct => ({
  id,
  title: id,
  category: '',
  price: 1,
  rating: 0,
  reviewsCount: 0,
  description: '',
  image: '',
  inStock,
  features: [],
  priceLabel: 'TSh 1',
  images: [],
});

test('merges posts and videos newest first with deterministic timestamp ties', () => {
  const feed = buildMixedFeed(
    [makePost('post-tie-b', 2000), makePost('post-tie-a', 2000), makePost('post-old', 1000)],
    [makeVideo('video-new', 3000), makeVideo('video-tie', 2000)],
  );

  assert.deepEqual(feed.map((item) => item.type === 'post' ? item.post.id : item.video.id), [
    'video-new',
    'post-tie-a',
    'post-tie-b',
    'video-tie',
    'post-old',
  ]);
});

test('inserts one rotating in-stock product after each seventh video, ignoring posts', () => {
  const items = buildMixedFeed(
    [makePost('post-1', 18_000), makePost('post-2', 9_000)],
    Array.from({ length: 15 }, (_, index) => makeVideo(`video-${index + 1}`, 20_000 - index * 1000)),
  );
  const entries = insertProductInterstitials(items, [
    makeProduct('unavailable', false),
    makeProduct('product-a'),
    makeProduct('product-b'),
  ]);
  const interstitials = entries.filter((entry) => entry.type === 'product');

  assert.equal(interstitials.length, 2);
  assert.deepEqual(interstitials.map((entry) => entry.type === 'product' && entry.product.id), [
    'product-a',
    'product-b',
  ]);
  assert.deepEqual(
    entries.filter((entry) => entry.type === 'product').map((entry) => {
      const index = entries.indexOf(entry);
      return entries.slice(0, index).filter((previous) => previous.type === 'video').length;
    }),
    [7, 14],
  );
});

test('empty content and product lists safely produce no interstitials', () => {
  assert.deepEqual(buildMixedFeed([], []), []);
  assert.deepEqual(insertProductInterstitials([], [makeProduct('out-of-stock', false)]), []);
  assert.deepEqual(
    insertProductInterstitials(buildMixedFeed([makePost('post-only', 1)], []), []),
    [{ type: 'post', post: makePost('post-only', 1), publishedAt: 1 }],
  );
  assert.deepEqual(
    insertProductInterstitials(buildMixedFeed([], [makeVideo('video-only', 1)]), []),
    [{ type: 'video', video: makeVideo('video-only', 1), publishedAt: 1 }],
  );
});
