import React from 'react';
import type { ShopProduct } from '../types';
import { WHATSAPP_PHONE_DISPLAY } from '../whatsapp';

interface ShopProductCardProps {
  product: ShopProduct;
  onOpen: (product: ShopProduct) => void;
  onOrder?: (product: ShopProduct) => void;
}

export const ShopProductCard: React.FC<ShopProductCardProps> = ({ product, onOpen, onOrder }) => {
  const productVideos = product.videoUrls?.length
    ? product.videoUrls
    : product.videoUrl ? [product.videoUrl] : [];

  return (
    <article className="catalog-item-card group">
      <button
        type="button"
        onClick={() => onOpen(product)}
        className="catalog-item-image"
        aria-label={`Tazama picha na maelezo ya ${product.title}`}
      >
        <img
          src={product.image}
          alt={product.title}
          referrerPolicy="no-referrer"
          className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
        />
        {productVideos.length > 0 && (
          <span className="absolute bottom-2 left-2 bg-black/75 text-white text-[10px] px-1.5 py-1">
            Ina video
          </span>
        )}
      </button>

      <div className="catalog-item-content">
        <button
          type="button"
          onClick={() => onOpen(product)}
          className="catalog-item-title"
        >
          {product.title}
        </button>
        <p className="text-xs text-slate-600 line-clamp-2 leading-snug">
          {product.description}
        </p>
        <div className="catalog-item-footer">
          <span className="catalog-price">{product.priceLabel}</span>
          {onOrder && (
            <button
              type="button"
              onClick={() => onOrder(product)}
              className="bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-[10px] uppercase tracking-wide px-2.5 py-1.5 transition-colors cursor-pointer shrink-0"
              title={`Agiza kupitia WhatsApp ${WHATSAPP_PHONE_DISPLAY}`}
            >
              Agiza
            </button>
          )}
        </div>
      </div>
    </article>
  );
};
