import assert from 'node:assert/strict';
import test from 'node:test';
import { buildVideoFeed } from '../src/videoFeed';
import type { ShopProduct, VideoItem } from '../src/types';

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

const makeProduct = (id: string): ShopProduct => ({
  id,
  title: id,
  category: '',
  price: 1,
  rating: 0,
  reviewsCount: 0,
  description: '',
  image: '',
  inStock: true,
  features: [],
  priceLabel: 'TSh 1',
  images: [],
});

test('orders videos newest first and inserts one rotating published product after each six videos', () => {
  const videos = Array.from({ length: 14 }, (_, index) =>
    makeVideo(`video-${index + 1}`, (index + 1) * 1000),
  );
  const products = [makeProduct('product-a'), makeProduct('product-b')];
  const entries = buildVideoFeed(videos, products);
  const loadedInBatches = buildVideoFeed(
    [...videos.slice(-6), ...videos.slice(0, -6)],
    products,
  );
  const productEntries = entries.filter((entry) => entry.type === 'product');
  const pagedProductEntries = loadedInBatches.filter((entry) => entry.type === 'product');

  assert.deepEqual(
    entries.filter((entry) => entry.type === 'video').map((entry) => entry.video.id),
    videos.slice().reverse().map((video) => video.id),
  );
  assert.deepEqual(
    productEntries.map((entry) => entry.type === 'product' && entry.product.id),
    ['product-a', 'product-b'],
  );
  assert.deepEqual(
    productEntries.map((entry) => entries.indexOf(entry)),
    [6, 13],
  );
  assert.deepEqual(
    loadedInBatches.filter((entry) => entry.type === 'video').map((entry) => entry.video.id),
    videos.slice().reverse().map((video) => video.id),
  );
  assert.equal(pagedProductEntries.length, 2);
  for (const entry of productEntries) {
    assert.equal(entry.type, 'product');
    const index = entries.indexOf(entry);
    assert.equal(entries[index - 1].type, 'video');
    assert.equal(entries.slice(0, index).filter((previous) => previous.type === 'video').length % 6, 0);
  }
});

test('removing the played video does not reorder remaining videos and duplicate IDs are omitted', () => {
  const videos = [
    makeVideo('old', 1),
    makeVideo('new', 3),
    makeVideo('middle', 2),
    makeVideo('middle', 2),
  ];

  const entries = buildVideoFeed(videos, [], 'middle');
  assert.deepEqual(
    entries.filter((entry) => entry.type === 'video').map((entry) => entry.video.id),
    ['new', 'old'],
  );
  assert.deepEqual(
    buildVideoFeed(videos, [], 'new')
      .filter((entry) => entry.type === 'video')
      .map((entry) => entry.type === 'video' && entry.video.id),
    ['middle', 'old'],
  );
  assert.deepEqual(buildVideoFeed([], [makeProduct('unused')]), []);
});

test('no products leaves a chronological video-only feed', () => {
  const entries = buildVideoFeed([
    makeVideo('older', 1),
    makeVideo('newer', 2),
  ], []);

  assert.deepEqual(entries.map((entry) => entry.type === 'video' && entry.video.id), [
    'newer',
    'older',
  ]);
});
