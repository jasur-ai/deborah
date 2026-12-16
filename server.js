/**
 * Deborah — Node.js Express + Socket.io Server
 * Architecture: MllyCore-inspired modular pattern
 * 
 * Layers:
 *   1. Config & Dependencies (Zod env, Pino logger, Feature flags)
 *   2. Express setup (view engine, middleware, static)
 *   3. Route mounting
 *   4. Socket.io setup
 *   5. Error handling
 *   6. Start
 *
 * Test factory: createApp() — exports app + io without listening
 */

// ═══════════════════════════════════════════════════════════════
// 1. CONFIG & DEPENDENCIES
// ═══════════════════════════════════════════════════════════════

import express from 'express';
import session from 'express-session';
import helmet from 'helmet';
import compression from 'compression';
import cookieParser from 'cookie-parser'; // BUG-084 (S14): lang va boshqa cookie'larni o'qish uchun (16 ta req.cookies ishlatuvchisi o'lik edi)
import { createServer } from 'http';
import { Server } from 'socket.io';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { existsSync, readFileSync } from 'fs'; // rev.4: kritik mobil CSS'ni bir marta o'qish uchun

// ── Deborah config modules ──
import CONFIG from './src/config/env.js';
import { initLogger, getLogger, requestIdMiddleware, requestLogMiddleware } from './src/config/logger.js';
import features from './src/config/features.js';

// ── Middleware ──
import { notFound, errorHandler, validateCsrf } from './middleware/error.js';
import { setLocals, rememberMeAuth } from './middleware/auth.js';
import { originCheck } from './middleware/origin-check.js';
import { frozenModule } from './middleware/frozen.js';

// ── Telemetry (Prompt 69 — OTel-style observability) ──
import { telemetryMiddleware, wrapSocketEvent } from './middleware/telemetry.js';
import { incrementCounter, setGauge } from './src/telemetry/index.js';
import observabilityRoutes from './routes/observability.js';

// ── Routes ──
import indexRoutes from './routes/index.js';
import authRoutes from './routes/auth.js';
import adminRoutes from './routes/admin.js';
import userRoutes from './routes/user.js';
import gameRoutes from './routes/game.js';
import arenaRoutes from './routes/arena.js';
import oidcRoutes from './routes/oidc.js';
// HEMIS/OneID — UI butunlay olib tashlandiq (2026-08-27); montlar faqat eski testlar uchun
import hemisWebhookRoutes from './routes/hemis-webhook.js';
import hemisRoutes from './routes/hemis.js';
import externalIntegrationRoutes from './routes/external-integration.js';
import aiGenerateRoutes from './routes/ai-generate.js'; // REAL AI (Gemini)
import profileRoutes from './routes/profile.js'; // "Profilim" — hamma rollar uchun
import emailWebhookRoutes from './routes/email-webhook.js'; // E-07/D-32 email budget webhook
import passkeyRoutes from './routes/passkey.js'; // E-05 passkey (WebAuthn)
import pushRoutes from './routes/push.js'; // E-03 push bildirishnomalar (FCM/VAPID)

// ── D-faza auth API routes (D-18..D-32) ──
import mfaRoutes from './routes/mfa.js';
import sessionRoutes from './routes/session.js';
import resetRoutes from './routes/reset.js';
import emailVerifyRoutes from './routes/email-verify.js';
import emailChangeRoutes from './routes/email-change.js';
import legalRoutes from './routes/legal.js';
import privacyRoutes from './routes/privacy.js';
import consentRoutes from './routes/consent.js';
import onboardingRoutes from './routes/onboarding.js';
import teacherRoutes from './routes/teacher.js';
import portfolioRoutes from './routes/portfolio.js';
import notificationsRoutes from './routes/notifications.js';
import telegramAuthRoutes from './routes/telegram-auth.js';
import telegramBotRoutes from './routes/telegram-bot.js';
import { createRedisService } from './src/modules/auth/redis-service.js';
import { prometheusText } from './src/telemetry/metrics.js';
import { mergeDuplicateGroups } from './src/modules/groups/dedupe.js';
import { provisionStudentAccounts } from './src/modules/students/credentials.js';
import studentSetupRoutes from './routes/student-setup.js';
import { createAuthRateLimiter } from './middleware/rate-limit.js';
import { setRedisService } from './src/modules/auth/session-manager.js';
import opendataRoutes from './routes/opendata.js';
import castRoutes from './routes/cast.js';
import midtermRoutes from './routes/midterm.js'; // Oraliq nazorat (geofence + guruh ro'yxati)
import examBankRoutes from './routes/exam-banks.js'; // Talaba-only Subtestlar + Mock yakuniy (/user/yakuniy)
import gamesHistoryRoutes from './routes/games-history.js'; // O'yinlar tarixi (1 oy faol → 1 yil arxiv → o'chirish)
import { sweepCastGameHistory } from './services/cast/game-history.js';
import feedbackRoutes from './routes/feedback.js'; // Yakuniy fikr-mulohaza (30 kun → arxiv → 1 yil)
import devRoutes from './routes/dev.js';
import academicRoutes from './routes/academic.js';
import rosterRoutes from './routes/roster.js';
import accommodationRoutes from './routes/accommodation.js';
import competencyRoutes from './routes/competency.js';
import itemBankRoutes from './routes/item-bank.js';
import rubricRoutes from './routes/rubric.js';
import qtiRoutes from './routes/qti.js';
import assessmentRoutes from './routes/assessment.js';
import briefRoutes from './routes/brief.js';
import calendarRoutes from './routes/calendar.js';
import schedulerRoutes from './routes/scheduler.js';
import seatingRoutes from './routes/seating.js';
import commandCenterRoutes from './routes/command-center.js';
import paperRoutes from './routes/paper.js';
import scanRoutes from './routes/scan.js';
import safeSubmitRoutes from './routes/safe-submit.js';
import gradingRoutes from './routes/grading.js';
import markingRoutes from './routes/marking.js';
import boardRoutes from './routes/board.js';
import considerationRoutes from './routes/consideration.js';
import sourcePackRoutes from './routes/source-pack.js';
import aiGradingRoutes from './routes/ai-grading.js';
import aiMlopsRoutes from './routes/ai-mlops.js';
import aiQuestionGenRoutes from './routes/ai-question-gen.js';
import resourceRecoRoutes from './routes/resource-reco.js';
import interventionRoutes from './routes/intervention.js';
import presentationRoutes from './routes/presentation.js';
import claudeRoutes from './routes/claude.js';
import providerRoutes from './routes/provider.js';
import canvaRoutes from './routes/canva.js';
import googleSlidesRoutes from './routes/google-slides.js';
import deckExportRoutes from './routes/deck-export.js';
import quizDeckRoutes from './routes/quiz-deck.js';
import aiCheckpointRoutes from './routes/ai-checkpoint.js';
import credentialRoutes from './routes/credential.js';
import programQualityRoutes from './routes/program-quality.js';
import multilingualRoutes from './routes/multilingual.js';
import accessibilityRoutes from './routes/accessibility.js';
import dataGovernanceRoutes from './routes/data-governance.js';
import apiContractsRoutes from './routes/api-contracts.js';
import publishRoutes from './routes/publish.js';
import preflightRoutes from './routes/preflight.js';
import attemptRoutes from './routes/attempt.js';
import responseRoutes from './routes/response.js';
import offlineRoutes from './routes/offline.js';
import submitRoutes from './routes/submit.js';
import proctorRoutes from './routes/proctor.js';
import securityRoutes from './routes/security.js';
import securityGuardRoutes from './routes/security-guard.js';
import reliabilityRoutes from './routes/reliability.js';
import cameraRoutes from './routes/camera.js';
import rolesRoutes from './routes/roles.js';
import institutionalRoutes from './routes/institutional.js';
import acceptanceRoutes from './routes/acceptance.js';

// ── Rate limiting ──
import rateLimit from 'express-rate-limit';
import { HTTP_LIMITS } from './src/config/rate-limiter.js';
import { createSocketRateLimiter } from './middleware/socket-rate-limiter.js';

// ── Socket handlers ──
import { setupSocketHandlers } from './socket/game-handler.js';
import { setupCastHandlers } from './socket/cast-handler.js';

// ── Brief/Policy recipe seeding ──
import { seedRecipeLibrary } from './src/modules/brief/policy.service.js';

// ── Socket identity (HMAC tickets + host grants) ──
import { createSocketIdentity } from './middleware/socket-identity.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * Create the Express + Socket.io application without starting the HTTP server.
 * Use this in tests to avoid port conflicts.
 */
export async function createApp() {
  const app = express();
  const httpServer = createServer(app);
  // Render reverse-proxy keep-alive race (502) oldini olish:
  // Node default keepAliveTimeout (5s) Render proxy keep-alive'dan qisqa.
  // Test muhitida keep-alive qisqa qoladi, aks holda fetch() socketlari server.close() ni 120s ushlaydi.
  httpServer.keepAliveTimeout = CONFIG.NODE_ENV === 'test' ? 2_000 : 120_000;
  httpServer.headersTimeout = CONFIG.NODE_ENV === 'test' ? 5_000 : 125_000;

  const io = new Server(httpServer, {
    cors: { origin: '*', methods: ['GET', 'POST'] },
    pingTimeout: 60000,
    pingInterval: 25000,
  });

  // ── Logger setup (first middleware) ──
  initLogger({ level: CONFIG.LOG_LEVEL, pretty: CONFIG.LOG_PRETTY });
  const log = getLogger();
  app.use(requestIdMiddleware);

  // ── Telemetry trace middleware (HTTP spans + metrics + traceparent) ──
  app.use(telemetryMiddleware);

  // ── View engine ──
  app.set('view engine', 'ejs');
  app.set('views', join(__dirname, 'views'));

  // ── Trust proxy (Render/Railway/Vercel orqasida HTTPS ulanish) ──
  // Express reverse-proxy orqasida ishlaganda 'secure' cookie'ni to'g'ri
  // yuborishi uchun kerak. Bo'lmasa secure:true cookie umuman yuborilmaydi
  // va CSRF token sessiyada saqlanmaydi → "CSRF token validation failed".
  app.set('trust proxy', 1);

  // ── Security & parsing middleware ──
  app.use(helmet({
    // BUG-230hz116 fix: CSP yoqildi (avval ataylab false edi). Inline script/style
    // hali ko'p (52+ inline style) — shuning uchun 'unsafe-inline' saqlanadi, LEKIN
    // object-src 'none', base-uri, form-action, frame-ancestors eng xavfli vektorlarni yopadi.
    // Keyingi qadam: nonce-based CSP (unsafe-inline'siz) — inline tozalangach.
    contentSecurityPolicy: {
      useDefaults: true,
      directives: {
        "default-src": ["'self'"],
        "script-src": ["'self'", "'unsafe-inline'", "https://challenges.cloudflare.com"],
        "style-src": ["'self'", "'unsafe-inline'"],
        "img-src": ["'self'", "data:", "blob:"],
        "font-src": ["'self'", "data:"],
        "connect-src": ["'self'", "wss:", "ws:", "https://challenges.cloudflare.com"],
        "media-src": ["'self'", "blob:"],
        "object-src": ["'none'"],
        "base-uri": ["'self'"],
        "form-action": ["'self'"],
        "frame-ancestors": ["'none'"],
        "frame-src": ["'self'", "https://challenges.cloudflare.com"],
        "upgrade-insecure-requests": [],
      },
    },
    crossOriginEmbedderPolicy: false,
  }));
  app.use(compression());

  // ── Session'siz tezkor health/readiness va statik fayllar ──
  // Muhim: UptimeRobot (HEAD/GET /health, /healthz, /ready) va brauzer statik
  // assetlari sessionMiddleware'dan OLDIN xizmat ko'rsatiladi — har pingda
  // MemoryStore ichida bo'sh sessiya yaratilmaydi (OOM / Render 502 oldini oladi).
  const sendHealth = (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    if (req.method === 'HEAD') return res.status(200).end();
    const rateLimiterStats = app.get('socketRateLimiter')?.getStats?.() || null;
    return res.status(200).json({
      ok: true,
      status: 'ok',
      uptime: Math.round(process.uptime()),
      timestamp: Date.now(),
      node: process.version,
      env: CONFIG.NODE_ENV,
      features: features.getAll(),
      rateLimiter: rateLimiterStats,
    });
  };
  app.get('/health', sendHealth);
  app.head('/health', sendHealth);
  app.get('/healthz', sendHealth);
  app.head('/healthz', sendHealth);

  const sendReady = (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    if (req.method === 'HEAD') return res.status(200).end();
    return res.status(200).json({
      ok: true,
      ready: true,
      status: 'ready',
      store: CONFIG.REDIS_URL ? 'redis_or_memory' : 'memory',
      uptime: Math.round(process.uptime()),
      timestamp: Date.now(),
    });
  };
  app.get('/ready', sendReady);
  app.head('/ready', sendReady);

  // ── Static files (session ajratmasdan) ──
  app.use(express.static(join(__dirname, 'public'), {
    maxAge: CONFIG.NODE_ENV === 'production' ? '1d' : 0,
    setHeaders: (res2, filePath) => {
      if (CONFIG.NODE_ENV !== 'production') {
        if (/\.(?:css|js|mjs)$/i.test(filePath) || /(?:og-image|poster|logo-vintage|logo-icon)/i.test(filePath)) {
          res2.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
        }
        return;
      }
      if (/(?:og-image|poster|logo-vintage|logo-icon|sw\.js|manifest\.json)/i.test(filePath)) {
        res2.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
        return;
      }
      if (/\.(?:css|js|mjs)$/i.test(filePath)) {
        const reqUrl = String(res2.req?.url || '');
        if (/[?&]v=/.test(reqUrl)) {
          res2.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
        } else {
          res2.setHeader('Cache-Control', 'public, max-age=300, stale-while-revalidate=86400');
        }
        return;
      }
      if (/\.(?:webp|png|jpe?g|svg|woff2?|ico)$/i.test(filePath)) {
        res2.setHeader('Cache-Control', 'public, max-age=604800, stale-while-revalidate=2592000');
      }
    },
  }));
  // BUG-086 (S14): /locales kataloglari public/ ichida emas — CastI18n fetch
  // /locales/{locale}/cast.json 404 olardi, cast i18n butunlay ishlamaydi.
  app.use('/locales', express.static(join(__dirname, 'locales'), {
    maxAge: '1h',
    setHeaders: (res2) => res2.setHeader('Cache-Control', 'public, max-age=3600'),
  }));
  app.use('/characters', express.static(join(__dirname, 'characters'), {
    maxAge: CONFIG.NODE_ENV === 'production' ? '7d' : 0,
  }));
  app.get('/favicon.ico', (req, res) => {
    res.sendFile(join(__dirname, 'public', 'images', 'logo-icon.svg'));
  });

  // rawBody capture — Manus signed webhook HMAC tekshiruvi uchun (Prompt 58 §11)
  // limit 25mb: 09/2026 Presentations eksporti — 60 ta slayd JPEG (base64) bitta
  // POST'da /user/api/presentations/:id/export'ga yuboriladi.
  app.use(express.json({ limit: '25mb', verify: (req, res, buf) => { req.rawBody = buf.toString('utf8'); } }));
  app.use(express.urlencoded({ extended: true, limit: '25mb', verify: (req, res, buf) => { req.rawBody = req.rawBody || buf.toString('utf8'); } }));

  // BUG-084 (S14): cookie-parser — ?lang= cookie'si YOZILARDI lekin hech kim o'qimasdi
  // (req.cookies app bo'ylab undefined; auth/session/oidc/mfa/reset/roster/portfolio 16 joyda).
  app.use(cookieParser());

  // ── Session (Redis or MemoryStore) ──
  let sessionStore;
  let usingMemoryStore = false;
  if (CONFIG.REDIS_URL) {
    try {
      const { default: RedisStore } = await import('connect-redis');
      const { Redis } = await import('ioredis');
      const redisClient = new Redis(CONFIG.REDIS_URL, {
        lazyConnect: true,
        enableReadyCheck: true,
        maxRetriesPerRequest: 3,
        retryStrategy: (times) => Math.min(times * 100, 3000),
      });
      await redisClient.connect();
      sessionStore = new RedisStore({ client: redisClient, prefix: 'deborah:sess:' });
      log.info('Redis session store connected');
    } catch (err) {
      log.warn({ err: err.message }, 'Redis session store unavailable, using MemoryStore');
      sessionStore = new session.MemoryStore();
      usingMemoryStore = true;
    }
  } else {
    sessionStore = new session.MemoryStore();
    usingMemoryStore = true;
  }

  // MemoryStore xotira oqishini to'xtatish: eskirgan va ortiqcha (>5000) sessiyalarni tozalash
  if (usingMemoryStore && sessionStore && sessionStore.sessions) {
    const MAX_MEM_SESSIONS = 5000;
    const pruneMemorySessions = () => {
      try {
        const now = Date.now();
        const entries = Object.entries(sessionStore.sessions);
        for (const [sid, raw] of entries) {
          try {
            const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
            const exp = parsed && parsed.cookie && parsed.cookie.expires ? Date.parse(parsed.cookie.expires) : NaN;
            if (Number.isFinite(exp) && exp <= now) {
              delete sessionStore.sessions[sid];
            }
          } catch (_) {
            delete sessionStore.sessions[sid];
          }
        }
        const remainingKeys = Object.keys(sessionStore.sessions);
        if (remainingKeys.length > MAX_MEM_SESSIONS) {
          const toDrop = remainingKeys.length - MAX_MEM_SESSIONS;
          for (let i = 0; i < toDrop; i++) {
            delete sessionStore.sessions[remainingKeys[i]];
          }
        }
      } catch (_) { /* fail-soft */ }
    };
    const memPruneTimer = setInterval(pruneMemorySessions, 10 * 60 * 1000);
    if (memPruneTimer.unref) memPruneTimer.unref();
  }

  // AUTH D-03: session middleware — HTTP + Socket.IO handshake'da ishlatiladi.
  const sessionMiddleware = session({
    store: sessionStore,
    secret: CONFIG.SESSION_SECRET,
    resave: false,
    // AUTH A-01 spec: session ID — 64-hex (crypto random). Default uid-safe
    // base64 emas — testlar /^[0-9a-f]{64}$/ talab qiladi.
    genid: () => crypto.randomBytes(32).toString('hex'),
    // saveUninitialized: true — CSRF token sessiyada saqlanishi uchun.
    // false bo'lsa express-session yangi sessiyani saqlamaydi va cookie
    // yozmaydi → brauzerda session yo'q → POST'da CSRF token tekshiruvi
    // yiqiladi ("CSRF token validation failed" 403).
    saveUninitialized: true,
    cookie: {
      secure: CONFIG.NODE_ENV === 'production',
      httpOnly: true,
      maxAge: CONFIG.SESSION_MAX_AGE,
      // AUTH A-02 spec: SameSite=Lax — sessiya cookie'si standart qoidalari.
      // (Admin sessiyalari uchun strict alohida — routes/auth.js)
      sameSite: 'lax',
    },
  });
  app.use(sessionMiddleware);
  // Socket.IO handshake'da ham session — cast:directorJoin/shadowRun kabi
  // socket command'lar `socket.request.session.user` orqali actor aniqlaydi.
  io.engine.use(sessionMiddleware);

  // ── AUTH A-25: remember-me restore (deborah_remember cookie → sessiya) ──
  // Session'dan keyin, route'lardan oldin — faqat session.user bo'lmasa ishlaydi.
  app.use(rememberMeAuth);

  // ── Redis service (AUTH D-03) — session + cache + rate limit + risk ──
  const redisService = await createRedisService({ url: CONFIG.REDIS_URL, logger: log });
  app.set('redisService', redisService);
  setRedisService(redisService);
  // AUTH C-01: auth rate limiter (register burst 3/s, per-ASN aggregatsiya)
  const authRateLimiter = createAuthRateLimiter({ redis: redisService.client || null, redisOk: redisService.ok === true });
  app.set('authRateLimiter', authRateLimiter);

  // ── CSRF token generation ──
  // ── Kritik mobil CSS (rev.4) — public/css/mobile.css inline qilinadi ──
  // Mobil-first sahifalarda render-blocking so'rov bo'lmasin; manba fayl
  // scripts/mobile-audit.mjs bilan tekshiriladi (21 sahifa).
  const mobileCssFile = join(__dirname, 'public', 'css', 'mobile.css');
  const mobileCriticalCss = existsSync(mobileCssFile) ? readFileSync(mobileCssFile, 'utf8') : '';
  app.use((req, res, next) => {
    res.locals.mobileCriticalCss = mobileCriticalCss;
    // 12/2026: sodda rejim holati — barcha view'lar uchun yagona manba
    // (muzlatilgan modullar navigatsiyada shu flag orqali ko'rsatiladi)
    res.locals.simpleMode = features.isEnabled('simpleMode');
    next();
  });

  app.use((req, res, next) => {
    if (!req.session.csrfToken) {
      req.session.csrfToken = crypto.randomBytes(32).toString('hex');
    }
    res.locals.csrfToken = req.session.csrfToken;
    // C4-10 rev.4: route'lar ko'p joyda `csrfToken: req.csrfToken?.()` bilan
    // render qiladi. Ilgari bu metod yo'q edi → locals'ni `undefined` bilan
    // bosib ketardi va sahifadagi `const CSRF = ''` bo'lib qolardi (admin
    // formalaridagi POST'lar 403 "CSRF token validation failed" berardi).
    // Bu yerda yagona manba: js-express `req.csrfToken()` bilan mos API.
    req.csrfToken = () => req.session.csrfToken;
    next();
  });

  // CSRF / bfcache / CDN kesh muammosini oldini olish:
  // 1) _csrf formalari bor GET sahifalar brauzer yoki SW tomonidan keshlanmasin
  const NO_STORE_CSRF_PATHS = new Set([
    '/', '/ru', '/en', '/uz-cyrl',
    '/ustoz', '/ustoz-landing',
    '/user/login', '/user/register', '/admin/login', '/user/reset',
  ]);
  app.use((req, res, next) => {
    const p = req.path || '';
    const isStaticAsset = /\.(?:css|js|mjs|png|jpe?g|webp|avif|svg|woff2?|json|ico)$/i.test(p);
    const isProtectedDynamicGet =
      NO_STORE_CSRF_PATHS.has(p) ||
      (!isStaticAsset && (p.startsWith('/user/') || p.startsWith('/admin/') || p === '/teacher'));
    if (req.method === 'GET' && isProtectedDynamicGet) {
      res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
      res.set('Pragma', 'no-cache');
      res.set('Expires', '0');
    }
    next();
  });

  // 2) Klient bfcache / uzoq tab / SW tiklangandan keyin yangi CSRF token olishi uchun
  app.get('/api/csrf-token', (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.set('Pragma', 'no-cache');
    res.json({ ok: true, csrfToken: req.session.csrfToken });
  });

  // AUTH D-11 §09: ?lang= → lang cookie (whitelist; noto'g'ri qiymat yozilmaydi)
  app.use((req, res, next) => {
    const q = req.query && req.query.lang;
    if (typeof q === 'string' && ['uz', 'uz-cyrl', 'ru', 'en'].includes(q)) {
      res.cookie('lang', q, { httpOnly: false, sameSite: 'lax', maxAge: 365 * 24 * 60 * 60 * 1000 });
    }
    next();
  });

  // ── Origin/Referer allowlist check (before CSRF) ──
  app.use(originCheck);

  // ── CSRF validation (active on ALL state-changing POST/PUT/PATCH/DELETE) ──
  app.use((req, res, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    if (req.path.startsWith('/socket.io/')) return next();
    if (req.path.startsWith('/css/') || req.path.startsWith('/js/') ||
        req.path.startsWith('/images/') || req.path.startsWith('/characters/')) return next();
    // Provider webhook — HMAC signature bilan himoyalangan, CSRF token shart emas
    // (Prompt 58 §11 — Manus signed webhook)
    if (req.path.startsWith('/api/webhooks/')) return next();
    // Telegram bot callback — HMAC signature bilan himoyalangan, CSRF shart emas
    // (telegram-auth `/webhooks/telegram` + telegram-bot `/webhooks/telegram-bot`)
    if (req.path.startsWith('/webhooks/telegram')) return next();
    // Roster invite accept — bir martalik token bilan himoyalangan (B-12)
    if (req.path.startsWith('/api/roster/invites/accept')) return next();
    // API endpoints are now CSRF-protected — clients must send X-CSRF-Token header
    validateCsrf(req, res, next);
  });

  // ── Rate limiting for HTTP endpoints ──
  // Login brute-force protection
  const loginLimiter = rateLimit({
    ...HTTP_LIMITS.login,
    standardHeaders: true,
    legacyHeaders: false,
  });
  app.use('/admin/login', loginLimiter);
  app.use('/user/login', loginLimiter);

  // Admin API rate limiting
  const adminApiLimiter = rateLimit({
    ...HTTP_LIMITS.adminApi,
    standardHeaders: true,
    legacyHeaders: false,
  });
  app.use('/admin/api', adminApiLimiter);

  // User API rate limiting
  const userApiLimiter = rateLimit({
    ...HTTP_LIMITS.userApi,
    standardHeaders: true,
    legacyHeaders: false,
  });
  app.use('/user/api', userApiLimiter);

  // General API rate limiter (all POST/PUT/PATCH/DELETE)
  const generalLimiter = rateLimit({
    ...HTTP_LIMITS.general,
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req) => ['GET', 'HEAD', 'OPTIONS'].includes(req.method) || req.path.startsWith('/api/midterm/'),
  });
  app.use(generalLimiter);

  // ── Locals for EJS views ──
  app.use(setLocals);

  // ── Metrics endpoint ──
  // AUTH D-06: /metrics — Prometheus exposition (PII yo'q)
  app.get('/metrics', (req, res) => {
    // BUG-230db228 fix: /metrics hamma uchun ochiq edi (Prometheus exposition oshkor).
    // Siyosat: METRICS_TOKEN env bo'lsa token talab qilinadi; bo'lmasa faqat loopback.
    const mt = process.env.METRICS_TOKEN;
    const ip = String(req.ip || '');
    const loopback = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(ip);
    if (mt) {
      if (req.query.token !== mt && req.get('x-metrics-token') !== mt) return res.status(404).end();
    } else if (!loopback) {
      return res.status(404).end();
    }
    res.set('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
    res.send(prometheusText());
  });

  // ── MUZLATILGAN MODULLAR (12/2026 — user qarori) ───────────────────
  // Sodda rejim: hozir faqat SAVOLLAR (testlar) + CAST ishlaydi.
  // Taqdimot/slayd, AI va ilg'or modullar alohida "Muzlatilgan" bo'limga
  // ko'chirildi va hamma uchun o'chirildi (HTML → 410 sahifa, API → 410 JSON).
  // Qayta yoqish: FEATURE_SIMPLE_MODE=false.
  // Prefiks ro'yxati: app.use(path, ...) o'rniga req.path bo'yicha tekshiruv —
  // '/admin/ai-' kabi yarim-segment prefikslar ham ishonchli ushlanadi.
  const FROZEN_MODULE_RE = /^\/(?:marker|board|user\/presentations|user\/api\/presentations|user\/ai-studio|api\/ai|api\/admin\/profile\/api-keys|admin\/(?:presentations|presentation|google-slides|canva|deck-export|quiz-deck|ai-|claude|provider|resource-reco|vip|scheduler|seating|scan|paper|safe-submit|sources|roster|grading|marking|board|consideration|acceptance|institutional|program-quality|credentials|multilingual|accessibility|data-governance|external-integration|interventions|camera-review|command-center|api-contracts|reliability|security-guard|index))\b/;
  const frozenGuard = frozenModule();
  app.use((req, res, next) => {
    if (FROZEN_MODULE_RE.test(req.path)) return frozenGuard(req, res, next);
    return next();
  });

  // ── Routes ──
  app.use('/', indexRoutes);
  app.use('/', authRoutes);
  app.use('/admin', adminRoutes);
  // S34e: Admin profil API (passkey/sessiya/API-kalit/loglar) — to'liq yo'llar bilan
  const { default: profileAdminRoutes } = await import('./routes/admin/profile.js');
  app.use(profileAdminRoutes);
  // Public auth routes — userRoutes (requireAuth) OLDIN mount qilinadi,
  // aks holda /user/reset va /user/mfa requireAuth'ga tushib 401 qaytaradi.
  app.use('/', mfaRoutes);
  app.use('/', resetRoutes);
  // OIDC google-setup — userRoutes (requireAuth) dan OLDI: /user/google-setup
  // pendingGoogle sessiyasi bilan ishlaydi, login talab qilmaydi (B-10).
  app.use('/', oidcRoutes);
  app.use('/', hemisWebhookRoutes);
  app.use('/', hemisRoutes);
  app.use('/', externalIntegrationRoutes);
  app.use('/', aiGenerateRoutes);
  app.use('/', profileRoutes);
  // Oraliq nazorat: /midterm, /api/midterm/*, /user/midterm* — userRoutes'dan
  // OLDIN mount (o'z requireAuth'iga ega; /user prefiksidagi catch-all'ga tushmasin).
  app.use('/', midtermRoutes);
  app.use('/', examBankRoutes);
  app.use('/', studentSetupRoutes);
  app.use('/', feedbackRoutes);
  app.use('/', gamesHistoryRoutes);
  app.use('/user', userRoutes);
  // 09/2026: Taqdimotlar (Presentations) — user-scoped; /user/presentations
  // sahifalari + /user/api/presentations API (requireAuth o'zida).
  // DIQQAT: top-level `presentationRoutes` (routes/presentation.js — admin
  // canonical) bilan nom to'qnashmasligi uchun alohida nom ishlatiladi.
  const { default: userPresentationRoutes } = await import('./routes/presentations.js');
  app.use('/user', userPresentationRoutes);
  app.use('/', gameRoutes);
  app.use('/arena', arenaRoutes);

  // ── E-faza API routes (E-02/E-03/E-05/E-07) ──
  app.use('/', emailWebhookRoutes);
  app.use('/', passkeyRoutes);
  app.use('/', pushRoutes);

  // ── D-faza auth routes ──
  app.use('/', sessionRoutes);
  app.use('/', emailVerifyRoutes);
  app.use('/', emailChangeRoutes);
  app.use('/', legalRoutes);
  app.use('/api/privacy', privacyRoutes); // /api/privacy/dsar/* (D-23)
  app.use('/api/consent', consentRoutes); // /api/consent/* (D-25)
  app.use('/', onboardingRoutes);
  app.use('/', teacherRoutes);
  app.use('/', portfolioRoutes);
  app.use('/', notificationsRoutes);
  app.use('/', telegramAuthRoutes);
  app.use('/', telegramBotRoutes);
  app.use('/', opendataRoutes);
  app.use('/', castRoutes);
  app.use('/_dev', devRoutes);

  // ── Academic API routes ──
  app.use('/', academicRoutes);

  // ── Roster upload API routes ──
  app.use('/', rosterRoutes);

  // ── Accommodation API routes ──
  app.use('/', accommodationRoutes);

  // ── Competency API routes ──
  app.use('/', competencyRoutes);

  // ── Item Bank API routes ──
  app.use('/', itemBankRoutes);

  // ── Rubric Builder API routes ──
  app.use('/', rubricRoutes);

  // ── QTI Import/Export API routes ──
  app.use('/', qtiRoutes);

  // ── Assessment Builder & Blueprint API routes ──
  app.use('/', assessmentRoutes);

  // ── Brief, Policy Pack & Simulator API routes ──
  app.use('/', briefRoutes);

  // ── Program Calendar & Workload API routes ──
  app.use('/', calendarRoutes);
  app.use('/', schedulerRoutes);
  app.use('/', seatingRoutes);
  app.use('/', commandCenterRoutes);
  app.use('/', paperRoutes);
  app.use('/', scanRoutes);
  app.use('/', safeSubmitRoutes);
  app.use('/', gradingRoutes);
  app.use('/', markingRoutes);
  app.use('/', boardRoutes);
  app.use('/', considerationRoutes);

  // ── Immutable Publish Transaction & Assignment Snapshot API routes ──
  app.use('/', sourcePackRoutes);
  app.use('/', aiGradingRoutes);
  app.use('/', aiMlopsRoutes);
  app.use('/', aiQuestionGenRoutes);
  app.use('/', resourceRecoRoutes);
  app.use('/', interventionRoutes);
  app.use('/', presentationRoutes);
  app.use('/', claudeRoutes);
  app.use('/', providerRoutes);
  app.use('/', canvaRoutes);
  app.use('/', googleSlidesRoutes);
  app.use('/', deckExportRoutes);
  app.use('/', quizDeckRoutes);
  app.use('/', aiCheckpointRoutes);
  app.use('/', credentialRoutes);
  app.use('/', programQualityRoutes);
  app.use('/', multilingualRoutes);
  app.use('/', accessibilityRoutes);
  app.use('/', dataGovernanceRoutes);
  app.use('/', apiContractsRoutes);
  app.use('/', preflightRoutes);
  app.use('/', attemptRoutes);
  app.use('/', responseRoutes);
  app.use('/', offlineRoutes);
  app.use('/', submitRoutes);
  app.use('/', proctorRoutes);
  app.use('/', securityRoutes);
  app.use('/', securityGuardRoutes);
  app.use('/', reliabilityRoutes);
  app.use('/', cameraRoutes);

  // ── Role workspace routes (Prompt 68 — role-aware shell) ──
  app.use('/', rolesRoutes);

  // ── Institutional handoff routes (Prompt 72 — final migration/pilot/procurement) ──
  app.use('/', institutionalRoutes);

  // ── Final system acceptance routes (Prompt 73 — release sign-off) ──
  app.use('/', acceptanceRoutes);

  // ── Observability routes (Prompt 69 — SLO dashboard) ──
  app.use('/admin', observabilityRoutes);

  // ── Security Guard routes (Prompt 70 — threat model/ASVS/findings/red-team) ──
  // (fully qualified /admin/... routes, already mounted at '/' — no duplicate mount)

  // ── Reliability Guard routes (Prompt 71 — load/chaos/backup/DR/release) ──
  // (routes are fully qualified /admin/... so mounted at '/' only)

  // ── Request log middleware (logs completed requests) ──
  app.use(requestLogMiddleware());

  // ── Socket identity (HMAC tickets + host grants) ──
  const socketIdentity = createSocketIdentity(CONFIG.SESSION_SECRET);
  socketIdentity.apply(io);

  // ── Socket.io with rate limiting ──
  const socketRateLimiter = createSocketRateLimiter();
  socketRateLimiter.apply(io);

  io.on('connection', (socket) => {
    log.info({ event: 'socket:connect', id: socket.id }, `Socket connected: ${socket.id}`);

    // ── Socket connection metrics (Prompt 69 §10 golden signals) ──
    incrementCounter('deborah_socket_connections_total', { help: 'Socket connections' }, { value: 1 });
    const connCount = (io.sockets?.sockets?.size || 0);
    setGauge('deborah_socket_connected', connCount, { help: 'Current socket connections' });

    // ── Socket event manual spans (Prompt 69 §09) ──
    // Har bir event handler'ini wrap qilamiz — span'da PII yozilmaydi
    // (faqat socket.id + event nomi, research §38.3).
    const origOn = socket.on.bind(socket);
    socket.on = (event, handler) => origOn(event, wrapSocketEvent(socket, event, handler));

    // Pass rate limiter + identity to game handlers
    setupSocketHandlers(io, socket, socketRateLimiter, socketIdentity);
    // Cast (C-faza) socket handler'lar — cast:command dispatcher (T-02 item 5)
    setupCastHandlers(io, socket);

    socket.on('disconnect', (reason) => {
      socketRateLimiter.onDisconnect(socket);
      const remaining = (io.sockets?.sockets?.size || 0);
      setGauge('deborah_socket_connected', remaining, { help: 'Current socket connections' });
      log.info({ event: 'socket:disconnect', id: socket.id, reason }, `Socket disconnected: ${socket.id}`);
    });
  });

  // Make rate limiter + identity available for health endpoint
  app.set('socketRateLimiter', socketRateLimiter);
  app.set('socketIdentity', socketIdentity);

  // ── Error handling ──
  app.use(notFound);
  app.use(errorHandler);

  // ── Idempotent system recipe seeding (best-effort, non-blocking) ──
  seedRecipeLibrary().catch((err) => {
    log.warn({ err: err.message }, 'Recipe library seed skipped (PostgreSQL unavailable?)');
  });

  return { app, httpServer, io };
}

// ═══════════════════════════════════════════════════════════════
// 6. START (only when run directly, not when imported)
// ═══════════════════════════════════════════════════════════════

const isMainModule = process.argv[1] &&
  (fileURLToPath(import.meta.url) === process.argv[1] ||
   fileURLToPath(import.meta.url).replace(/\\/g, '/') === process.argv[1].replace(/\\/g, '/'));

if (isMainModule) {
  // ── Startup blocker: prevent running with defaults in production ──
  if (CONFIG.NODE_ENV === 'production') {
    if (CONFIG.ADMIN_USER === 'admin' || CONFIG.ADMIN_PASS === 'admin') {
      console.error('\n❌ FATAL: Default admin credentials in production!');
      console.error('   Set ADMIN_USER and ADMIN_PASS in .env to non-default values.\n');
      process.exit(1);
    }
    if (CONFIG.SESSION_SECRET === 'deborah-dev-secret') {
      console.error('\n❌ FATAL: Default session secret in production!');
      console.error('   Set a unique SESSION_SECRET in .env.\n');
      process.exit(1);
    }
  }

  const { httpServer: server, io } = await createApp();

  // Global crash va graceful-shutdown himoyalari (server bexosdan qulamasin)
  if (!globalThis.__DEBORAH_PROCESS_GUARDS__) {
    globalThis.__DEBORAH_PROCESS_GUARDS__ = true;
    const log = getLogger();
    process.on('unhandledRejection', (reason) => {
      try {
        log.error({ event: 'process:unhandledRejection', err: reason instanceof Error ? reason.message : String(reason) }, 'Unhandled promise rejection');
      } catch (_) {
        console.error('Unhandled rejection:', reason);
      }
    });
    process.on('uncaughtException', (err) => {
      try {
        log.fatal({ event: 'process:uncaughtException', code: err?.code, err: err?.message || String(err) }, 'Uncaught exception');
      } catch (_) {
        console.error('Uncaught exception:', err);
      }
      if (err && err.code === 'EADDRINUSE') process.exit(1);
    });
    let shuttingDown = false;
    const gracefulShutdown = (signal) => {
      if (shuttingDown) return;
      shuttingDown = true;
      try { log.info({ event: 'server:shutdown', signal }, `Graceful shutdown (${signal})`); } catch (_) {}
      const forceTimer = setTimeout(() => process.exit(0), 10_000);
      if (forceTimer.unref) forceTimer.unref();
      try { io.close(); } catch (_) {}
      if (server && server.listening) {
        server.close(() => process.exit(0));
        if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
      } else {
        process.exit(0);
      }
    };
    process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
    process.on('SIGINT', () => gracefulShutdown('SIGINT'));
  }

  server.keepAliveTimeout = 120_000;
  server.headersTimeout = 125_000;

  server.listen(CONFIG.PORT, CONFIG.HOST, () => {
    const log = getLogger();
    log.info({
      event: 'server:start',
      port: CONFIG.PORT,
      host: CONFIG.HOST,
      env: CONFIG.NODE_ENV,
      node: process.version,
    }, `Server started on http://${CONFIG.HOST}:${CONFIG.PORT}`);

    console.log(`
╔═══════════════════════════════════════════╗
║   ⚡ Deborah v2.0                       ║
║   ─────────────────────────────────────── ║
║   Server:   http://${CONFIG.HOST}:${CONFIG.PORT}         ║
║   Status:   ${CONFIG.NODE_ENV.toUpperCase()}                    ║
║   Engine:   ${process.version}                       ║
║   Socket:   Socket.io 4.x                ║
╚═══════════════════════════════════════════╝
  `);

    // Legacy ma'lumot tuzatish: "II-82" / "II82" / "82II" kabi takror
    // guruhlar bir marta avtomatik birlashtiriladi (idempotent).
    mergeDuplicateGroups('system')
      .then((r) => {
        if (r.removed || r.created) log.info({ event: 'groups:dedupe', ...r }, 'Guruhlar sinxronlandi');
        return provisionStudentAccounts({ actor: 'system' });
      })
      .then((p) => {
        if (p && p.provisioned) log.info({ event: 'students:provision', ...p }, 'Talabalarga avto login-parol biriktirildi');
      })
      .catch(() => { /* fail-soft — server ishga tushishiga xalal bermaydi */ });

    // O'yinlar tarixi retention sweep: 1 oy faol -> 1 yil arxiv -> auto-delete
    sweepCastGameHistory().catch(() => {});
    setInterval(() => {
      sweepCastGameHistory().catch(() => {});
    }, 6 * 60 * 60 * 1000).unref();
  });
}
