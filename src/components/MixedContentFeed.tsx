import React, { useMemo } from 'react';
import type { Post, ShopProduct, VideoItem } from '../types';
import { buildMixedFeed, insertProductInterstitials } from '../mixedFeed';
import { ShopProductCard } from './ShopProductCard';

interface MixedContentFeedProps {
  posts: Post[];
  videos: VideoItem[];
  products: ShopProduct[];
  onSelectPost: (post: Post) => void;
  onSelectVideo: (video: VideoItem) => void;
  onSelectProduct: (product: ShopProduct) => void;
}

export const MixedContentFeed: React.FC<MixedContentFeedProps> = ({
  posts,
  videos,
  products,
  onSelectPost,
  onSelectVideo,
  onSelectProduct,
}) => {
  const entries = useMemo(
    () => insertProductInterstitials(buildMixedFeed(posts, videos), products),
    [posts, videos, products],
  );

  return (
    <section className="max-w-[1400px] mx-auto px-4 py-8 md:hidden sm:px-6 lg:px-8">
      <div className="mx-auto max-w-3xl">
        <div className="mb-5 flex items-center justify-between border-b-2 border-slate-200 pb-2">
          <h2 className="font-condensed text-xl font-bold uppercase tracking-wider text-slate-900">
            Habari na Video za Karibuni
          </h2>
        </div>
        {entries.length ? (
          <ol className="space-y-4">
            {entries.map((entry) => {
              if (entry.type === 'product') {
                return (
                  <li key={`product-${entry.afterVideoId}`} className="sm:hidden">
                    <aside aria-label="Bidhaa inayopendekezwa">
                      <p className="mb-2 text-xs font-bold uppercase tracking-wide text-slate-500">
                        Bidhaa inayopendekezwa
                      </p>
                      <ShopProductCard
                        product={entry.product}
                        onOpen={onSelectProduct}
                      />
                    </aside>
                  </li>
                );
              }

              if (entry.type === 'post') {
                const { post } = entry;
                return (
                  <li key={`post-${post.id}`}>
                    <article className="overflow-hidden border border-slate-200 bg-white shadow-xs">
                      <button
                        type="button"
                        onClick={() => onSelectPost(post)}
                        className="group block w-full text-left"
                      >
                        <img
                          src={post.image}
                          alt=""
                          loading="lazy"
                          referrerPolicy="no-referrer"
                          className="aspect-[16/9] w-full bg-slate-200 object-cover transition-transform duration-300 group-hover:scale-[1.02]"
                        />
                        <span className="block p-4">
                          <span className="block font-condensed text-lg font-bold leading-snug text-slate-900 group-hover:text-red-600">
                            {post.title}
                          </span>
                          <span className="mt-1 block text-xs text-slate-500">
                            {post.author} · {post.date}
                          </span>
                          <span className="mt-2 block text-sm leading-relaxed text-slate-600">
                            {post.excerpt}
                          </span>
                        </span>
                      </button>
                    </article>
                  </li>
                );
              }

              const { video } = entry;
              return (
                <li key={`video-${video.id}`}>
                  <article className="overflow-hidden border border-slate-200 bg-white shadow-xs">
                    <button
                      type="button"
                      onClick={() => onSelectVideo(video)}
                      aria-label={`Fungua video: ${video.title}`}
                      className="group block w-full text-left"
                    >
                      <span className="relative block aspect-[16/9] overflow-hidden bg-slate-950">
                        <img
                          src={video.thumbnail}
                          alt=""
                          loading="lazy"
                          referrerPolicy="no-referrer"
                          className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
                        />
                        <span className="absolute inset-0 flex items-center justify-center bg-black/25 text-white">
                          <span className="flex h-12 w-12 items-center justify-center rounded-full bg-red-600 shadow-md" aria-hidden="true">
                            <svg className="ml-1 h-5 w-5 fill-current" viewBox="0 0 24 24">
                              <path d="M8 5v14l11-7z" />
                            </svg>
                          </span>
                        </span>
                      </span>
                      <span className="block p-4">
                        <span className="block font-condensed text-lg font-bold leading-snug text-slate-900 group-hover:text-red-600">
                          {video.title}
                        </span>
                        <span className="mt-1 block text-xs text-slate-500">
                          {video.channelName}{video.duration ? ` · ${video.duration}` : ''}{video.uploadDate ? ` · ${video.uploadDate}` : ''}
                        </span>
                        {video.description && (
                          <span className="mt-2 block text-sm leading-relaxed text-slate-600">
                            {video.description}
                          </span>
                        )}
                      </span>
                    </button>
                  </article>
                </li>
              );
            })}
          </ol>
        ) : (
          <p className="border border-dashed border-slate-300 bg-white p-8 text-center text-sm text-slate-500">
            Hakuna habari au video zilizochapishwa kwa sasa.
          </p>
        )}
      </div>
    </section>
  );
};
