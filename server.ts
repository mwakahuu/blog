import bcrypt from 'bcryptjs';
import Database from 'better-sqlite3';
import dotenv from 'dotenv';
import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { createServer as createHttpServer } from 'node:http';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';
import { INITIAL_GALLERY_IMAGES } from './src/data/gallery';
import { PRODUCTS } from './src/data/shop';
import { SEEDED_VIDEOS } from './src/data/videoSeeds';
import { normalizeVideoUrl } from './src/videoUrl';
import {
  getEntitlementWindow,
  PREMIUM_ACCESS_DURATION_MS,
  PREMIUM_FLOW_SESSION_MS,
  PREMIUM_PRICE_TZS,
  PREMIUM_PRODUCT_ID,
  PREMIUM_SESSION_COOKIE,
  publicVideo,
  normalizeTanzanianPhone,
  resolveAllowedMediaUrl,
  rewriteHlsManifest,
} from './src/premiumAccess';
import type { Comment, GalleryImage, Post, ShopProduct, VideoItem } from './src/types';

const projectRoot = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(projectRoot, '.env') });
const databasePath = path.resolve(process.env.DB_PATH || path.join(projectRoot, 'data', 'blog.sqlite'));
mkdirSync(path.dirname(databasePath), { recursive: true });

const database = new Database(databasePath);
database.pragma('journal_mode = WAL');
database.pragma('foreign_keys = ON');
database.exec(`
  create table if not exists posts (
    id text primary key,
    slug text not null unique,
    data text not null,
    created_at integer not null default (unixepoch())
  );
  create table if not exists videos (
    id text primary key,
    data text not null,
    created_at integer not null default (unixepoch())
  );
  create table if not exists gallery_images (
    id text primary key,
    data text not null,
    created_at integer not null default (unixepoch())
  );
  create table if not exists products (
    id text primary key,
    data text not null,
    created_at integer not null default (unixepoch())
  );
  create table if not exists post_comments (
    id text primary key,
    post_id text not null references posts(id) on delete cascade,
    data text not null,
    created_at integer not null default (unixepoch())
  );
  create table if not exists app_settings (
    key text primary key,
    value text not null
  );
`);
database.exec('create table if not exists schema_migrations (version integer primary key, applied_at integer not null)');
const premiumMigration = database.prepare('select version from schema_migrations where version = ?').get(1);
if (!premiumMigration) {
  database.transaction(() => {
    database.exec(readFileSync(path.join(projectRoot, 'migrations', '001_premium_access.sql'), 'utf-8'));
    database.prepare('insert into schema_migrations (version, applied_at) values (?, ?)').run(1, Date.now());
  })();
}
const dismissedPaymentsMigration = database.prepare('select version from schema_migrations where version = ?').get(2);
if (!dismissedPaymentsMigration) {
  database.transaction(() => {
    database.exec(readFileSync(path.join(projectRoot, 'migrations', '002_dismissed_payments.sql'), 'utf-8'));
    database.prepare('insert into schema_migrations (version, applied_at) values (?, ?)').run(2, Date.now());
  })();
}
const userAccountsMigration = database.prepare('select version from schema_migrations where version = ?').get(3);
if (!userAccountsMigration) {
  database.transaction(() => {
    database.exec(readFileSync(path.join(projectRoot, 'migrations', '003_user_accounts.sql'), 'utf-8'));
    database.prepare('insert into schema_migrations (version, applied_at) values (?, ?)').run(3, Date.now());
  })();
}
database.prepare('update posts set created_at = created_at * 1000 where created_at < 100000000000').run();

const insertVideo = database.prepare('insert into videos (id, data) values (?, ?)');
const insertGalleryImage = database.prepare('insert into gallery_images (id, data) values (?, ?)');
const seedDefaults = database.transaction(() => {
  const initialized = database.prepare('select value from app_settings where key = ?').get('default_content_seeded');
  if (initialized) return;

  const videoCount = (database.prepare('select count(*) as count from videos').get() as { count: number }).count;
  const galleryCount = (database.prepare('select count(*) as count from gallery_images').get() as { count: number }).count;
  if (videoCount === 0) {
    for (const video of SEEDED_VIDEOS) insertVideo.run(video.id, JSON.stringify(video));
  }
  if (galleryCount === 0) {
    for (const image of INITIAL_GALLERY_IMAGES) insertGalleryImage.run(image.id, JSON.stringify(image));
  }
  database.prepare('insert into app_settings (key, value) values (?, ?)').run('default_content_seeded', 'true');
});
seedDefaults();

const seedDefaultProducts = database.transaction(() => {
  const initialized = database.prepare('select value from app_settings where key = ?').get('default_products_seeded');
  if (initialized) return;

  const productCount = (database.prepare('select count(*) as count from products').get() as { count: number }).count;
  if (productCount === 0) {
    const insertProduct = database.prepare('insert into products (id, data) values (?, ?)');
    for (const product of PRODUCTS) insertProduct.run(product.id, JSON.stringify(product));
  }
  database.prepare('insert into app_settings (key, value) values (?, ?)').run('default_products_seeded', 'true');
});
seedDefaultProducts();

const app = express();
const httpServer = createHttpServer(app);
const sessions = new Map<string, number>();
const rawRequestBodies = new WeakMap<object, Buffer>();
const sessionCookie = 'blog_admin_session';
const userSessionCookie = 'blog_user_session';
const sessionLifetimeMs = 12 * 60 * 60 * 1000;
const userSessionLifetimeMs = 7 * 24 * 60 * 60 * 1000;
const secureCookie = process.env.NODE_ENV === 'production';
if (
  secureCookie &&
  (!process.env.ADMIN_EMAIL?.trim() ||
    process.env.ADMIN_EMAIL.trim().toLowerCase() === 'admin@example.com' ||
    !process.env.ADMIN_PASSWORD ||
    process.env.ADMIN_PASSWORD === 'replace-with-a-long-random-password' ||
    process.env.ADMIN_PASSWORD.length < 24)
) {
  throw new Error('Production requires a real ADMIN_EMAIL and a unique ADMIN_PASSWORD of at least 24 characters.');
}

app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use((_request, response, next) => {
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});
app.use('/api', express.json({
  limit: '1mb',
  verify: (request, _response, body) => rawRequestBodies.set(request, Buffer.from(body)),
}));

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const hasStringFields = (value: unknown, fields: string[]): value is Record<string, unknown> =>
  isRecord(value) && fields.every((field) => typeof value[field] === 'string');

const readCookie = (request: Request, name: string): string | undefined => {
  const entry = request.headers.cookie?.split(';').map((part) => part.trim())
    .find((part) => part.startsWith(`${name}=`));
  return entry ? entry.slice(name.length + 1) : undefined;
};

type AccountSession = {
  user: { id: string; username: string };
  sessionId: string;
  token: string;
  expiresAt: number;
};

const hashUserToken = (token: string) => createHash('sha256').update(token).digest('hex');
const usernamePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{3,31}$/;
const minimumPasswordLength = 4;
const maximumPasswordLength = 10;
const maximumPasswordBytes = 72;
const dummyPasswordHash = '$2b$12$OCZZojY30.1z9xJ8phJV0ORN9UL0u5Dpk3J9fja/JT.QpZgwx6s/u';

const getAccountSession = (request: Request): AccountSession | null => {
  const token = readCookie(request, userSessionCookie);
  if (!token) return null;
  const row = database.prepare(`
    select s.id as session_id, s.expires_at, u.id as user_id, u.username
    from user_sessions s join users u on u.id = s.user_id
    where s.token_hash = ? and u.status = 'active'
  `).get(hashUserToken(token)) as {
    session_id: string;
    expires_at: number;
    user_id: string;
    username: string;
  } | undefined;
  if (!row || row.expires_at <= Date.now()) return null;
  return {
    user: { id: row.user_id, username: row.username },
    sessionId: row.session_id,
    token,
    expiresAt: row.expires_at,
  };
};

const setUserSessionCookie = (response: Response, token: string, expiresAt: number) => {
  const maxAge = Math.max(0, Math.floor((expiresAt - Date.now()) / 1000));
  response.setHeader(
    'Set-Cookie',
    `${userSessionCookie}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secureCookie ? '; Secure' : ''}`,
  );
};

const clearUserSessionCookie = (response: Response) => {
  response.setHeader(
    'Set-Cookie',
    [
      `${userSessionCookie}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secureCookie ? '; Secure' : ''}`,
      `${PREMIUM_SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secureCookie ? '; Secure' : ''}`,
    ],
  );
};

const createUserSession = (userId: string, response: Response) => {
  const token = randomBytes(32).toString('base64url');
  const now = Date.now();
  const expiresAt = now + userSessionLifetimeMs;
  database.transaction(() => {
    database.prepare('delete from user_sessions where expires_at <= ?').run(now);
    database.prepare(`
      insert into user_sessions (id, user_id, token_hash, created_at, expires_at)
      values (?, ?, ?, ?, ?)
    `).run(randomUUID(), userId, hashUserToken(token), now, expiresAt);
  })();
  setUserSessionCookie(response, token, expiresAt);
};

const requireAdmin: RequestHandler = (request, response, next) => {
  const token = readCookie(request, sessionCookie);
  const expiresAt = token ? sessions.get(token) : undefined;
  if (!token || !expiresAt || expiresAt <= Date.now()) {
    if (token) sessions.delete(token);
    response.status(401).json({ error: 'Please sign in to manage content.' });
    return;
  }
  next();
};

const constantTimeEqual = (left: string, right: string): boolean => {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
};

app.get('/api/auth/session', (request, response) => {
  const token = readCookie(request, sessionCookie);
  const expiresAt = token ? sessions.get(token) : undefined;
  if (!token || !expiresAt || expiresAt <= Date.now()) {
    if (token) sessions.delete(token);
    response.json({ authenticated: false });
    return;
  }
  response.json({ authenticated: true });
});

app.post('/api/auth/login', (request, response) => {
  const adminEmail = process.env.ADMIN_EMAIL;
  const adminPassword = process.env.ADMIN_PASSWORD;
  if (!adminEmail || !adminPassword) {
    response.status(503).json({ error: 'Admin access is not configured. Set ADMIN_EMAIL and ADMIN_PASSWORD on the server.' });
    return;
  }

  const { email, password } = isRecord(request.body) ? request.body : {};
  if (
    typeof email !== 'string' ||
    typeof password !== 'string' ||
    !constantTimeEqual(email.trim().toLowerCase(), adminEmail.trim().toLowerCase()) ||
    !constantTimeEqual(password, adminPassword)
  ) {
    response.status(401).json({ error: 'Invalid email or password.' });
    return;
  }

  const token = randomBytes(32).toString('hex');
  const expiresAt = Date.now() + sessionLifetimeMs;
  sessions.set(token, expiresAt);
  response.setHeader(
    'Set-Cookie',
    `${sessionCookie}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${sessionLifetimeMs / 1000}${secureCookie ? '; Secure' : ''}`,
  );
  response.json({ authenticated: true });
});

app.post('/api/auth/logout', (request, response) => {
  const token = readCookie(request, sessionCookie);
  if (token) sessions.delete(token);
  response.setHeader('Set-Cookie', `${sessionCookie}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secureCookie ? '; Secure' : ''}`);
  response.json({ authenticated: false });
});

const queryData = <T,>(sql: string): T[] =>
  (database.prepare(sql).all() as Array<{ data: string }>).map((row) => JSON.parse(row.data) as T);

const timestampInMilliseconds = (timestamp: number): number =>
  timestamp < 100_000_000_000 ? timestamp * 1000 : timestamp;

const isComment = (value: unknown): value is Comment =>
  hasStringFields(value, ['id', 'author', 'date', 'content']);

const isPost = (value: unknown): value is Post =>
  hasStringFields(value, ['id', 'title', 'slug', 'image']) &&
  Array.isArray(value.categories) &&
  value.categories.every((category) => typeof category === 'string') &&
  Array.isArray(value.content) &&
  value.content.every((paragraph) => typeof paragraph === 'string') &&
  (value.additionalImages === undefined ||
    (Array.isArray(value.additionalImages) && value.additionalImages.every((image) => typeof image === 'string'))) &&
  (value.videoUrl === undefined || typeof value.videoUrl === 'string') &&
  (value.comments === undefined || (Array.isArray(value.comments) && value.comments.every(isComment)));

const isVideo = (value: unknown): value is VideoItem =>
  hasStringFields(value, ['id', 'title', 'thumbnail', 'description']) &&
  (value.videoUrl === undefined || normalizeVideoUrl(value.videoUrl) !== null) &&
  (value.isPremium === undefined || typeof value.isPremium === 'boolean') &&
  (value.isPremium !== true || (typeof value.videoUrl === 'string' && (() => {
    try {
      const url = new URL(value.videoUrl);
      return url.protocol === 'https:' && !url.username && !url.password;
    } catch {
      return false;
    }
  })()));

const isGalleryImage = (value: unknown): value is GalleryImage =>
  hasStringFields(value, ['id', 'url']);

const isShopProduct = (value: unknown): value is ShopProduct =>
  hasStringFields(value, ['id', 'title', 'category', 'priceLabel', 'description', 'image']) &&
  typeof value.price === 'number' && Number.isFinite(value.price) &&
  typeof value.rating === 'number' && Number.isFinite(value.rating) &&
  typeof value.reviewsCount === 'number' && Number.isFinite(value.reviewsCount) &&
  typeof value.inStock === 'boolean' &&
  Array.isArray(value.images) && value.images.length > 0 && value.images.every((image) => typeof image === 'string') &&
  Array.isArray(value.features) && value.features.every((feature) => typeof feature === 'string') &&
  (value.videoUrls === undefined || (
    Array.isArray(value.videoUrls) &&
    (value.videoUrls.length === 0 || value.videoUrls.length >= 2) &&
    value.videoUrls.every((url) => typeof url === 'string')
  )) &&
  (value.videoUrl === undefined || (
    typeof value.videoUrl === 'string' &&
    Array.isArray(value.videoUrls) &&
    value.videoUrls.length >= 2
  ));

type PremiumSessionRow = {
  id: string;
  token_hash: string;
  entitlement_id: string | null;
  expires_at: number;
  revoked_at: number | null;
};

type PaymentRow = {
  id: string;
  reference: string;
  provider: string;
  provider_transaction_id: string | null;
  amount_tzs: number;
  status: string;
  provider_status: string | null;
  created_at: number;
  browser_session_id: string | null;
  user_id: string | null;
  phone_number: string | null;
  entitlement_id: string | null;
};

const premiumCookie = (token: string, maxAgeMs: number) =>
  `${PREMIUM_SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.max(0, Math.floor(maxAgeMs / 1000))}${secureCookie ? '; Secure' : ''}`;

const hashPremiumToken = (token: string) => createHash('sha256').update(token).digest('hex');

const getPremiumSession = (request: Request, allowExpired = false) => {
  const token = readCookie(request, PREMIUM_SESSION_COOKIE);
  if (!token) return null;
  const session = database.prepare(`
    select id, token_hash, entitlement_id, expires_at, revoked_at
    from premium_sessions where token_hash = ? and revoked_at is null
  `).get(hashPremiumToken(token)) as PremiumSessionRow | undefined;
  if (!session || (!allowExpired && session.expires_at <= Date.now())) return null;
  return { session, token };
};

const getActiveEntitlement = (session: PremiumSessionRow | null) => {
  if (!session?.entitlement_id) return null;
  const entitlement = database.prepare(`
    select id, starts_at, expires_at, status from entitlements
    where id = ? and status = 'active' and starts_at <= ? and expires_at > ?
  `).get(session.entitlement_id, Date.now(), Date.now()) as
    { id: string; starts_at: number; expires_at: number; status: string } | undefined;
  return entitlement ?? null;
};

const getActiveUserEntitlement = (userId: string | null | undefined) => {
  if (!userId) return null;
  const now = Date.now();
  const entitlement = database.prepare(`
    select id, starts_at, expires_at, status from entitlements
    where user_id = ? and status = 'active' and starts_at <= ? and expires_at > ?
    order by expires_at desc limit 1
  `).get(userId, now, now) as
    { id: string; starts_at: number; expires_at: number; status: string } | undefined;
  return entitlement ?? null;
};

const getRequestEntitlement = (request: Request) => {
  const account = getAccountSession(request);
  return account
    ? getActiveUserEntitlement(account.user.id)
    : getActiveEntitlement(getPremiumSession(request)?.session ?? null);
};

const setPremiumCookie = (response: Response, token: string, expiresAt: number) => {
  response.setHeader('Set-Cookie', premiumCookie(token, expiresAt - Date.now()));
};

const sameOriginBrowserRequest: RequestHandler = (request, response, next) => {
  const originHeader = request.get('origin');
  try {
    const expectedHost = request.get('host');
    const origin = originHeader ? new URL(originHeader) : null;
    const validProtocol = origin && (secureCookie ? origin.protocol === 'https:' : ['http:', 'https:'].includes(origin.protocol));
    if (!origin || !validProtocol || origin.host !== expectedHost) {
      response.status(403).json({ error: 'Request origin could not be verified.' });
      return;
    }
  } catch {
    response.status(403).json({ error: 'Request origin could not be verified.' });
    return;
  }
  next();
};

const authAttempts = new Map<string, number[]>();
const limitAccountAttempts = (action: string, maximum: number): RequestHandler => (request, response, next) => {
  const now = Date.now();
  const windowMs = 15 * 60 * 1000;
  const key = `${action}:${request.ip || 'unknown'}`;
  const attempts = (authAttempts.get(key) ?? []).filter((time) => now - time < windowMs);
  if (attempts.length >= maximum) {
    response.status(429).json({ error: 'Too many attempts. Please wait before trying again.' });
    return;
  }
  attempts.push(now);
  authAttempts.set(key, attempts);
  if (authAttempts.size > 10_000) {
    for (const [attemptKey, timestamps] of authAttempts) {
      if (timestamps.every((time) => now - time >= windowMs)) authAttempts.delete(attemptKey);
    }
  }
  next();
};

app.get('/api/account/session', (request, response) => {
  response.setHeader('Cache-Control', 'private, no-store');
  const account = getAccountSession(request);
  response.json(account
    ? { authenticated: true, username: account.user.username }
    : { authenticated: false, username: null });
});

app.post('/api/account/register', sameOriginBrowserRequest, limitAccountAttempts('register', 10), async (request, response) => {
  const body = isRecord(request.body) ? request.body : {};
  const username = typeof body.username === 'string' ? body.username.trim() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  const confirmPassword = typeof body.confirmPassword === 'string' ? body.confirmPassword : '';
  if (!usernamePattern.test(username)) {
    response.status(400).json({
      error: 'Username must be 4–32 characters, start with a letter or number, and use letters, numbers, dots, underscores, or hyphens.',
    });
    return;
  }
  if (
    password.length < minimumPasswordLength ||
    password.length > maximumPasswordLength ||
    Buffer.byteLength(password, 'utf8') > maximumPasswordBytes
  ) {
    response.status(400).json({ error: 'Password must be 4 to 10 characters.' });
    return;
  }
  if (confirmPassword !== password) {
    response.status(400).json({ error: 'Passwords do not match.' });
    return;
  }

  const normalizedUsername = username.toLowerCase();
  if (database.prepare('select 1 from users where username_normalized = ?').get(normalizedUsername)) {
    response.status(409).json({
      error: 'This username is already taken. Please choose another username or log in.',
    });
    return;
  }
  try {
    const passwordHash = await bcrypt.hash(password, 12);
    database.prepare(`
      insert into users (id, username, username_normalized, password_hash, status, created_at, updated_at)
      values (?, ?, ?, ?, 'active', ?, ?)
    `).run(randomUUID(), username, normalizedUsername, passwordHash, Date.now(), Date.now());
    response.status(201).json({
      message: 'Your account has been created successfully. Please log in to continue.',
    });
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'SQLITE_CONSTRAINT_UNIQUE') {
      response.status(409).json({
        error: 'This username is already taken. Please choose another username or log in.',
      });
      return;
    }
    console.error('[account-error] Registration failed.', error instanceof Error ? error.message : 'Unknown error.');
    response.status(500).json({ error: 'Unable to create your account right now. Please try again.' });
  }
});

app.post('/api/account/login', sameOriginBrowserRequest, limitAccountAttempts('login', 8), async (request, response) => {
  const body = isRecord(request.body) ? request.body : {};
  const username = typeof body.username === 'string' ? body.username.trim() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  if (!usernamePattern.test(username) || Buffer.byteLength(password, 'utf8') > maximumPasswordBytes) {
    response.status(401).json({ error: 'Invalid username or password.' });
    return;
  }
  const account = database.prepare(`
    select id, username, password_hash from users
    where username_normalized = ? and status = 'active'
  `).get(username.toLowerCase()) as {
    id: string;
    username: string;
    password_hash: string;
  } | undefined;
  let matches: boolean;
  try {
    matches = await bcrypt.compare(password, account?.password_hash ?? dummyPasswordHash);
  } catch (error) {
    console.error('[account-error] Password verification failed.', error instanceof Error ? error.message : 'Unknown error.');
    response.status(500).json({ error: 'Unable to sign in right now. Please try again.' });
    return;
  }
  if (!account || !matches) {
    response.status(401).json({ error: 'Invalid username or password.' });
    return;
  }
  createUserSession(account.id, response);
  response.setHeader('Cache-Control', 'private, no-store');
  response.json({ authenticated: true, username: account.username });
});

app.post('/api/account/logout', sameOriginBrowserRequest, (request, response) => {
  const token = readCookie(request, userSessionCookie);
  if (token) database.prepare('delete from user_sessions where token_hash = ?').run(hashUserToken(token));
  clearUserSessionCookie(response);
  response.json({ authenticated: false });
});

const paymentAttempts = new Map<string, number[]>();
const limitPaymentCreation: RequestHandler = (request, response, next) => {
  const now = Date.now();
  const account = getAccountSession(request);
  const session = getPremiumSession(request);
  const key = account?.user.id || session?.session.id || request.ip || 'unknown';
  const recentAttempts = (paymentAttempts.get(key) || []).filter((time) => now - time < 60_000);
  if (recentAttempts.length >= 5) {
    response.status(429).json({ error: 'Too many payment attempts. Please wait a minute and try again.' });
    return;
  }
  recentAttempts.push(now);
  paymentAttempts.set(key, recentAttempts);
  if (paymentAttempts.size > 10_000) {
    for (const [attemptKey, timestamps] of paymentAttempts) {
      if (timestamps.every((time) => now - time >= 60_000)) paymentAttempts.delete(attemptKey);
    }
  }
  next();
};

type PalmPesaPayment = {
  transaction_id: string;
  order_id: string;
  status: string;
  amount: number;
  currency: string;
};

const PALMPESA_CALLBACK_PATH = '/api/webhook/palmpesa';

const getPalmPesaConfig = () => {
  const token = process.env.PALMPESA_API_TOKEN?.trim();
  const customerEmail = process.env.PALMPESA_CUSTOMER_EMAIL?.trim() ||
    'daviskavenuke@gmail.com';
  const customerName = process.env.PALMPESA_CUSTOMER_NAME?.trim() || 'Juma Hassan Shaibu';
  let parsedCallback: URL;
  try {
    const appBaseUrl = process.env.APP_BASE_URL?.trim() || 'https://wakubwa.chombezo.online';
    const callbackUrl = process.env.PALMPESA_CALLBACK_URL?.trim() ||
      new URL('/api/webhook/palmpesa', appBaseUrl).toString();
    parsedCallback = new URL(callbackUrl);
  } catch {
    return null;
  }
  if (
    !token ||
    parsedCallback.protocol !== 'https:' ||
    parsedCallback.username ||
    parsedCallback.password ||
    parsedCallback.pathname !== PALMPESA_CALLBACK_PATH ||
    parsedCallback.search ||
    parsedCallback.hash ||
    parsedCallback.hostname === 'localhost' ||
    parsedCallback.hostname.endsWith('.localhost') ||
    parsedCallback.hostname.endsWith('.local')
  ) return null;
  return {
    token,
    callbackUrl: parsedCallback.toString(),
    customerEmail,
    customerName,
    signingSecret: process.env.PALMPESA_SIGNING_SECRET?.trim() || null,
  };
};

const palmPesaHeaders = (token: string) => ({
  Authorization: `Bearer ${token}`,
  Accept: 'application/json',
  'Content-Type': 'application/json',
});

const PALMPESA_BASE_URL = 'https://palmpesa.co.tz/api/v2/async';
const PALMPESA_STATUS_CHECK_INTERVAL_MS = 15_000;
const lastPalmPesaStatusChecks = new Map<string, number>();

class PalmPesaOrderNotFoundError extends Error {
  constructor() {
    super('PalmPesa could not find this order.');
    this.name = 'PalmPesaOrderNotFoundError';
  }
}

const isPalmPesaPendingStatus = (status: string) =>
  ['INITIATING', 'PENDING', 'AMBIGUOUS'].includes(status);

const readPalmPesaPayment = async (
  orderId: string,
  token: string,
  timeoutMs = 8_000,
): Promise<PalmPesaPayment> => {
  const result = await fetch(`${PALMPESA_BASE_URL}/payments/${encodeURIComponent(orderId)}`, {
    headers: palmPesaHeaders(token),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body: unknown = await result.json().catch(() => null);
  if (result.status === 404) throw new PalmPesaOrderNotFoundError();
  if (!result.ok) {
    throw new Error(`PalmPesa payment status request failed (${result.status}).`);
  }
  if (!isRecord(body) || body.success !== true || !isRecord(body.data)) {
    throw new Error('PalmPesa payment status response is invalid.');
  }
  const data = body.data;
  if (
    typeof data.transaction_id !== 'string' ||
    typeof data.order_id !== 'string' ||
    typeof data.status !== 'string' ||
    typeof data.amount !== 'number' ||
    !Number.isSafeInteger(data.amount) ||
    typeof data.currency !== 'string'
  ) {
    throw new Error('PalmPesa payment status response is invalid.');
  }
  return {
    transaction_id: data.transaction_id,
    order_id: data.order_id,
    status: data.status.trim().toUpperCase(),
    amount: data.amount,
    currency: data.currency.trim().toUpperCase(),
  };
};

const completePayment = (paymentId: string, providerData: PalmPesaPayment) => {
  const payment = database.prepare('select * from payments where id = ?').get(paymentId) as PaymentRow | undefined;
  if (
    !payment ||
    payment.provider !== 'palmpesa' ||
    providerData.status !== 'COMPLETED' ||
    providerData.transaction_id !== payment.reference ||
    (payment.provider_transaction_id !== null && providerData.order_id !== payment.provider_transaction_id) ||
    providerData.amount !== payment.amount_tzs ||
    providerData.currency !== 'TZS'
  ) return false;

  const now = Date.now();
  return database.transaction(() => {
    const currentPayment = database.prepare('select * from payments where id = ?').get(paymentId) as PaymentRow | undefined;
    if (!currentPayment || currentPayment.status === 'completed') return currentPayment?.status === 'completed';
    if (
      currentPayment.status !== 'pending' &&
      !(currentPayment.status === 'failed' && currentPayment.provider_status === 'EXPIRED')
    ) return false;

    let session: PremiumSessionRow | undefined;
    let existingEntitlement: { id: string; starts_at: number; expires_at: number; status: string } | undefined;
    if (currentPayment.user_id) {
      const activeUser = database.prepare("select id from users where id = ? and status = 'active'")
        .get(currentPayment.user_id);
      if (!activeUser) return false;
      existingEntitlement = database.prepare(`
        select id, starts_at, expires_at, status from entitlements
        where user_id = ? and status = 'active' and expires_at > ?
        order by expires_at desc limit 1
      `).get(currentPayment.user_id, now) as typeof existingEntitlement;
    } else {
      if (!currentPayment.browser_session_id) return false;
      session = database.prepare(`
        select id, token_hash, entitlement_id, expires_at, revoked_at
        from premium_sessions where id = ? and revoked_at is null
      `).get(currentPayment.browser_session_id) as PremiumSessionRow | undefined;
      if (!session) return false;
      existingEntitlement = session.entitlement_id
        ? database.prepare('select id, starts_at, expires_at, status from entitlements where id = ?')
          .get(session.entitlement_id) as typeof existingEntitlement
        : undefined;
    }

    const activeExpiry = existingEntitlement?.status === 'active' && existingEntitlement.expires_at > now
      ? existingEntitlement.expires_at
      : null;
    const window = getEntitlementWindow(activeExpiry, now, PREMIUM_ACCESS_DURATION_MS);
    let entitlementId = existingEntitlement?.id;

    if (activeExpiry && entitlementId) {
      database.prepare('update entitlements set expires_at = ?, updated_at = ? where id = ?')
        .run(window.expiresAt, now, entitlementId);
    } else {
      entitlementId = randomUUID();
      database.prepare(`
        insert into entitlements (id, payment_id, user_id, status, starts_at, expires_at, created_at, updated_at)
        values (?, ?, ?, 'active', ?, ?, ?, ?)
      `).run(entitlementId, currentPayment.id, currentPayment.user_id, window.startsAt, window.expiresAt, now, now);
    }

    database.prepare(`
      update payments set status = 'completed', provider_status = 'COMPLETED',
        provider_transaction_id = ?, entitlement_id = ?, confirmed_at = ?, updated_at = ? where id = ?
    `).run(providerData.order_id, entitlementId, now, now, currentPayment.id);
    if (session) {
      database.prepare('update premium_sessions set entitlement_id = ?, expires_at = ? where id = ?')
        .run(entitlementId, window.expiresAt, session.id);
    }
    return true;
  })();
};

const markPaymentStatus = (paymentId: string, providerStatus: string) => {
  const paymentStatus = providerStatus === 'CANCELLED' ? 'cancelled' : 'failed';
  database.prepare(`
    update payments set status = ?, provider_status = ?, updated_at = ?
    where id = ? and status != 'completed'
  `).run(paymentStatus, providerStatus, Date.now(), paymentId);
};

const isPaymentProviderMatch = (payment: PaymentRow, providerPayment: PalmPesaPayment) =>
  providerPayment.transaction_id === payment.reference &&
  (payment.provider_transaction_id === null || providerPayment.order_id === payment.provider_transaction_id) &&
  providerPayment.amount === payment.amount_tzs &&
  providerPayment.currency === 'TZS';

const applyProviderPayment = (payment: PaymentRow, providerPayment: PalmPesaPayment) => {
  if (!isPaymentProviderMatch(payment, providerPayment)) return false;
  if (providerPayment.status === 'COMPLETED') return completePayment(payment.id, providerPayment);
  if (providerPayment.status === 'CANCELLED') {
    markPaymentStatus(payment.id, providerPayment.status);
  } else if (['REJECTED', 'INITIATION_FAILED', 'EXPIRED'].includes(providerPayment.status)) {
    markPaymentStatus(payment.id, providerPayment.status);
  } else if (isPalmPesaPendingStatus(providerPayment.status)) {
    database.prepare(`
      update payments set provider_status = ?, updated_at = ? where id = ? and status = 'pending'
    `).run(providerPayment.status, Date.now(), payment.id);
  }
  return true;
};

const getVideo = (videoId: string): VideoItem | null => {
  const row = database.prepare('select data from videos where id = ?').get(videoId) as { data: string } | undefined;
  return row ? JSON.parse(row.data) as VideoItem : null;
};

app.get('/api/access/status', (request, response) => {
  response.setHeader('Cache-Control', 'private, no-store');
  const account = getAccountSession(request);
  const legacySession = getPremiumSession(request);
  const entitlement = account
    ? getActiveUserEntitlement(account.user.id)
    : getActiveEntitlement(legacySession?.session ?? null);
  const pendingPayment = database.prepare(`
    select reference from payments
    where dismissed_at is null
      and (
        status = 'pending' or
        (status = 'failed' and provider_status = 'EXPIRED' and created_at > ?)
      )
      and ((? is not null and user_id = ?) or (? is null and ? is not null and browser_session_id = ?))
    order by created_at desc limit 1
  `).get(
    Date.now() - PREMIUM_FLOW_SESSION_MS,
    account?.user.id ?? null,
    account?.user.id ?? null,
    account?.user.id ?? null,
    legacySession?.session.id ?? null,
    legacySession?.session.id ?? null,
  ) as { reference: string } | undefined;
  response.json({
    active: Boolean(entitlement),
    expiresAt: entitlement ? new Date(entitlement.expires_at).toISOString() : null,
    pendingReference: pendingPayment?.reference ?? null,
  });
});

app.post('/api/payments/abandon', sameOriginBrowserRequest, (request, response) => {
  response.setHeader('Cache-Control', 'private, no-store');
  const reference = isRecord(request.body) ? request.body.reference : null;
  if (typeof reference !== 'string' || !reference) {
    response.status(400).json({ error: 'A payment reference is required.' });
    return;
  }
  const account = getAccountSession(request);
  const legacySession = getPremiumSession(request);
  const result = database.prepare(`
    update payments set dismissed_at = ?, updated_at = ?
    where reference = ? and status = 'pending' and dismissed_at is null
      and ((? is not null and user_id = ?) or (? is null and ? is not null and browser_session_id = ?))
  `).run(
    Date.now(),
    Date.now(),
    reference,
    account?.user.id ?? null,
    account?.user.id ?? null,
    account?.user.id ?? null,
    legacySession?.session.id ?? null,
    legacySession?.session.id ?? null,
  );
  response.json({ abandoned: result.changes > 0 });
});

app.get('/api/webhook/palmpesa', (_request, response) => {
  const configured = Boolean(getPalmPesaConfig());
  response.status(configured ? 200 : 503).json({
    ready: configured,
    callbackMethod: 'POST',
    callbackPath: PALMPESA_CALLBACK_PATH,
    checkoutEnabled: configured && process.env.PREMIUM_MEDIA_PROTECTION_CONFIRMED === 'true',
  });
});

const callbackEventStatuses: Record<string, string> = {
  'payment.completed': 'COMPLETED',
  'payment.cancelled': 'CANCELLED',
  'payment.rejected': 'REJECTED',
  'payment.initiation_failed': 'INITIATION_FAILED',
  'payment.expired': 'EXPIRED',
};

const isValidPalmPesaSignature = (request: Request, signingSecret: string) => {
  const timestamp = request.get('x-palmpesa-timestamp') ?? '';
  const signature = request.get('x-palmpesa-signature') ?? '';
  const rawBody = rawRequestBodies.get(request);
  if (!rawBody || !/^\d+$/.test(timestamp) || !/^sha256=[a-f0-9]{64}$/i.test(signature)) return false;
  const timestampSeconds = Number(timestamp);
  if (!Number.isSafeInteger(timestampSeconds) || Math.abs(Date.now() / 1000 - timestampSeconds) > 300) return false;
  const expected = `sha256=${createHmac('sha256', signingSecret)
    .update(`${timestamp}.`)
    .update(rawBody)
    .digest('hex')}`;
  return constantTimeEqual(expected, signature.toLowerCase());
};

app.post('/api/webhook/palmpesa', async (request, response) => {
  const event = isRecord(request.body) ? request.body : null;
  const eventId = event && typeof event.event_id === 'string' ? event.event_id : '';
  const headerEventId = request.get('x-palmpesa-event-id') ?? '';
  const transactionId = event && typeof event.transaction_id === 'string' ? event.transaction_id : '';
  const orderId = event && typeof event.order_id === 'string' ? event.order_id : '';
  const eventType = event && typeof event.event === 'string' ? event.event : '';
  const callbackStatus = event && typeof event.status === 'string'
    ? event.status.trim().toUpperCase()
    : '';
  const amount = event && typeof event.amount === 'number' ? event.amount : NaN;
  const currency = event && typeof event.currency === 'string' ? event.currency.trim().toUpperCase() : '';
  if (
    !eventId ||
    eventId.length > 191 ||
    headerEventId !== eventId ||
    !transactionId ||
    !orderId ||
    !callbackEventStatuses[eventType] ||
    callbackEventStatuses[eventType] !== callbackStatus ||
    !Number.isSafeInteger(amount) ||
    currency !== 'TZS'
  ) {
    response.status(400).json({ error: 'Invalid PalmPesa callback payload.' });
    return;
  }
  try {
    const config = getPalmPesaConfig();
    if (!config) {
      response.status(503).json({ error: 'PalmPesa is not configured.' });
      return;
    }
    if (config.signingSecret && !isValidPalmPesaSignature(request, config.signingSecret)) {
      response.status(401).json({ error: 'PalmPesa callback signature is invalid.' });
      return;
    }

    const payment = database.prepare(`
      select * from payments where reference = ? and provider = 'palmpesa'
    `).get(transactionId) as PaymentRow | undefined;
    if (!payment) {
      response.status(404).json({ error: 'PalmPesa payment could not be matched.' });
      return;
    }
    if (
      payment.amount_tzs !== amount ||
      (payment.provider_transaction_id !== null && payment.provider_transaction_id !== orderId)
    ) {
      response.status(400).json({ error: 'PalmPesa callback does not match the stored payment.' });
      return;
    }
    const previousEvent = database.prepare('select payment_id from payment_events where event_id = ?')
      .get(eventId) as { payment_id: string } | undefined;
    if (previousEvent) {
      if (previousEvent.payment_id !== payment.id) {
        response.status(400).json({ error: 'PalmPesa event ID is already associated with another payment.' });
        return;
      }
      response.status(200).json({ received: true, duplicate: true });
      return;
    }

    const providerPayment = await readPalmPesaPayment(orderId, config.token, 5_000);
    if (!isPaymentProviderMatch(payment, providerPayment)) {
      console.error('[payment-error] PalmPesa callback did not match the authenticated payment record.', {
        paymentId: payment.id,
        orderId,
      });
      response.status(502).json({ error: 'PalmPesa payment could not be verified.' });
      return;
    }
    if (callbackStatus !== providerPayment.status) {
      console.info('[payment-info] Applying the authenticated PalmPesa status instead of a stale callback status.', {
        orderId,
        callbackStatus,
        providerStatus: providerPayment.status,
      });
    }

    const processEvent = database.transaction(() => {
      const inserted = database.prepare(`
        insert or ignore into payment_events
          (event_id, payment_id, transaction_id, event_type, status, processed_at)
        values (?, ?, ?, ?, ?, ?)
      `).run(eventId, payment.id, transactionId, eventType, callbackStatus, Date.now());
      if (inserted.changes === 0) return 'duplicate';
      if (!applyProviderPayment(payment, providerPayment)) {
        throw new Error('Verified PalmPesa payment could not be applied to its owner.');
      }
      return 'processed';
    })();
    if (processEvent === 'duplicate') {
      response.status(200).json({ received: true, duplicate: true });
      return;
    }
    lastPalmPesaStatusChecks.set(orderId, Date.now());
    console.info('[payment-info] PalmPesa callback processed.', {
      eventId,
      orderId,
      providerStatus: providerPayment.status,
    });
    response.status(200).json({ received: true });
  } catch (error) {
    if (error instanceof PalmPesaOrderNotFoundError) {
      console.warn('[payment-warning] PalmPesa callback order is not yet visible through its status API.', { orderId });
      response.status(503).json({ error: 'PalmPesa payment status is not available yet.' });
      return;
    }
    console.error('[payment-error] PalmPesa callback processing failed.', error instanceof Error ? error.message : 'Unknown error.');
    response.status(500).json({ error: 'PalmPesa callback could not be processed.' });
  }
});

app.post('/api/payments/create', sameOriginBrowserRequest, limitPaymentCreation, async (request, response) => {
  response.setHeader('Cache-Control', 'private, no-store');
  const account = getAccountSession(request);
  if (!account) {
    response.status(401).json({ error: 'Create an account or log in before purchasing premium access.' });
    return;
  }
  const phone = normalizeTanzanianPhone(isRecord(request.body) ? request.body.phone : null);
  if (!phone) {
    response.status(400).json({ error: 'Enter a Tanzanian mobile number starting with 06 or 07.' });
    return;
  }
  if (process.env.PREMIUM_MEDIA_PROTECTION_CONFIRMED !== 'true') {
    response.status(503).json({ error: 'Protected premium video delivery has not been confirmed by the site operator.' });
    return;
  }
  const palmPesaConfig = getPalmPesaConfig();
  if (!palmPesaConfig) {
    response.status(503).json({ error: 'PalmPesa API token is not configured on the server.' });
    return;
  }

  const now = Date.now();
  const pendingPayment = database.prepare(`
    select * from payments
    where user_id = ? and status = 'pending' and dismissed_at is null and created_at > ?
    order by created_at desc limit 1
  `).get(account.user.id, now - PREMIUM_FLOW_SESSION_MS) as PaymentRow | undefined;
  if (pendingPayment?.phone_number && pendingPayment.phone_number !== phone) {
    response.status(409).json({
      error: 'A payment request is already pending for another phone number. Finish or cancel it before starting another.',
    });
    return;
  }
  if (pendingPayment?.provider_transaction_id) {
    response.status(202).json({
      reference: pendingPayment.reference,
      status: 'pending',
      amount: pendingPayment.amount_tzs,
      currency: 'TZS',
    });
    return;
  }

  const paymentAmount = pendingPayment?.amount_tzs ?? PREMIUM_PRICE_TZS;
  const paymentId = pendingPayment?.id ?? randomUUID();
  const reference = pendingPayment?.reference ?? `tx-${Date.now()}-${randomUUID()}`;
  if (!pendingPayment) {
    database.prepare(`
      insert into payments
        (id, reference, provider, amount_tzs, currency, product_id, status, created_at, updated_at, user_id, phone_number)
      values (?, ?, 'palmpesa', ?, 'TZS', ?, 'pending', ?, ?, ?, ?)
    `).run(paymentId, reference, PREMIUM_PRICE_TZS, PREMIUM_PRODUCT_ID, now, now, account.user.id, phone);
  }

  const payload = {
    transaction_id: reference,
    amount: paymentAmount,
    currency: 'TZS',
    phone,
    name: palmPesaConfig.customerName,
    email: palmPesaConfig.customerEmail,
    callback_url: palmPesaConfig.callbackUrl,
    buyer_remarks: 'Wakubwa premium access',
    merchant_remarks: PREMIUM_PRODUCT_ID,
  };

  try {
    const result = await fetch(`${PALMPESA_BASE_URL}/payments`, {
      method: 'POST',
      headers: palmPesaHeaders(palmPesaConfig.token),
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15_000),
    });
    const body: unknown = await result.json().catch(() => null);
    const data = isRecord(body) && isRecord(body.data) ? body.data : null;
    const providerPayment = data &&
      typeof data.transaction_id === 'string' &&
      typeof data.order_id === 'string' &&
      typeof data.status === 'string' &&
      typeof data.amount === 'number' &&
      Number.isSafeInteger(data.amount) &&
      typeof data.currency === 'string'
      ? {
        transaction_id: data.transaction_id,
        order_id: data.order_id,
        status: data.status.trim().toUpperCase(),
        amount: data.amount,
        currency: data.currency.trim().toUpperCase(),
      }
      : null;
    if (
      result.status !== 202 ||
      !isRecord(body) ||
      body.success !== true ||
      !providerPayment ||
      providerPayment.transaction_id !== reference ||
      providerPayment.amount !== paymentAmount ||
      providerPayment.currency !== 'TZS'
    ) {
      if (result.ok || result.status >= 500) {
        response.status(503).json({
          error: 'PalmPesa could not confirm whether it accepted this request. Retry with the same phone number to safely check again.',
        });
        return;
      }
      const providerCode = isRecord(body) && typeof body.code === 'string'
        ? body.code.slice(0, 80)
        : undefined;
      const providerMessage = isRecord(body) && typeof body.message === 'string'
        ? body.message.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 300)
        : isRecord(body) && typeof body.error === 'string'
          ? body.error.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 300)
        : undefined;
      const providerErrors = isRecord(body) && isRecord(body.errors)
        ? Object.fromEntries(Object.entries(body.errors).map(([field, messages]) => [
          field.slice(0, 80),
          (Array.isArray(messages) ? messages : [messages])
            .filter((message): message is string => typeof message === 'string')
            .map((message) => message.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 300)),
        ]))
        : undefined;
      console.error('[payment-error] PalmPesa rejected payment initiation.', {
        httpStatus: result.status,
        providerCode,
        providerMessage,
        providerErrors,
      });
      markPaymentStatus(paymentId, 'INITIATION_FAILED');
      response.status(502).json({
        error: 'PalmPesa could not start the payment. Please try again.',
        ...(providerCode ? { providerCode } : {}),
        ...(providerMessage ? { providerMessage } : {}),
        ...(providerErrors ? { providerErrors } : {}),
      });
      return;
    }
    database.prepare(`
      update payments set provider_transaction_id = ?, provider_status = ?, updated_at = ? where id = ?
    `).run(providerPayment.order_id, providerPayment.status, Date.now(), paymentId);
    lastPalmPesaStatusChecks.delete(providerPayment.order_id);
    response.status(202).json({ reference, status: 'pending', amount: paymentAmount, currency: 'TZS' });
  } catch (error) {
    console.error('[payment-error] PalmPesa could not be reached.', error instanceof Error ? error.message : 'Unknown error.');
    response.status(503).json({
      error: 'PalmPesa could not confirm whether it accepted this request. Retry with the same phone number to safely check again.',
    });
  }
});

app.get('/api/payments/status/:reference', async (request, response) => {
  response.setHeader('Cache-Control', 'private, no-store');
  const account = getAccountSession(request);
  const legacySession = getPremiumSession(request);
  const payment = database.prepare('select * from payments where reference = ?')
    .get(request.params.reference) as PaymentRow | undefined;
  if (!payment || payment.provider !== 'palmpesa') {
    response.status(404).json({ error: 'Payment status is unavailable.' });
    return;
  }
  const ownsPayment = account
    ? payment.user_id === account.user.id
    : !payment.user_id && payment.browser_session_id === legacySession?.session.id;
  if (!ownsPayment) {
    response.status(404).json({ error: 'Payment status is unavailable.' });
    return;
  }

  const canStillCompleteLate = payment.status === 'failed' &&
    payment.provider_status === 'EXPIRED' &&
    payment.created_at > Date.now() - PREMIUM_FLOW_SESSION_MS;
  if ((payment.status === 'pending' || canStillCompleteLate) && payment.provider_transaction_id) {
    const lastCheckAt = lastPalmPesaStatusChecks.get(payment.provider_transaction_id) ?? 0;
    const checkDue = Date.now() - lastCheckAt >= PALMPESA_STATUS_CHECK_INTERVAL_MS;
    if (checkDue) lastPalmPesaStatusChecks.set(payment.provider_transaction_id, Date.now());
    if (checkDue) {
      try {
        const palmPesaConfig = getPalmPesaConfig();
        if (!palmPesaConfig) {
          response.status(503).json({ error: 'PalmPesa payment configuration is invalid.' });
          return;
        }
        const providerPayment = await readPalmPesaPayment(payment.provider_transaction_id, palmPesaConfig.token);
        lastPalmPesaStatusChecks.set(payment.provider_transaction_id, Date.now());
        if (!isPaymentProviderMatch(payment, providerPayment) || !applyProviderPayment(payment, providerPayment)) {
          console.error('[payment-error] Authenticated PalmPesa result did not match or could not be applied.', {
            paymentId: payment.id,
            orderId: payment.provider_transaction_id,
          });
          response.status(502).json({ error: 'PalmPesa payment could not be verified for this account.' });
          return;
        }
        if (!isPalmPesaPendingStatus(providerPayment.status) &&
            !['COMPLETED', 'CANCELLED', 'REJECTED', 'INITIATION_FAILED', 'EXPIRED'].includes(providerPayment.status)) {
          console.warn('[payment-warning] PalmPesa returned an unrecognized payment status; keeping payment pending.', {
            orderId: payment.provider_transaction_id,
            providerStatus: providerPayment.status,
          });
        }
      } catch (error) {
        if (error instanceof PalmPesaOrderNotFoundError) {
          console.warn('[payment-warning] PalmPesa order is not yet available through its status API; keeping payment pending.', {
            orderId: payment.provider_transaction_id,
          });
        } else {
          console.error('[payment-error] PalmPesa status check failed.', error instanceof Error ? error.message : 'Unknown error.');
          response.status(503).json({ error: 'PalmPesa payment confirmation is temporarily unavailable.' });
          return;
        }
      }
    }
  }

  const refreshedPayment = database.prepare('select status, provider_status, created_at from payments where id = ?')
    .get(payment.id) as { status: string; provider_status: string | null; created_at: number };
  const status = refreshedPayment.status === 'failed' &&
    refreshedPayment.provider_status === 'EXPIRED' &&
    refreshedPayment.created_at > Date.now() - PREMIUM_FLOW_SESSION_MS
    ? 'pending'
    : refreshedPayment.status;
  const refreshedLegacySession = legacySession
    ? database.prepare(`
      select id, token_hash, entitlement_id, expires_at, revoked_at
      from premium_sessions where id = ? and revoked_at is null
    `).get(legacySession.session.id) as PremiumSessionRow | undefined
    : undefined;
  const entitlement = account
    ? getActiveUserEntitlement(account.user.id)
    : getActiveEntitlement(refreshedLegacySession ?? null);
  if (!account && entitlement && legacySession && entitlement.id === refreshedLegacySession?.entitlement_id) {
    setPremiumCookie(response, legacySession.token, entitlement.expires_at);
  }
  response.json({
    status,
    amount: payment.amount_tzs,
    accessActive: Boolean(entitlement),
    expiresAt: entitlement ? new Date(entitlement.expires_at).toISOString() : null,
  });
});

app.get('/api/admin/videos', requireAdmin, (_request, response) => {
  response.json(queryData<VideoItem>('select data from videos order by created_at desc'));
});

app.get('/api/admin/users', requireAdmin, (_request, response) => {
  const now = Date.now();
  const users = database.prepare(`
    select u.id, u.username, u.status, u.created_at as createdAt,
      (
        select max(e.expires_at) from entitlements e
        where e.user_id = u.id and e.status = 'active'
          and e.starts_at <= ? and e.expires_at > ?
      ) as accessExpiresAt
    from users u
    order by u.created_at desc
  `).all(now, now);
  const summary = database.prepare(`
    select
      (select count(*) from users) as totalUsers,
      (
        select count(distinct e.user_id)
        from entitlements e
        join payments p on p.id = e.payment_id
        where e.status = 'active' and e.starts_at <= ? and e.expires_at > ?
          and p.status = 'completed' and p.provider != 'admin'
          and p.user_id = e.user_id
      ) as activePaidUsers,
      (
        select count(distinct p.user_id)
        from payments p
        where p.user_id is not null and p.status = 'completed' and p.provider != 'admin'
      ) as paidUsersAllTime
  `).get(now, now);
  response.setHeader('Cache-Control', 'private, no-store');
  response.json({ users, summary });
});

app.post('/api/admin/users/:id/access', requireAdmin, (request, response) => {
  const body = isRecord(request.body) ? request.body : {};
  if (typeof body.active !== 'boolean') {
    response.status(400).json({ error: 'Access state must be true or false.' });
    return;
  }
  const user = database.prepare("select id from users where id = ? and status = 'active'")
    .get(request.params.id) as { id: string } | undefined;
  if (!user) {
    response.status(404).json({ error: 'User not found.' });
    return;
  }

  const now = Date.now();
  if (!body.active) {
    database.prepare(`
      update entitlements set status = 'revoked', updated_at = ?
      where user_id = ? and status = 'active'
    `).run(now, user.id);
    response.json({ active: false, expiresAt: null });
    return;
  }

  const currentEntitlement = database.prepare(`
    select id, expires_at from entitlements
    where user_id = ? and status = 'active' and starts_at <= ? and expires_at > ?
    order by expires_at desc limit 1
  `).get(user.id, now, now) as { id: string; expires_at: number } | undefined;
  if (currentEntitlement) {
    response.json({ active: true, expiresAt: currentEntitlement.expires_at });
    return;
  }

  const paymentId = randomUUID();
  const entitlementId = randomUUID();
  const reference = `admin-grant-${randomUUID()}`;
  const expiresAt = now + PREMIUM_ACCESS_DURATION_MS;
  database.transaction(() => {
    database.prepare(`
      insert into payments
        (id, reference, provider, amount_tzs, currency, product_id, status, created_at, updated_at, confirmed_at, user_id, provider_status)
      values (?, ?, 'admin', 1, 'TZS', 'admin-premium-access', 'completed', ?, ?, ?, ?, 'ADMIN_GRANTED')
    `).run(paymentId, reference, now, now, now, user.id);
    database.prepare(`
      insert into entitlements
        (id, payment_id, user_id, status, starts_at, expires_at, created_at, updated_at)
      values (?, ?, ?, 'active', ?, ?, ?, ?)
    `).run(entitlementId, paymentId, user.id, now, expiresAt, now, now);
  })();
  response.json({ active: true, expiresAt });
});

app.post('/api/admin/users/:id/password', requireAdmin, async (request, response) => {
  const password = isRecord(request.body) && typeof request.body.password === 'string'
    ? request.body.password
    : '';
  if (
    password.length < minimumPasswordLength ||
    password.length > maximumPasswordLength ||
    Buffer.byteLength(password, 'utf8') > maximumPasswordBytes
  ) {
    response.status(400).json({ error: 'Password must be 4 to 10 characters.' });
    return;
  }
  const user = database.prepare('select id from users where id = ?')
    .get(request.params.id) as { id: string } | undefined;
  if (!user) {
    response.status(404).json({ error: 'User not found.' });
    return;
  }
  const passwordHash = await bcrypt.hash(password, 12);
  database.transaction(() => {
    database.prepare('update users set password_hash = ?, updated_at = ? where id = ?')
      .run(passwordHash, Date.now(), user.id);
    database.prepare('delete from user_sessions where user_id = ?').run(user.id);
  })();
  response.json({ reset: true });
});

app.delete('/api/admin/users/:id', requireAdmin, (request, response) => {
  const user = database.prepare('select id from users where id = ?')
    .get(request.params.id) as { id: string } | undefined;
  if (!user) {
    response.status(404).json({ error: 'User not found.' });
    return;
  }
  database.transaction(() => {
    database.prepare('update payments set user_id = null where user_id = ?').run(user.id);
    database.prepare('update entitlements set user_id = null where user_id = ?').run(user.id);
    database.prepare('delete from users where id = ?').run(user.id);
  })();
  response.json({ deleted: true });
});

app.post('/api/admin/featured-video', requireAdmin, (request, response) => {
  const videoId = isRecord(request.body) ? request.body.videoId : undefined;
  if (videoId !== null && typeof videoId !== 'string') {
    response.status(400).json({ error: 'A video ID or null is required.' });
    return;
  }
  if (videoId !== null && !database.prepare('select 1 from videos where id = ?').get(videoId)) {
    response.status(404).json({ error: 'The selected video does not exist.' });
    return;
  }

  if (videoId === null) {
    database.prepare('delete from app_settings where key = ?').run('featured_video_id');
  } else {
    database.prepare(`
      insert into app_settings (key, value) values ('featured_video_id', ?)
      on conflict(key) do update set value = excluded.value
    `).run(videoId);
  }

  const savedId = database.prepare('select value from app_settings where key = ?')
    .get('featured_video_id') as { value: string } | undefined;
  const fallbackId = (database.prepare('select id from videos order by created_at desc limit 1')
    .get() as { id: string } | undefined)?.id ?? null;
  response.json({ featuredVideoId: savedId?.value ?? fallbackId });
});

app.get('/api/videos/:id/playback', (request, response) => {
  response.setHeader('Cache-Control', 'private, no-store');
  const video = getVideo(request.params.id);
  const videoUrl = normalizeVideoUrl(video?.videoUrl);
  if (!video || !videoUrl) {
    if (video?.videoUrl) {
      response.status(422).json({ error: 'This video has an invalid URL. Update it with one complete video link.' });
      return;
    }
    response.status(404).json({ error: 'Video playback is unavailable.' });
    return;
  }
  if (video.isPremium && !getRequestEntitlement(request)) {
    response.status(403).json({ error: 'Premium access is required to watch this video.' });
    return;
  }
  const source = new URL(videoUrl);
  const format = source.pathname.toLowerCase().endsWith('.m3u8') ? 'hls' : 'file';
  if (!video.isPremium && source.protocol !== 'https:') {
    response.json({ url: videoUrl, format });
    return;
  }
  try {
    resolveAllowedMediaUrl(videoUrl, videoUrl, `${source.pathname}${source.search}`);
    const resource = encodeURIComponent(`${source.pathname}${source.search}`);
    response.json({ url: `/api/videos/${encodeURIComponent(video.id)}/stream?resource=${resource}`, format });
  } catch {
    response.status(503).json({ error: 'This video source cannot be played through the secure stream.' });
  }
});

app.get('/api/videos/:id/stream', async (request, response) => {
  response.setHeader('Cache-Control', 'private, no-store');
  const video = getVideo(request.params.id);
  const videoUrl = normalizeVideoUrl(video?.videoUrl);
  if (!video || !videoUrl) {
    if (video?.videoUrl) {
      response.status(422).json({ error: 'This video has an invalid URL.' });
      return;
    }
    response.status(404).json({ error: 'Video stream is unavailable.' });
    return;
  }
  if (video.isPremium && !getRequestEntitlement(request)) {
    response.status(403).json({ error: 'Premium access is required to watch this video.' });
    return;
  }
  const resource = typeof request.query.resource === 'string' ? request.query.resource : null;
  if (!resource) {
    response.status(400).json({ error: 'Invalid video resource.' });
    return;
  }

  try {
    const source = new URL(videoUrl);
    const target = resolveAllowedMediaUrl(videoUrl, videoUrl, resource);
    const headers = new Headers();
    for (const header of ['range', 'if-range', 'if-none-match']) {
      const value = request.get(header);
      if (value) headers.set(header, value);
    }
    const referer = request.get('referer');
    headers.set('Referer', referer || `${request.protocol}://${request.get('host')}/`);
    const upstream = await fetch(target, {
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
    const isManifest = target.pathname.toLowerCase().endsWith('.m3u8') ||
      upstream.headers.get('content-type')?.includes('mpegurl');
    response.status(upstream.status);
    for (const header of ['content-type', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
      const value = upstream.headers.get(header);
      if (value) response.setHeader(header, value);
    }
    if (isManifest && upstream.ok) {
      const rewritten = rewriteHlsManifest(await upstream.text(), videoUrl, target.toString(), video.id);
      response.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      response.setHeader('Content-Length', Buffer.byteLength(rewritten));
      response.end(rewritten);
      return;
    }
    const contentLength = upstream.headers.get('content-length');
    if (contentLength) response.setHeader('Content-Length', contentLength);
    if (!upstream.body) {
      response.end();
      return;
    }
    Readable.from(upstream.body as unknown as AsyncIterable<Uint8Array>)
      .on('error', () => response.destroy())
      .pipe(response);
  } catch {
    if (!response.headersSent) response.status(502).json({ error: 'Video stream is temporarily unavailable.' });
    else response.destroy();
  }
});

app.get('/api/content', (_request, response) => {
  const postRows = database.prepare(`
    select data, created_at as createdAt from posts order by created_at desc
  `).all() as Array<{ data: string; createdAt: number }>;
  const videoRows = database.prepare(`
    select data, created_at as createdAt from videos order by created_at desc, rowid desc
  `).all() as Array<{ data: string; createdAt: number }>;
  const videos = videoRows.map(({ data, createdAt }) => {
    const video = JSON.parse(data) as VideoItem;
    return { ...video, createdAt: timestampInMilliseconds(createdAt) };
  });
  const savedFeaturedVideo = database.prepare('select value from app_settings where key = ?')
    .get('featured_video_id') as { value: string } | undefined;
  const featuredVideoId = savedFeaturedVideo && videos.some((video) => video.id === savedFeaturedVideo.value)
    ? savedFeaturedVideo.value
    : videos[0]?.id ?? null;
  const comments = database.prepare('select post_id, data from post_comments order by created_at asc')
    .all() as Array<{ post_id: string; data: string }>;
  const commentsByPost = new Map<string, Comment[]>();
  for (const row of comments) {
    const postComments = commentsByPost.get(row.post_id) ?? [];
    postComments.push(JSON.parse(row.data) as Comment);
    commentsByPost.set(row.post_id, postComments);
  }
  response.json({
    posts: postRows.map(({ data, createdAt }) => {
      const post = JSON.parse(data) as Post;
      return {
        ...post,
        createdAt: timestampInMilliseconds(createdAt),
        comments: commentsByPost.get(post.id) ?? [],
      };
    }),
    videos: videos.map(publicVideo),
    featuredVideoId,
    galleryImages: queryData<GalleryImage>('select data from gallery_images order by created_at desc'),
    products: queryData<ShopProduct>('select data from products order by created_at desc'),
  });
});

app.post('/api/content/import-local', requireAdmin, (request, response) => {
  const { posts, videos, galleryImages } = isRecord(request.body) ? request.body : {};
  const videoCatalogReplaced = Boolean(database.prepare('select value from app_settings where key = ?')
    .get('storage_video_catalog_replaced'));
  if (
    !Array.isArray(posts) ||
    !posts.every(isPost) ||
    !Array.isArray(videos) ||
    (!videoCatalogReplaced && !videos.every(isVideo)) ||
    !Array.isArray(galleryImages) ||
    !galleryImages.every(isGalleryImage)
  ) {
    response.status(400).json({ error: 'Legacy browser content has an invalid format.' });
    return;
  }

  const migrationKey = 'legacy_localstorage_imported';
  if (database.prepare('select value from app_settings where key = ?').get(migrationKey)) {
    response.json({ imported: false });
    return;
  }

  const importLegacyContent = database.transaction(() => {
    for (const [index, post] of posts.entries()) {
      const { comments = [], createdAt: _createdAt, ...postData } = post;
      database.prepare(`
        insert into posts (id, slug, data, created_at) values (?, ?, ?, ?)
        on conflict(id) do update set slug = excluded.slug, data = excluded.data
      `).run(post.id, post.slug, JSON.stringify(postData), Date.now() + posts.length - index);
      for (const comment of comments) {
        database.prepare('insert or ignore into post_comments (id, post_id, data) values (?, ?, ?)')
          .run(comment.id, post.id, JSON.stringify(comment));
      }
    }
    if (!videoCatalogReplaced) {
      for (const video of videos) {
        const { createdAt: _createdAt, ...videoData } = video;
        database.prepare(`
          insert into videos (id, data) values (?, ?)
          on conflict(id) do update set data = excluded.data
        `).run(video.id, JSON.stringify(videoData));
      }
    }
    for (const image of galleryImages) {
      database.prepare(`
        insert into gallery_images (id, data) values (?, ?)
        on conflict(id) do update set data = excluded.data
      `).run(image.id, JSON.stringify(image));
    }
    database.prepare('insert into app_settings (key, value) values (?, ?)').run(migrationKey, 'true');
  });
  importLegacyContent();
  response.json({ imported: true });
});

app.post('/api/posts', requireAdmin, (request, response) => {
  const post = request.body as Post;
  if (!isPost(post)) {
    response.status(400).json({ error: 'A post requires an id, title, slug, image, categories, and content.' });
    return;
  }
  const { comments: _comments, createdAt: _createdAt, ...storedPost } = post;
  database.prepare(`
    insert into posts (id, slug, data, created_at) values (?, ?, ?, ?)
    on conflict(id) do update set slug = excluded.slug, data = excluded.data
  `).run(post.id, post.slug, JSON.stringify(storedPost), Date.now());
  response.json({ success: true });
});

app.delete('/api/posts/:id', requireAdmin, (request, response) => {
  database.prepare('delete from posts where id = ?').run(request.params.id);
  response.json({ success: true });
});

app.post('/api/videos', requireAdmin, (request, response) => {
  const video = request.body as VideoItem;
  if (!isVideo(video)) {
    response.status(400).json({ error: 'A video needs an id, title, thumbnail, description, and one valid video URL.' });
    return;
  }
  const { createdAt: _createdAt, ...storedVideo } = video;
  database.prepare(`
    insert into videos (id, data) values (?, ?)
    on conflict(id) do update set data = excluded.data
  `).run(video.id, JSON.stringify(storedVideo));
  response.json({ success: true });
});

app.delete('/api/videos/:id', requireAdmin, (request, response) => {
  database.prepare('delete from videos where id = ?').run(request.params.id);
  database.prepare('delete from app_settings where key = ? and value = ?')
    .run('featured_video_id', request.params.id);
  response.json({ success: true });
});

app.post('/api/gallery', requireAdmin, (request, response) => {
  const image = request.body as GalleryImage;
  if (!isGalleryImage(image)) {
    response.status(400).json({ error: 'A gallery image requires an id and URL.' });
    return;
  }
  database.prepare(`
    insert into gallery_images (id, data) values (?, ?)
    on conflict(id) do update set data = excluded.data
  `).run(image.id, JSON.stringify(image));
  response.json({ success: true });
});

app.delete('/api/gallery/:id', requireAdmin, (request, response) => {
  database.prepare('delete from gallery_images where id = ?').run(request.params.id);
  response.json({ success: true });
});

app.post('/api/products', requireAdmin, (request, response) => {
  const product = request.body as ShopProduct;
  if (!isShopProduct(product)) {
    response.status(400).json({ error: 'A product requires a title, image link, description, and valid product details.' });
    return;
  }
  database.prepare(`
    insert into products (id, data, created_at) values (?, ?, ?)
    on conflict(id) do update set data = excluded.data
  `).run(product.id, JSON.stringify(product), Date.now());
  response.json({ success: true });
});

app.delete('/api/products/:id', requireAdmin, (request, response) => {
  database.prepare('delete from products where id = ?').run(request.params.id);
  response.json({ success: true });
});

app.post('/api/posts/:id/comments', (request, response) => {
  const comment = request.body as Comment;
  const postId = request.params.id;
  if (!isComment(comment)) {
    response.status(400).json({ error: 'A comment requires an id, author, date, and content.' });
    return;
  }
  const postExists = database.prepare('select 1 from posts where id = ?').get(postId);
  if (!postExists) {
    response.status(404).json({ error: 'The requested post does not exist.' });
    return;
  }
  database.prepare('insert into post_comments (id, post_id, data) values (?, ?, ?)')
    .run(comment.id, postId, JSON.stringify(comment));
  response.json({ success: true });
});

app.use('/api', (_request, response) => {
  response.status(404).json({ error: 'API endpoint not found.' });
});

const port = Number(process.env.PORT || 3000);

if (process.env.NODE_ENV === 'production') {
  const distPath = path.join(projectRoot, 'dist');
  app.use(express.static(distPath));
  app.get('*', (_request, response) => {
    response.sendFile(path.join(distPath, 'index.html'));
  });
} else {
  const vite = await createViteServer({
    configFile: path.join(projectRoot, 'vite.config.ts'),
    server: {
      middlewareMode: true,
      hmr: process.env.DISABLE_HMR === 'true' ? false : { server: httpServer },
    },
    appType: 'custom',
  });
  app.use(vite.middlewares);
  app.use('*', async (request, response, next) => {
    try {
      const template = readFileSync(path.join(projectRoot, 'index.html'), 'utf-8');
      const html = await vite.transformIndexHtml(request.originalUrl, template);
      response.status(200).setHeader('Content-Type', 'text/html').end(html);
    } catch (error) {
      vite.ssrFixStacktrace(error as Error);
      next(error);
    }
  });
}

app.use((error: unknown, _request: Request, response: Response, _next: NextFunction) => {
  if (error instanceof URIError) {
    response.status(400).json({ error: 'Invalid URL path.' });
    return;
  }
  if (isRecord(error) && typeof error.status === 'number') {
    const message = error.status === 413 ? 'Request body is too large.' : 'Invalid request.';
    response.status(error.status).json({ error: message });
    return;
  }
  if (isRecord(error) && typeof error.code === 'string' && error.code.startsWith('SQLITE_CONSTRAINT')) {
    response.status(409).json({ error: 'This content conflicts with an existing record.' });
    return;
  }
  console.error('Request failed:', error);
  response.status(500).json({ error: 'An unexpected server error occurred.' });
});

httpServer.listen(port, () => {
  console.log(`Website and local SQLite API listening on port ${port}`);
  console.log(`SQLite database: ${databasePath}`);
});

const shutdown = () => {
  httpServer.close(() => {
    database.close();
    process.exit(0);
  });
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
