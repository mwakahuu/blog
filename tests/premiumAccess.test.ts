import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { fileURLToPath } from 'node:url';
import {
  getEntitlementWindow,
  normalizeTanzanianPhone,
  normalizeTzsAmount,
  PREMIUM_PRICE_TZS,
  publicVideo,
  resolveAllowedMediaUrl,
  rewriteHlsManifest,
} from '../src/premiumAccess';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('accepts only local Tanzanian mobile numbers beginning with 06 or 07', () => {
  assert.equal(normalizeTanzanianPhone('0712345678'), '255712345678');
  assert.equal(normalizeTanzanianPhone('0612345678'), '255612345678');
  assert.equal(normalizeTanzanianPhone('+255712345678'), null);
  assert.equal(normalizeTanzanianPhone('0812345678'), null);
  assert.equal(normalizeTanzanianPhone('071234567'), null);
});

test('normalizes provider TZS amounts returned as either numbers or digit strings', () => {
  assert.equal(PREMIUM_PRICE_TZS, 1500);
  assert.equal(normalizeTzsAmount(1500), 1500);
  assert.equal(normalizeTzsAmount('1500'), 1500);
  assert.equal(normalizeTzsAmount(1500), 1500);
  assert.equal(normalizeTzsAmount('1500'), 1500);
  assert.equal(normalizeTzsAmount(' 1500 '), 1500);
  assert.equal(normalizeTzsAmount('1500.00'), null);
  assert.equal(normalizeTzsAmount('invalid'), null);
  assert.equal(normalizeTzsAmount(Number.MAX_SAFE_INTEGER + 1), null);
});

test('starts first entitlement now and extends an active entitlement from its expiry', () => {
  const now = Date.UTC(2026, 9, 14, 12);
  const first = getEntitlementWindow(null, now);
  assert.equal(first.startsAt, now);
  assert.equal(first.expiresAt, now + 5 * 60 * 60 * 1000);

  const extended = getEntitlementWindow(first.expiresAt, now + 60_000);
  assert.equal(extended.startsAt, first.expiresAt);
  assert.equal(extended.expiresAt, first.expiresAt + 5 * 60 * 60 * 1000);

  const expired = getEntitlementWindow(now - 1, now);
  assert.equal(expired.startsAt, now);
});

test('omits premium source URLs from public metadata but preserves free URLs', () => {
  const premium = publicVideo({ id: 'premium', isPremium: true, videoUrl: 'https://media.example/premium.m3u8' });
  const free = publicVideo({ id: 'free', isPremium: false, videoUrl: 'https://media.example/free.m3u8' });
  assert.equal('videoUrl' in premium, false);
  assert.equal(free.videoUrl, 'https://media.example/free.m3u8');
});

test('resolves media from any HTTPS source but confines requests to its HTTPS origin and directory', () => {
  const source = 'https://media.my-vps.example/video-id/playlist.m3u8';
  const resolved = resolveAllowedMediaUrl(source, source, '720p/video.m3u8');
  assert.equal(resolved.href, 'https://media.my-vps.example/video-id/720p/video.m3u8');
  assert.throws(() => resolveAllowedMediaUrl(source, source, '../../private.txt'));
  assert.throws(() => resolveAllowedMediaUrl(source, source, 'https://other.example/segment.ts'));
  assert.throws(() => resolveAllowedMediaUrl('http://cdn.example/a.m3u8', 'http://cdn.example/a.m3u8', 'a.ts'));
});

test('rewrites HLS child playlists and key URIs through the protected route', () => {
  const source = 'https://cdn.example/video-id/playlist.m3u8';
  const manifest = '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n720p/video.m3u8\n';
  const rewritten = rewriteHlsManifest(manifest, source, source, 'vid-1');
  assert.match(rewritten, /\/api\/videos\/vid-1\/stream\?resource=/);
  assert.doesNotMatch(rewritten, /https:\/\/cdn\.example/);
  assert.equal((rewritten.match(/\/api\/videos\/vid-1\/stream/g) ?? []).length, 2);
  assert.throws(() => rewriteHlsManifest('#EXTM3U\nhttps://other.example/a.ts', source, source, 'vid-1'));
});

test('premium migration creates constrained payment, entitlement, and hashed-session tables', () => {
  const database = new Database(':memory:');
  database.pragma('foreign_keys = ON');
  database.exec(readFileSync(path.join(projectRoot, 'migrations', '001_premium_access.sql'), 'utf8'));
  const paymentColumns = database.prepare('pragma table_info(payments)').all() as Array<{ name: string }>;
  assert.ok(paymentColumns.some((column) => column.name === 'browser_session_id'));
  assert.ok(paymentColumns.some((column) => column.name === 'entitlement_id'));
  const foreignKeyErrors = database.pragma('foreign_key_check') as unknown[];
  assert.equal(foreignKeyErrors.length, 0);
  database.close();
});

test('user-account migration preserves existing content, payments, entitlements, and sessions', () => {
  const database = new Database(':memory:');
  database.pragma('foreign_keys = ON');
  database.exec(readFileSync(path.join(projectRoot, 'migrations', '001_premium_access.sql'), 'utf8'));
  database.exec(readFileSync(path.join(projectRoot, 'migrations', '002_dismissed_payments.sql'), 'utf8'));
  database.exec(`
    create table posts (id text primary key, data text not null);
    create table videos (id text primary key, data text not null);
    create table app_settings (key text primary key, value text not null);
    create table palmpesa_callback_events (
      event_id text primary key,
      transaction_id text not null,
      received_at integer not null
    );
    insert into posts values ('existing-post', '{"title":"Keep me"}');
    insert into videos values ('existing-video', '{"title":"Keep this video"}');
    insert into app_settings values ('existing-setting', 'keep');
    insert into palmpesa_callback_events values ('existing-event', 'existing-transaction', 1);
    insert into premium_sessions (id, token_hash, created_at, expires_at)
      values ('legacy-session', 'legacy-hash', 1, 9999999999999);
    insert into payments
      (id, reference, provider, amount_tzs, currency, product_id, status, created_at, updated_at, browser_session_id)
      values ('legacy-payment', 'legacy-reference', 'palmpesa', 1500, 'TZS', 'all-premium-5h', 'pending', 1, 1, 'legacy-session');
    insert into entitlements
      (id, payment_id, status, starts_at, expires_at, created_at, updated_at)
      values ('legacy-entitlement', 'legacy-payment', 'active', 1, 9999999999999, 1, 1);
    update premium_sessions set entitlement_id = 'legacy-entitlement' where id = 'legacy-session';
  `);

  database.exec(readFileSync(path.join(projectRoot, 'migrations', '003_user_accounts.sql'), 'utf8'));

  assert.equal(database.prepare("select data from posts where id = 'existing-post'").pluck().get(), '{"title":"Keep me"}');
  assert.equal(database.prepare("select data from videos where id = 'existing-video'").pluck().get(), '{"title":"Keep this video"}');
  assert.equal(database.prepare("select value from app_settings where key = 'existing-setting'").pluck().get(), 'keep');
  assert.equal(database.prepare("select count(*) from payments where id = 'legacy-payment'").pluck().get(), 1);
  assert.equal(database.prepare("select count(*) from entitlements where id = 'legacy-entitlement'").pluck().get(), 1);
  assert.equal(database.prepare("select count(*) from premium_sessions where id = 'legacy-session'").pluck().get(), 1);
  assert.equal(database.prepare("select count(*) from palmpesa_callback_events where event_id = 'existing-event'").pluck().get(), 1);
  assert.equal((database.prepare("select user_id from payments where id = 'legacy-payment'").get() as { user_id: null }).user_id, null);
  assert.equal((database.prepare("select user_id from entitlements where id = 'legacy-entitlement'").get() as { user_id: null }).user_id, null);
  assert.equal((database.pragma('foreign_key_check') as unknown[]).length, 0);
  database.close();
});
