import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import bcrypt from 'bcryptjs';
import { fileURLToPath } from 'node:url';

type VideoRow = { id: string; data: string };

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const getAvailablePort = async () => new Promise<number>((resolve, reject) => {
  const server = net.createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    if (!address || typeof address === 'string') {
      server.close();
      reject(new Error('Could not allocate a local test port.'));
      return;
    }
    const { port } = address;
    server.close((error) => error ? reject(error) : resolve(port));
  });
});

const waitForServer = async (child: ChildProcess, url: string) => {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`Test server exited with ${child.exitCode}.`);
    try {
      const response = await fetch(`${url}/api/content`);
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('Test server did not start in time.');
};

test('PalmPesa purchases grant five-hour access and authorize every premium stream', async (t) => {
  const tempDirectory = mkdtempSync(path.join(os.tmpdir(), 'blog-premium-integration-'));
  const databasePath = path.join(tempDirectory, 'blog.sqlite');
  const port = await getAvailablePort();
  const origin = `http://127.0.0.1:${port}`;
  const existingDatabase = new Database(databasePath);
  existingDatabase.exec(`
    create table videos (
      id text primary key,
      data text not null,
      created_at integer not null default (unixepoch())
    )
  `);
  const insertExistingVideo = existingDatabase.prepare('insert into videos (id, data) values (?, ?)');
  for (let index = 0; index < 8; index += 1) {
    insertExistingVideo.run(`legacy-video-${index + 1}`, JSON.stringify({
      id: `legacy-video-${index + 1}`,
      title: `Existing video ${index + 1}`,
      duration: '5:00',
      views: '1K views',
      uploadDate: 'Yesterday',
      thumbnail: `https://covers.test/${index + 1}.jpg`,
      videoUrl: 'https://old.example/video.mp4',
      isPremium: false,
      channelName: index === 0 ? 'MagazineSpare TV Broadcast' : 'Existing channel',
      description: 'Existing description',
      likes: '1K',
    }));
  }
  const setVideoPublicationTime = existingDatabase.prepare('update videos set created_at = ? where id = ?');
  for (let index = 0; index < 8; index += 1) {
    setVideoPublicationTime.run(Math.floor(Date.now() / 1000) - index * 60, `legacy-video-${index + 1}`);
  }
  existingDatabase.close();

  const child = spawn(process.execPath, ['--import', 'tsx', '--import', './tests/mockPaymentProvider.ts', 'server.ts'], {
    cwd: projectRoot,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      PORT: String(port),
      DB_PATH: databasePath,
      ADMIN_EMAIL: 'admin@test.example',
      ADMIN_PASSWORD: 'test-only-admin-password-long-enough',
      PALMPESA_API_TOKEN: 'test-provider-token',
      APP_BASE_URL: 'https://wakubwa.chombezo.online',
      PALMPESA_CALLBACK_URL: '',
      PALMPESA_CUSTOMER_EMAIL: '',
      PALMPESA_CUSTOMER_NAME: '',
      PALMPESA_SIGNING_SECRET: 'integration-test-callback-secret',
      PREMIUM_MEDIA_PROTECTION_CONFIRMED: 'true',
    },
    stdio: 'ignore',
  });

  t.after(async () => {
    if (child.exitCode === null) {
      const exit = once(child, 'exit');
      child.kill('SIGTERM');
      await Promise.race([exit, new Promise((resolve) => setTimeout(resolve, 3000))]);
    }
    rmSync(tempDirectory, { recursive: true, force: true });
  });

  await waitForServer(child, origin);
  const database = new Database(databasePath);
  const rows = database.prepare('select id, data from videos order by id').all() as VideoRow[];
  assert.equal(rows.length, 8);
  for (const [index, row] of rows.entries()) {
    const video = JSON.parse(row.data) as Record<string, unknown>;
    assert.equal(row.id, `legacy-video-${index + 1}`);
    assert.equal(video.videoUrl, 'https://old.example/video.mp4');
    assert.equal(video.isPremium, false);
    assert.equal(video.thumbnail, `https://covers.test/${index + 1}.jpg`);
    if (index === 0) assert.equal(video.channelName, 'MagazineSpare TV Broadcast');
  }
  const premiumVideos = rows.slice(0, 3).map((row, index) => {
    const video = JSON.parse(row.data) as Record<string, unknown>;
    video.isPremium = true;
    video.videoUrl = `https://cdn.test/video-${index + 1}/playlist.m3u8`;
    database.prepare('update videos set data = ? where id = ?').run(JSON.stringify(video), row.id);
    return row.id;
  });
  const freeVideoId = rows[3].id;
  const freeVideo = JSON.parse(rows[3].data) as Record<string, unknown>;
  freeVideo.videoUrl = 'https://vz-test-1.b-cdn.net/free-video/playlist.m3u8';
  database.prepare('update videos set data = ? where id = ?').run(JSON.stringify(freeVideo), freeVideoId);
  const cloudinaryVideoId = rows[4].id;
  const cloudinaryVideo = JSON.parse(rows[4].data) as Record<string, unknown>;
  cloudinaryVideo.videoUrl = 'https://res.cloudinary.com/test/video/upload/sample.mp4';
  database.prepare('update videos set data = ? where id = ?').run(JSON.stringify(cloudinaryVideo), cloudinaryVideoId);
  const malformedVideoId = rows[5].id;
  const malformedVideo = JSON.parse(rows[5].data) as Record<string, unknown>;
  malformedVideo.videoUrl = 'sthttps//vhttps://kayatan.cc/video.mp4z-6aac71b9.b-cdn.net/playlist.m3u8ream.mux.com/highest.mp4';
  database.prepare('update videos set data = ? where id = ?').run(JSON.stringify(malformedVideo), malformedVideoId);
  database.close();

  let premiumCookie = '';
  let accountCookie = '';
  const request = async (pathname: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set('X-Forwarded-Proto', 'https');
    const cookies = [accountCookie, premiumCookie].filter(Boolean).join('; ');
    if (cookies) headers.set('Cookie', cookies);
    const response = await fetch(`${origin}${pathname}`, { ...init, headers });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie?.startsWith('blog_premium_session=')) premiumCookie = setCookie.split(';')[0];
    if (setCookie?.startsWith('blog_user_session=')) accountCookie = setCookie.split(';')[0];
    return response;
  };

  const contentResponse = await request('/api/content');
  const content = await contentResponse.json() as {
    videos: Array<{ id: string; createdAt?: number; isPremium?: boolean }>;
    featuredVideoId: string | null;
  };
  assert.equal(content.featuredVideoId, content.videos[0]?.id);
  assert.deepEqual(
    content.videos.slice(0, rows.length).map((video) => video.id),
    rows.map((row) => row.id),
  );
  assert.ok(content.videos.slice(0, rows.length).every((video, index, list) =>
    index === 0 || (list[index - 1].createdAt ?? 0) >= (video.createdAt ?? 0),
  ));
  const callbackHealthResponse = await fetch(`${origin}/api/webhook/palmpesa`);
  assert.equal(callbackHealthResponse.status, 200);
  assert.deepEqual(await callbackHealthResponse.json(), {
    ready: true,
    callbackMethod: 'POST',
    callbackPath: '/api/webhook/palmpesa',
    checkoutEnabled: true,
  });
  const malformedPathResponse = await fetch(`${origin}/%c0`);
  assert.equal(malformedPathResponse.status, 400);
  assert.deepEqual(await malformedPathResponse.json(), { error: 'Invalid URL path.' });
  for (const id of premiumVideos) {
    const publicVideo = content.videos.find((video) => video.id === id);
    assert.equal(publicVideo?.isPremium, true);
    assert.equal(Object.hasOwn(publicVideo ?? {}, 'videoUrl'), false);
    assert.equal((await request(`/api/videos/${id}/playback`)).status, 403);
    assert.equal((await request(`/api/videos/${id}/stream?resource=%2Fvideo-1%2Fplaylist.m3u8`)).status, 403);
  }
  assert.equal((await fetch(`${origin}/api/videos/${premiumVideos[0]}/playback`, {
    headers: { Cookie: 'blog_premium_session=invalid-token' },
  })).status, 403);
  const freePlaybackResponse = await request(`/api/videos/${freeVideoId}/playback`);
  const freePlayback = await freePlaybackResponse.json() as { url: string; format: string };
  assert.equal(freePlaybackResponse.status, 200);
  assert.equal(freePlayback.format, 'hls');
  assert.ok(freePlayback.url.startsWith(`/api/videos/${freeVideoId}/stream?resource=`));
  const freePlaylistResponse = await request(freePlayback.url);
  assert.equal(freePlaylistResponse.status, 200);
  assert.match(await freePlaylistResponse.text(), /\/api\/videos\//);
  const cloudinaryPlaybackResponse = await request(`/api/videos/${cloudinaryVideoId}/playback`);
  const cloudinaryPlayback = await cloudinaryPlaybackResponse.json() as { url: string; format: string };
  assert.equal(cloudinaryPlaybackResponse.status, 200);
  assert.equal(cloudinaryPlayback.format, 'file');
  assert.ok(cloudinaryPlayback.url.startsWith(`/api/videos/${cloudinaryVideoId}/stream?resource=`));
  const cloudinaryRangeResponse = await request(cloudinaryPlayback.url, {
    headers: { Range: 'bytes=0-1' },
  });
  assert.equal(cloudinaryRangeResponse.status, 206);
  assert.equal(cloudinaryRangeResponse.headers.get('accept-ranges'), 'bytes');
  assert.equal(cloudinaryRangeResponse.headers.get('content-range'), 'bytes 0-1/4');
  const malformedPlaybackResponse = await request(`/api/videos/${malformedVideoId}/playback`);
  assert.equal(malformedPlaybackResponse.status, 422);
  assert.match((await malformedPlaybackResponse.json() as { error: string }).error, /invalid URL/i);
  assert.equal((await request('/api/admin/videos')).status, 401);
  assert.equal((await request('/api/admin/users')).status, 401);
  assert.equal((await request('/api/admin/featured-video', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ videoId: freeVideoId }),
  })).status, 401);
  assert.deepEqual(await (await request('/api/account/session')).json(), {
    authenticated: false,
    username: null,
  });
  assert.equal((await request('/api/payments/create', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone: '0712345678' }),
  })).status, 401);
  assert.equal((await request('/api/account/register', {
    method: 'POST',
    headers: { Origin: 'https://attacker.example', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'attacker',
      password: 'a-secure-password-2026',
      confirmPassword: 'a-secure-password-2026',
    }),
  })).status, 403);
  const invalidRegistration = await request('/api/account/register', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'x',
      password: 'short',
      confirmPassword: 'different',
    }),
  });
  assert.equal(invalidRegistration.status, 400);
  const shortUsernameRegistration = await request('/api/account/register', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'abc',
      password: 'Correct Horse Battery 2026!',
      confirmPassword: 'Correct Horse Battery 2026!',
    }),
  });
  assert.equal(shortUsernameRegistration.status, 400);
  const shortPasswordRegistration = await request('/api/account/register', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'short-password',
      password: 'abc',
      confirmPassword: 'abc',
    }),
  });
  assert.equal(shortPasswordRegistration.status, 400);
  const longPasswordRegistration = await request('/api/account/register', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'long-password',
      password: 'abcdefghijk',
      confirmPassword: 'abcdefghijk',
    }),
  });
  assert.equal(longPasswordRegistration.status, 400);
  const mismatchedPasswordRegistration = await request('/api/account/register', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'password-mismatch',
      password: 'Abc123',
      confirmPassword: 'Abc124',
    }),
  });
  assert.equal(mismatchedPasswordRegistration.status, 400);
  const registration = await request('/api/account/register', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'Davis123',
      password: '1234',
      confirmPassword: '1234',
    }),
  });
  assert.equal(registration.status, 201);
  assert.deepEqual(await registration.json(), {
    message: 'Your account has been created successfully. Please log in to continue.',
  });
  assert.deepEqual(await (await request('/api/account/session')).json(), {
    authenticated: false,
    username: null,
  });
  const accountDatabase = new Database(databasePath, { readonly: true });
  const savedAccount = accountDatabase.prepare(`
    select id, password_hash from users where username_normalized = 'davis123'
  `).get() as { id: string; password_hash: string };
  assert.match(savedAccount.password_hash, /^\$2b\$12\$/);
  assert.equal(await bcrypt.compare('1234', savedAccount.password_hash), true);
  accountDatabase.close();
  const duplicateRegistration = await request('/api/account/register', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'dAVIS123',
      password: 'Other12',
      confirmPassword: 'Other12',
    }),
  });
  assert.equal(duplicateRegistration.status, 409);
  assert.equal((await duplicateRegistration.json() as { error: string }).error,
    'This username is already taken. Please choose another username or log in.');
  const invalidLogin = await request('/api/account/login', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'Davis123', password: 'wrong1' }),
  });
  assert.equal(invalidLogin.status, 401);
  const accountLogin = await request('/api/account/login', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'davis123', password: '1234' }),
  });
  assert.equal(accountLogin.status, 200);
  assert.deepEqual(await accountLogin.json(), { authenticated: true, username: 'Davis123' });
  assert.match(accountCookie, /^blog_user_session=/);
  const rawUserToken = decodeURIComponent(accountCookie.slice('blog_user_session='.length));
  const sessionDatabase = new Database(databasePath, { readonly: true });
  const savedUserSession = sessionDatabase.prepare('select token_hash from user_sessions where user_id = ?')
    .get(savedAccount.id) as { token_hash: string };
  assert.equal(savedUserSession.token_hash, createHash('sha256').update(rawUserToken).digest('hex'));
  assert.notEqual(savedUserSession.token_hash, rawUserToken);
  sessionDatabase.close();
  const accountSession = await request('/api/account/session');
  assert.deepEqual(await accountSession.json(), { authenticated: true, username: 'Davis123' });
  assert.equal((await request('/api/payments/create', {
    method: 'POST',
    headers: { Origin: 'https://attacker.example', 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone: '0712345678' }),
  })).status, 403);

  const pendingResponse = await request('/api/payments/create', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone: '0612345678', amount: 1 }),
  });
  assert.equal(pendingResponse.status, 202);
  const pending = await pendingResponse.json() as { reference: string; amount: number };
  assert.equal(pending.amount, 1500);
  assert.match(pending.reference, /^tx-/);
  const pendingStatus = await request(`/api/payments/status/${encodeURIComponent(pending.reference)}`);
  assert.equal(pendingStatus.status, 200);
  assert.equal((await pendingStatus.json() as { status: string }).status, 'pending');
  assert.equal((await (await request('/api/access/status')).json() as { active: boolean }).active, false);
  assert.equal((await request(`/api/videos/${premiumVideos[0]}/playback`)).status, 403);

  const abandonResponse = await request('/api/payments/abandon', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ reference: pending.reference }),
  });
  assert.equal(abandonResponse.status, 200);
  assert.equal((await abandonResponse.json() as { abandoned: boolean }).abandoned, true);
  assert.equal((await (await request('/api/access/status')).json() as { pendingReference: string | null }).pendingReference, null);

  const davisCookie = accountCookie;
  assert.equal((await request('/api/account/register', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'other-user',
      password: 'A1b2C3d4E5',
      confirmPassword: 'A1b2C3d4E5',
    }),
  })).status, 201);
  const otherLogin = await request('/api/account/login', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'other-user', password: 'A1b2C3d4E5' }),
  });
  assert.equal(otherLogin.status, 200);
  const otherCookie = accountCookie;

  const rejectedInitiation = await request('/api/payments/create', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone: '0699999999' }),
  });
  assert.equal(rejectedInitiation.status, 502);
  assert.deepEqual(await rejectedInitiation.json(), {
    error: 'PalmPesa could not start the payment. Please try again.',
    providerCode: 'TEST_REJECTED',
    providerMessage: 'Test payment rejection.',
  });

  const missingProviderOrderResponse = await request('/api/payments/create', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone: '0688888888' }),
  });
  assert.equal(missingProviderOrderResponse.status, 202);
  const missingProviderOrder = await missingProviderOrderResponse.json() as { reference: string };
  const missingProviderOrderStatus = await request(
    `/api/payments/status/${encodeURIComponent(missingProviderOrder.reference)}`,
  );
  assert.equal(missingProviderOrderStatus.status, 200);
  assert.equal((await missingProviderOrderStatus.json() as { status: string }).status, 'pending');
  assert.equal((await (await request('/api/payments/abandon', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ reference: missingProviderOrder.reference }),
  })).json() as { abandoned: boolean }).abandoned, true);

  const cancelledResponse = await request('/api/payments/create', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone: '0622345678' }),
  });
  assert.equal(cancelledResponse.status, 202, await cancelledResponse.clone().text());
  const cancelled = await cancelledResponse.json() as { reference: string };
  const cancelledStatus = await request(`/api/payments/status/${encodeURIComponent(cancelled.reference)}`);
  assert.equal((await cancelledStatus.json() as { status: string }).status, 'cancelled');
  assert.equal((await (await request('/api/access/status')).json() as { active: boolean }).active, false);

  const failedResponse = await request('/api/payments/create', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone: '0692345678' }),
  });
  assert.equal(failedResponse.status, 202, await failedResponse.clone().text());
  const failed = await failedResponse.json() as { reference: string };
  const failedStatus = await request(`/api/payments/status/${encodeURIComponent(failed.reference)}`);
  assert.equal((await failedStatus.json() as { status: string }).status, 'failed');
  assert.equal((await (await request('/api/access/status')).json() as { active: boolean }).active, false);
  accountCookie = davisCookie;

  const paidResponse = await request('/api/payments/create', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone: '0712345678' }),
  });
  assert.equal(paidResponse.status, 202);
  const paid = await paidResponse.json() as { reference: string };
  const paidStatusResponse = await request(`/api/payments/status/${encodeURIComponent(paid.reference)}`);
  const paidStatus = await paidStatusResponse.json() as { status: string; accessActive: boolean; expiresAt: string };
  assert.equal(paidStatus.status, 'completed');
  assert.equal(paidStatus.accessActive, true);
  assert.ok(Date.parse(paidStatus.expiresAt) - Date.now() <= 5 * 60 * 60 * 1000);
  assert.ok(Date.parse(paidStatus.expiresAt) - Date.now() > 4 * 60 * 60 * 1000);
  assert.equal((await (await request('/api/access/status')).json() as { active: boolean }).active, true);

  const premiumPlayback = await request(`/api/videos/${premiumVideos[0]}/playback`);
  const playback = await premiumPlayback.json() as { url: string; format: string };
  assert.equal(premiumPlayback.status, 200);
  assert.equal(playback.format, 'hls');
  assert.ok(playback.url.startsWith('/api/videos/'));
  assert.doesNotMatch(playback.url, /cdn\.test/);
  for (const videoId of premiumVideos) {
    assert.equal((await request(`/api/videos/${videoId}/playback`)).status, 200);
  }

  for (const [index, videoId] of premiumVideos.entries()) {
    const streamResponse = await request(
      `/api/videos/${videoId}/stream?resource=${encodeURIComponent(`/video-${index + 1}/playlist.m3u8`)}`,
    );
    assert.equal(streamResponse.status, 200);
  }
  const playlistResponse = await request(`/api/videos/${premiumVideos[0]}/stream?resource=%2Fvideo-1%2Fplaylist.m3u8`);
  const playlist = await playlistResponse.text();
  assert.equal(playlistResponse.status, 200);
  assert.doesNotMatch(playlist, /cdn\.test/);
  const childPlaylistPath = playlist.split('\n').find((line) => line.startsWith('/api/videos/'));
  assert.ok(childPlaylistPath);
  const childPlaylistResponse = await request(childPlaylistPath);
  const childPlaylist = await childPlaylistResponse.text();
  const segmentPath = childPlaylist.split('\n').find((line) => line.startsWith('/api/videos/'));
  assert.ok(segmentPath);
  const segmentResponse = await request(segmentPath, { headers: { Range: 'bytes=0-1' } });
  assert.equal(segmentResponse.status, 206);
  assert.equal(segmentResponse.headers.get('content-range'), 'bytes 0-1/4');

  const databaseForAssertions = new Database(databasePath);
  const premiumMp4 = JSON.parse(rows[0].data) as Record<string, unknown>;
  premiumMp4.videoUrl = 'https://cdn.test/video-1/video.mp4';
  premiumMp4.isPremium = true;
  databaseForAssertions.prepare('update videos set data = ? where id = ?')
    .run(JSON.stringify(premiumMp4), premiumVideos[0]);
  const premiumMp4PlaybackResponse = await request(`/api/videos/${premiumVideos[0]}/playback`);
  const premiumMp4Playback = await premiumMp4PlaybackResponse.json() as { url: string; format: string };
  assert.equal(premiumMp4PlaybackResponse.status, 200);
  assert.equal(premiumMp4Playback.format, 'file');
  assert.ok(premiumMp4Playback.url.startsWith(`/api/videos/${premiumVideos[0]}/stream?resource=`));
  const premiumMp4RangeResponse = await request(premiumMp4Playback.url, { headers: { Range: 'bytes=0-1' } });
  assert.equal(premiumMp4RangeResponse.status, 206);
  assert.equal(premiumMp4RangeResponse.headers.get('content-range'), 'bytes 0-1/4');

  const paymentRow = databaseForAssertions.prepare('select id, user_id, amount_tzs from payments where reference = ?')
    .get(paid.reference) as { id: string; user_id: string; amount_tzs: number };
  assert.equal(paymentRow.user_id, savedAccount.id);
  assert.equal(paymentRow.amount_tzs, 1500);
  assert.equal((databaseForAssertions.prepare('select user_id from entitlements where payment_id = ?')
    .get(paymentRow.id) as { user_id: string }).user_id, savedAccount.id);
  const entitlementCount = (databaseForAssertions.prepare('select count(*) as count from entitlements').get() as { count: number }).count;
  let adminGrantCount = 0;
  const repeatedStatusChecks = await Promise.all([1, 2].map(() =>
    request(`/api/payments/status/${encodeURIComponent(paid.reference)}`)));
  assert.ok(repeatedStatusChecks.every((response) => response.status === 200));
  assert.equal((databaseForAssertions.prepare('select count(*) as count from entitlements').get() as { count: number }).count, entitlementCount);
  assert.equal((await request(`/api/payments/status/not-this-browser`)).status, 404);

  accountCookie = otherCookie;
  assert.deepEqual(await (await request('/api/account/session')).json(), {
    authenticated: true,
    username: 'other-user',
  });
  assert.equal(premiumCookie, '');
  assert.equal((await (await request('/api/access/status')).json() as { active: boolean }).active, false);
  assert.equal((await request(`/api/payments/status/${encodeURIComponent(paid.reference)}`)).status, 404);
  for (const videoId of premiumVideos) {
    const otherPlayback = await request(`/api/videos/${videoId}/playback`);
    assert.equal(otherPlayback.status, 403, await otherPlayback.clone().text());
  }
  assert.equal((await request('/api/account/logout', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
  })).status, 200);
  assert.deepEqual(await (await request('/api/account/session')).json(), {
    authenticated: false,
    username: null,
  });
  accountCookie = davisCookie;
  assert.match(otherCookie, /^blog_user_session=/);

  const legacyPendingReference = 'tx-legacy-price-retry';
  databaseForAssertions.prepare(`
    insert into payments
      (id, reference, provider, amount_tzs, currency, product_id, status, created_at, updated_at, user_id, phone_number)
    values ('legacy-pending-payment', ?, 'palmpesa', 100, 'TZS', 'all-premium-5h', 'pending', ?, ?, ?, '255712345678')
  `).run(legacyPendingReference, Date.now(), Date.now(), savedAccount.id);
  const legacyRetryResponse = await request('/api/payments/create', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone: '0712345678' }),
  });
  assert.equal(legacyRetryResponse.status, 202);
  assert.equal((await legacyRetryResponse.json() as { reference: string; amount: number }).amount, 100);
  const legacyRetryStatus = await request(
    `/api/payments/status/${encodeURIComponent(legacyPendingReference)}`,
  );
  assert.equal(legacyRetryStatus.status, 200);
  const legacyRetryResult = await legacyRetryStatus.json() as { status: string; amount: number };
  assert.equal(legacyRetryResult.status, 'completed');
  assert.equal(legacyRetryResult.amount, 100);

  const extensionResponse = await request('/api/payments/create', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone: '0712345678' }),
  });
  const extension = await extensionResponse.json() as { reference: string };
  const extensionAbandon = await request('/api/payments/abandon', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ reference: extension.reference }),
  });
  assert.equal(extensionAbandon.status, 200);
  assert.equal((await extensionAbandon.json() as { abandoned: boolean }).abandoned, true);
  const extensionStatusChecks = await Promise.all([1, 2].map(() =>
    request(`/api/payments/status/${encodeURIComponent(extension.reference)}`)));
  assert.ok(extensionStatusChecks.every((response) => response.status === 200));
  assert.equal((databaseForAssertions.prepare('select count(*) as count from entitlements').get() as { count: number }).count, entitlementCount);
  const entitlement = databaseForAssertions.prepare('select id, expires_at from entitlements where payment_id = ?')
    .get(paymentRow.id) as { id: string; expires_at: number };
  assert.ok(entitlement.expires_at > Date.parse(paidStatus.expiresAt));

  const adminLogin = await fetch(`${origin}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@test.example', password: 'test-only-admin-password-long-enough' }),
  });
  assert.equal(adminLogin.status, 200);
  const adminCookie = adminLogin.headers.get('set-cookie')?.split(';')[0];
  assert.ok(adminCookie);
  const adminUserRequest = (pathname: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set('Cookie', adminCookie);
    if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
    return fetch(`${origin}${pathname}`, { ...init, headers });
  };
  assert.equal((await fetch(`${origin}/api/account/register`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'admin-managed',
      password: '12345',
      confirmPassword: '12345',
    }),
  })).status, 201);
  const managedLogin = await fetch(`${origin}/api/account/login`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin-managed', password: '12345' }),
  });
  assert.equal(managedLogin.status, 200);
  const managedCookie = managedLogin.headers.get('set-cookie')?.split(';')[0];
  assert.ok(managedCookie);

  const adminUsersResponse = await adminUserRequest('/api/admin/users');
  assert.equal(adminUsersResponse.status, 200);
  assert.equal(adminUsersResponse.headers.get('cache-control'), 'private, no-store');
  const adminUsersResult = await adminUsersResponse.json() as {
    users: Array<{
      id: string;
      username: string;
      accessExpiresAt: number | null;
    }>;
    summary: {
      totalUsers: number;
      activePaidUsers: number;
      paidUsersAllTime: number;
    };
  };
  const adminUsers = adminUsersResult.users;
  const initialUserSummary = adminUsersResult.summary;
  const managedUser = adminUsers.find((user) => user.username === 'admin-managed');
  assert.ok(managedUser);
  assert.equal(managedUser.accessExpiresAt, null);
  assert.ok(initialUserSummary.totalUsers >= adminUsers.length);
  assert.ok(initialUserSummary.activePaidUsers >= 1);
  assert.ok(initialUserSummary.paidUsersAllTime >= 1);
  assert.equal(JSON.stringify(adminUsersResult).includes('password'), false);
  assert.equal((await adminUserRequest(`/api/admin/users/${managedUser.id}/password`, {
    method: 'POST',
    body: JSON.stringify({ password: 'abc' }),
  })).status, 400);
  assert.equal((await adminUserRequest(`/api/admin/users/${managedUser.id}/password`, {
    method: 'POST',
    body: JSON.stringify({ password: 'abcdefghijk' }),
  })).status, 400);

  const grantResponse = await adminUserRequest(`/api/admin/users/${managedUser.id}/access`, {
    method: 'POST',
    body: JSON.stringify({ active: true }),
  });
  assert.equal(grantResponse.status, 200);
  adminGrantCount += 1;
  const grant = await grantResponse.json() as { active: boolean; expiresAt: number };
  assert.equal(grant.active, true);
  assert.ok(grant.expiresAt > Date.now());
  assert.ok(grant.expiresAt - Date.now() <= 5 * 60 * 60 * 1000);
  const summaryAfterAdminGrantResponse = await adminUserRequest('/api/admin/users');
  const summaryAfterAdminGrant = (await summaryAfterAdminGrantResponse.json() as typeof adminUsersResult).summary;
  assert.deepEqual(summaryAfterAdminGrant, initialUserSummary);
  const managedAccess = await fetch(`${origin}/api/access/status`, {
    headers: { Cookie: managedCookie },
  });
  assert.equal((await managedAccess.json() as { active: boolean }).active, true);

  const revokeResponse = await adminUserRequest(`/api/admin/users/${managedUser.id}/access`, {
    method: 'POST',
    body: JSON.stringify({ active: false }),
  });
  assert.equal(revokeResponse.status, 200);
  assert.equal((await revokeResponse.json() as { active: boolean }).active, false);
  const revokedAccess = await fetch(`${origin}/api/access/status`, {
    headers: { Cookie: managedCookie },
  });
  assert.equal((await revokedAccess.json() as { active: boolean }).active, false);

  assert.equal((await adminUserRequest(`/api/admin/users/${managedUser.id}/password`, {
    method: 'POST',
    body: JSON.stringify({ password: 'Xy9!2' }),
  })).status, 200);
  const invalidatedSession = await fetch(`${origin}/api/account/session`, {
    headers: { Cookie: managedCookie },
  });
  assert.deepEqual(await invalidatedSession.json(), { authenticated: false, username: null });
  assert.equal((await fetch(`${origin}/api/account/login`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin-managed', password: 'Xy9!2' }),
  })).status, 200);

  const secondGrantResponse = await adminUserRequest(`/api/admin/users/${managedUser.id}/access`, {
    method: 'POST',
    body: JSON.stringify({ active: true }),
  });
  assert.equal(secondGrantResponse.status, 200);
  adminGrantCount += 1;
  assert.equal((await adminUserRequest(`/api/admin/users/${managedUser.id}`, {
    method: 'DELETE',
  })).status, 200);
  const deletionDatabase = new Database(databasePath, { readonly: true });
  assert.equal(deletionDatabase.prepare('select id from users where id = ?').get(managedUser.id), undefined);
  assert.ok(deletionDatabase.prepare(`
    select id from payments where provider = 'admin' and user_id is null
  `).get());
  deletionDatabase.close();

  const featureResponse = await fetch(`${origin}/api/admin/featured-video`, {
    method: 'POST',
    headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ videoId: freeVideoId }),
  });
  assert.equal(featureResponse.status, 200);
  assert.deepEqual(await featureResponse.json(), { featuredVideoId: freeVideoId });
  const updatedContent = await fetch(`${origin}/api/content`);
  assert.equal((await updatedContent.json() as { featuredVideoId: string }).featuredVideoId, freeVideoId);
  const invalidFeatureResponse = await fetch(`${origin}/api/admin/featured-video`, {
    method: 'POST',
    headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ videoId: 'missing-video' }),
  });
  assert.equal(invalidFeatureResponse.status, 404);
  const resetFeatureResponse = await fetch(`${origin}/api/admin/featured-video`, {
    method: 'POST',
    headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ videoId: null }),
  });
  assert.equal(resetFeatureResponse.status, 200);
  assert.equal(
    (await resetFeatureResponse.json() as { featuredVideoId: string }).featuredVideoId,
    content.videos[0].id,
  );
  const adminVideos = await fetch(`${origin}/api/admin/videos`, { headers: { Cookie: adminCookie } });
  const adminVideoList = await adminVideos.json() as Array<{ id: string; videoUrl?: string; isPremium?: boolean }>;
  assert.equal(adminVideoList.find((video) => video.id === premiumVideos[0])?.isPremium, true);
  assert.match(adminVideoList.find((video) => video.id === premiumVideos[0])?.videoUrl ?? '', /^https:\/\/cdn\.test\//);
  const adminPublishedVideo = {
    id: 'admin-storage-video',
    title: 'Admin storage video',
    duration: '10:00',
    views: '1 view',
    uploadDate: 'Today',
    thumbnail: 'https://covers.test/admin.jpg',
    videoUrl: 'https://cdn.test/storage/uploads/video.mp4',
    isPremium: false,
    channelName: 'Admin',
    description: 'Published from the admin panel',
    likes: '0',
  };
  const adminVideoHeaders = new Headers({
    Cookie: adminCookie,
    'Content-Type': 'application/json',
  });
  const publishedVideoResponse = await fetch(`${origin}/api/videos`, {
    method: 'POST',
    headers: adminVideoHeaders,
    body: JSON.stringify(adminPublishedVideo),
  });
  assert.equal(publishedVideoResponse.status, 200);
  const publishedPlaybackResponse = await request('/api/videos/admin-storage-video/playback');
  const publishedPlayback = await publishedPlaybackResponse.json() as { url: string; format: string };
  assert.equal(publishedPlaybackResponse.status, 200);
  assert.equal(publishedPlayback.format, 'file');
  assert.ok(publishedPlayback.url.startsWith('/api/videos/admin-storage-video/stream?resource='));
  const publishedRangeResponse = await request(publishedPlayback.url, {
    headers: { Range: 'bytes=0-1' },
  });
  assert.equal(publishedRangeResponse.status, 206);
  assert.equal(publishedRangeResponse.headers.get('content-range'), 'bytes 0-1/4');

  const malformedAdminVideoResponse = await fetch(`${origin}/api/videos`, {
    method: 'POST',
    headers: adminVideoHeaders,
    body: JSON.stringify({
      ...adminPublishedVideo,
      id: 'admin-malformed-video',
      videoUrl: 'https://stream.muxhttps//storage.server.antenkayume.com/storage/uploads/4/video.mp4.com/BV3YZ/highest.mp4',
    }),
  });
  assert.equal(malformedAdminVideoResponse.status, 400);

  databaseForAssertions.prepare('update entitlements set expires_at = ? where id = ?').run(Date.now() - 1, entitlement.id);
  assert.equal((await (await request('/api/access/status')).json() as { active: boolean }).active, false);
  assert.equal((await request(`/api/videos/${premiumVideos[0]}/playback`)).status, 403);
  assert.equal((await request(`/api/videos/${premiumVideos[0]}/stream?resource=%2Fvideo-1%2Fplaylist.m3u8`)).status, 403);
  databaseForAssertions.prepare('update entitlements set expires_at = ? where id = ?').run(Date.now() + 60_000, entitlement.id);
  assert.equal((await (await request('/api/access/status')).json() as { active: boolean }).active, true);
  assert.equal((await request('/api/account/logout', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
  })).status, 200);
  assert.equal((await request(`/api/videos/${premiumVideos[0]}/playback`)).status, 403);
  const relogin = await request('/api/account/login', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'Davis123', password: '1234' }),
  });
  assert.equal(relogin.status, 200);
  assert.equal((await request(`/api/videos/${freeVideoId}/playback`)).status, 200);

  const callbackPaymentResponse = await request('/api/payments/create', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone: '0712345678' }),
  });
  assert.equal(callbackPaymentResponse.status, 202);
  const callbackPayment = await callbackPaymentResponse.json() as { reference: string };
  const callbackOrder = databaseForAssertions.prepare(`
    select provider_transaction_id from payments where reference = ?
  `).get(callbackPayment.reference) as { provider_transaction_id: string };
  databaseForAssertions.prepare(`
    update payments set status = 'failed', provider_status = 'EXPIRED' where reference = ?
  `).run(callbackPayment.reference);
  assert.equal(
    (await (await request('/api/access/status')).json() as { pendingReference: string | null }).pendingReference,
    callbackPayment.reference,
  );
  databaseForAssertions.prepare('update entitlements set expires_at = ? where id = ?')
    .run(Date.now() - 1, entitlement.id);
  assert.equal((await (await request('/api/access/status')).json() as { active: boolean }).active, false);
  const callbackBody = JSON.stringify({
    event: 'payment.completed',
    event_id: 'palm-event-1',
    transaction_id: callbackPayment.reference,
    order_id: callbackOrder.provider_transaction_id,
    selcom_reference: 'test-reference',
    status: 'COMPLETED',
    amount: 1500,
    currency: 'TZS',
    channel: 'MPESA',
    phone: '255712345678',
    processed_at: new Date().toISOString(),
  });
  const callbackTimestamp = String(Math.floor(Date.now() / 1000));
  const callbackSignature = `sha256=${createHmac('sha256', 'integration-test-callback-secret')
    .update(`${callbackTimestamp}.`)
    .update(callbackBody)
    .digest('hex')}`;
  const callbackHeaders = {
    'Content-Type': 'application/json',
    'X-PalmPesa-Event-Id': 'palm-event-1',
    'X-PalmPesa-Timestamp': callbackTimestamp,
    'X-PalmPesa-Signature': callbackSignature,
  };
  const invalidSignedCallback = await request('/api/webhook/palmpesa', {
    method: 'POST',
    headers: { ...callbackHeaders, 'X-PalmPesa-Signature': `sha256=${'0'.repeat(64)}` },
    body: callbackBody,
  });
  assert.equal(invalidSignedCallback.status, 401);
  assert.equal((await (await request('/api/access/status')).json() as { active: boolean }).active, false);
  const completedCallback = await request('/api/webhook/palmpesa', {
    method: 'POST',
    headers: callbackHeaders,
    body: callbackBody,
  });
  assert.equal(completedCallback.status, 200);
  assert.equal((await (await request('/api/access/status')).json() as { active: boolean }).active, true);
  const duplicateCallback = await request('/api/webhook/palmpesa', {
    method: 'POST',
    headers: callbackHeaders,
    body: callbackBody,
  });
  assert.equal(duplicateCallback.status, 200);
  assert.deepEqual(await duplicateCallback.json(), { received: true, duplicate: true });
  assert.equal(
    (databaseForAssertions.prepare('select count(*) as count from entitlements').get() as { count: number }).count,
    entitlementCount + adminGrantCount + 1,
  );
  assert.equal(
    (databaseForAssertions.prepare('select count(*) as count from payment_events').get() as { count: number }).count,
    1,
  );
  databaseForAssertions.close();
});
