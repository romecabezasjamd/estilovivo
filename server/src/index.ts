import 'dotenv/config';
import express, { Express, Request, Response, NextFunction } from 'express';
import cors from 'cors';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { PrismaClient } from '@prisma/client';
import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3';
import multer from 'multer';
import { mkdirSync, existsSync, unlinkSync, readFileSync, readdirSync } from 'fs';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import nodemailer from 'nodemailer';
import crypto from 'crypto';
import { createServer } from 'http';
import { Server } from 'socket.io';
import rateLimit from 'express-rate-limit';
import cookieParser from 'cookie-parser';
import { z } from 'zod';
import logger from './logger.js';
import { processImage } from './imageProcessor.js';
import { rejectExplicitImages, warmUpNsfw, setBlockedUploadRecorder } from './nsfw.js';
import { registerAdminRoutes, recordCrash, purgeOldAdminData } from './admin.js';
import { registerBackupRoutes } from './backup.js';
import { trustedProxies, realClientIp } from './trustedProxies.js';
import { SELLER_DECLARATION_REQUIRED, salePrice, PRICE_ERROR } from './marketplace.js';
import { reviewChallengePhoto } from './challengeReview.js';
import { MARKETPLACE_ERRORS, accountFlags, birthDateError, chatAllowed, isAdultDate, isMinorDate, marketplaceStatus } from './minors.js';
import { renderPolicyPage, renderTermsPage, renderChildSafetyPage } from './legal.js';
import { MODERATION_CSP, REASON_LABEL, TYPE_LABEL, renderModerationError, renderModerationPage, signModerationLink, verifyModerationLink, decisionMessage, type ModerationDecision } from './moderation.js';
import { renderEmail, REASON_ACCOUNT, REASON_PREFS, type EmailParams } from './emailTemplates.js';
type EmailContent = Omit<EmailParams, 'reason' | 'baseUrl'>;
import { initPush, isPushEnabled, isValidPushToken, registerPushToken, sendPushForNotification, unregisterPushToken } from './push.js';
import {
  validate,
  registerSchema,
  loginSchema,
  googleAuthSchema,
  forgotPasswordSchema,
  resetPasswordSchema,
  verifyEmailSchema,
  changePasswordSchema,
  updateProfileSchema,
  conversationSchema,
  messageSchema,
  resendVerificationSchema,
  testEmailSchema,
  productSchema,
  lookSchema,
  lookUpdateSchema,
  commentSchema,
  favoriteSchema,
  followSchema,
  plannerSchema,
  tripSchema,
  refreshSchema
} from './validators.js';
import { GoogleAuthError, googleClientIds, googleDisplayName, isGoogleEnabled, verifyGoogleIdToken } from './googleAuth.js';
import { magazineHeadlines } from './fashionTrends.js';
import { communityTrends, type CommunityTrends } from './communityTrends.js';
import { buildIdeas, slotOf, colorFamily, ideasForKeyword } from './outfitIdeas.js';
import { inspirationPhotos } from './unsplash.js';
import { awardPoints } from './gamification.js';
import {
  awardXp, removeXp, levelFromXp, xpProgress,
  checkAndUnlockAchievements, checkAndUnlockBadges,
  updateStreak, ACHIEVEMENTS, BADGES, XP_VALUES
} from './gamificationSystem.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DB_PATH = process.env.DATABASE_URL || 'file:/app/data/dev.db';
if (!process.env.DATABASE_URL) {
  logger.warn(`DATABASE_URL not set, defaulting to ${DB_PATH}`);
}

const app: Express = express();
const httpServer = createServer(app);
const prisma = new PrismaClient({
  adapter: new PrismaBetterSqlite3({
    url: DB_PATH
  })
});

// Dirección real de cada persona detrás de Cloudflare y del proxy de Coolify (ver trustedProxies.ts)
app.set('trust proxy', trustedProxies());
app.use(realClientIp(app.get('trust proxy fn')));
// Registra los dominios públicos por los que llegan peticiones (para los enlaces de los correos)
app.use((req, _res, next) => {
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase();
  if (host && !/^(localhost|127\.|10\.|192\.168\.|\[?::1)/.test(host) && !/^\d+\.\d+\.\d+\.\d+(:\d+)?$/.test(host) && servedHosts.size < 20) {
    servedHosts.add(host);
    lastServedHost = host;
  }
  next();
});

const PORT = parseInt(process.env.PORT || '3000', 10);
const UPLOADS_DIR = process.env.UPLOADS_DIR || '/app/uploads';
const NODE_ENV = process.env.NODE_ENV || 'development';

// ============= VALIDAR VARIABLES CRÍTICAS =============
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  logger.error('FATAL ERROR: JWT_SECRET environment variable is required');
  logger.error('Please set JWT_SECRET in your .env file');
  logger.error('Generate one with: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"');
  process.exit(1);
}

const requiredEnvVars = ['DATABASE_URL', 'JWT_SECRET'];
const missingVars = requiredEnvVars.filter(key => !process.env[key]);
if (missingVars.length > 0) {
  console.error(`Missing required environment variables: ${missingVars.join(', ')}`);
  logger.error(`Missing required environment variables: ${missingVars.join(', ')}`);
  process.exit(1);
}

// ============= SMTP CONFIGURATION =============
// Check if SMTP is properly configured
const isEmailConfigured = !!(
  process.env.SMTP_HOST &&
  process.env.SMTP_USER &&
  process.env.SMTP_PASS
);

if (!isEmailConfigured) {
  logger.warn('SMTP not configured. Email features (forgot-password, notifications) will be disabled.');
  logger.warn('To enable emails, set these environment variables:');
  logger.warn('  SMTP_HOST=smtp.gmail.com  SMTP_PORT=587  SMTP_USER=tu-email@gmail.com  SMTP_PASS=tu-app-password');
  logger.warn('For Gmail, use an App Password (not your regular password): https://support.google.com/accounts/answer/185833');
}

// Only create transporter if SMTP is configured
const transporter = isEmailConfigured
  ? nodemailer.createTransport({
    host: process.env.SMTP_HOST!,
    port: parseInt(process.env.SMTP_PORT || '587'),
    secure: process.env.SMTP_PORT === '465' || process.env.SMTP_SECURE === 'true',
    requireTLS: process.env.SMTP_PORT !== '465',
    tls: process.env.SMTP_TLS_REJECT_UNAUTHORIZED === 'false' ? { rejectUnauthorized: false } : undefined,
    logger: true,
    debug: process.env.SMTP_DEBUG === 'true',
    auth: {
      user: process.env.SMTP_USER!,
      pass: process.env.SMTP_PASS!,
    },
  })
  : null;

if (transporter) {
  logger.info('SMTP configured. Email sending is active.', { host: process.env.SMTP_HOST, port: process.env.SMTP_PORT });
  transporter.verify().then(() => {
    logger.info('SMTP connection verified successfully');
  }).catch((err) => {
    logger.error('SMTP connection failed. Check your SMTP credentials and server firewall.', { error: String(err) });
    logger.error('Common issues: wrong password, 2FA enabled (use App Password), port blocked by firewall');
  });
}

const getFrontendUrl = () => {
  const defaultUrl = NODE_ENV === 'production' ? 'https://estilovivo.xyoncloud.win' : 'http://localhost:5173';
  const rawUrl = process.env.FRONTEND_URL || '';
  const baseUrl = (NODE_ENV === 'production' && (rawUrl.includes('localhost') || rawUrl.includes('127.0.0.1') || !rawUrl))
    ? defaultUrl
    : (rawUrl || defaultUrl);
  return baseUrl.replace(/\/+$/, '');
};

// Generate email-friendly URLs that work on Android emulator and web
// Dominios por los que llegan peticiones de verdad (los guarda el middleware de abajo). Sirven para no mandar en los
// correos enlaces a un FRONTEND_URL antiguo o mal escrito: un dominio que no llega a este servidor da "no available server".
const servedHosts = new Set<string>();
let lastServedHost: string | null = null;
const PRODUCTION_URL = 'https://estilovivo.xyoncloud.win';

const hostOf = (url: string) => { try { return new URL(url).host.toLowerCase(); } catch { return ''; } };

const getEmailFriendlyUrl = (path: string = '') => {
  const defaultUrl = NODE_ENV === 'production' ? PRODUCTION_URL : 'http://localhost:5173';
  const rawUrl = process.env.FRONTEND_URL || '';
  let baseUrl = (NODE_ENV === 'production' && (rawUrl.includes('localhost') || rawUrl.includes('127.0.0.1') || !rawUrl))
    ? defaultUrl
    : (rawUrl || defaultUrl);
  if (NODE_ENV === 'production') {
    const configured = hostOf(baseUrl);
    // FRONTEND_URL solo se usa si ese dominio llega de verdad a este servidor (o es el oficial)
    if (configured !== hostOf(PRODUCTION_URL) && !servedHosts.has(configured)) {
      baseUrl = servedHosts.has(hostOf(PRODUCTION_URL)) || !lastServedHost ? PRODUCTION_URL : `https://${lastServedHost}`;
    }
  }
  const cleanBase = baseUrl.replace(/\/+$/, '');
  // Replace localhost with 10.0.2.2 ONLY in development for Android emulator compatibility
  const androidFriendly = NODE_ENV !== 'production'
    ? cleanBase.replace('localhost', '10.0.2.2')
    : cleanBase;
  return `${androidFriendly}${path}`;
};

// Correos: plantilla común en emailTemplates.ts. Origen público para logo, enlaces y fotos.
const emailBaseUrl = () => getEmailFriendlyUrl('');
/** URL absoluta para una foto subida (las de la BD son relativas: /api/uploads/...). */
const emailAssetUrl = (u?: string | null) => {
  if (!u) return undefined;
  if (/^https?:\/\//i.test(u)) return u;
  return getEmailFriendlyUrl(u.startsWith('/') ? u : '/' + u);
};

// Los mensajes de chat no envían correo: solo tiempo real, campana y push (deliverChatMessage).

/** Remitente con nombre visible ("Estilo Vivo" <correo>), salvo que EMAIL_FROM ya traiga uno. */
const emailFrom = () => {
  const addr = (process.env.EMAIL_FROM || process.env.SMTP_USER || '').trim();
  return addr.includes('<') ? addr : `"Estilo Vivo" <${addr}>`;
};

const sendMailWithRetry = async (mailOptions: any, retries = 2) => {
  if (!transporter) {
    throw new Error('SMTP transporter is not configured');
  }

  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return await transporter.sendMail({
        from: emailFrom(),
        ...mailOptions,
      });
    } catch (error) {
      lastError = error;
      logger.warn('Email send attempt failed', {
        attempt: attempt + 1,
        retries: retries + 1,
        to: mailOptions.to,
        error
      });
      if (attempt < retries) {
        await new Promise(resolve => setTimeout(resolve, 500 * (attempt + 1)));
      }
    }
  }

  throw lastError;
};

if (transporter) {
  transporter.verify()
    .then(() => logger.info('SMTP transporter verified successfully'))
    .catch((error) => logger.error('SMTP transporter verification failed', { error }));
}

const normalizeEmail = (email: string) => email.trim().toLowerCase();
const DUMMY_BCRYPT_HASH = bcrypt.hashSync('estilovivo-dummy-password', 10);

// Escapa texto de usuario antes de interpolarlo en HTML de emails
const escapeHtml = (value: unknown) => String(value ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

// Sólo se aceptan URLs de imagen servidas por nosotros (evita javascript:, tracking externo, etc.)
const isOwnUploadUrl = (value: unknown): value is string =>
  typeof value === 'string' && /^\/api\/uploads\/[A-Za-z0-9._\/-]+$/.test(value) && !value.includes('..');

// Administración: se concede SOLO desde el servidor, por correo (ADMIN_EMAILS) o por id (ADMIN_USER_IDS), separados por comas.
const ADMIN_USER_IDS = (process.env.ADMIN_USER_IDS || '').split(',').map(v => v.trim()).filter(Boolean);
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || '').split(',').map(v => v.trim().toLowerCase()).filter(Boolean);
const isAdminUser = async (userId?: string) => {
  if (!userId) return false;
  if (ADMIN_USER_IDS.includes(userId)) return true;
  if (ADMIN_EMAILS.length === 0) return false;
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { email: true, isVerified: true, createdAt: true } });
  // Correo verificado, o cuenta anterior a la verificación obligatoria (entonces se entraba sin verificar). Las cuentas
  // nuevas no pueden entrar sin verificar, así que nadie puede registrarse ahora con ese correo y obtener el permiso.
  return !!u && (u.isVerified || !mustVerifyBeforeLogin(u.createdAt)) && ADMIN_EMAILS.includes(u.email.toLowerCase());
};

// Borra un fichero subido sin lanzar si ya no existe
const safeUnlink = (filePath?: string) => {
  if (!filePath) return;
  try { if (existsSync(filePath)) unlinkSync(filePath); } catch { /* ignore */ }
};

const findUsersByEmail = async (email: string) => {
  const normalizedEmail = normalizeEmail(email);
  const matches = await prisma.$queryRaw<Array<{ id: string }>>`
    SELECT id
    FROM "User"
    WHERE LOWER(TRIM(email)) = ${normalizedEmail}
    ORDER BY "createdAt" ASC
  `;

  if (matches.length === 0) return [];

  return prisma.user.findMany({
    where: { id: { in: matches.map(m => m.id) } },
    orderBy: { createdAt: 'asc' },
    include: { _count: { select: { followers: true, following: true } } }
  });
};

const sendPreferenceEmail = async (params: {
  userId: string;
  subject: string;
  /** Contenido del correo; se pinta con la plantilla común (renderEmail). */
  email: EmailContent;
  text?: string;
  context?: Record<string, unknown>;
  preference?: 'emailChat' | 'emailFollows' | 'emailWashing' | 'emailChallenges';
  /** Si se indica, se usa la primera foto de ese look como imagen del correo. */
  lookImageFor?: string;
}) => {
  if (!transporter) return false;

  const recipient = await prisma.user.findUnique({
    where: { id: params.userId },
    select: { email: true, emailNotifications: true, name: true, emailChat: true, emailFollows: true, emailWashing: true, emailChallenges: true }
  });

  if (!recipient?.email || !recipient.emailNotifications) return false;
  if (params.preference && !(recipient as any)[params.preference]) return false;

  try {
    let email = params.email;
    if (params.lookImageFor && !email.imageUrl) {
      const img = await prisma.lookImage.findFirst({ where: { lookId: params.lookImageFor }, orderBy: { createdAt: 'asc' }, select: { url: true } });
      email = { ...email, imageUrl: emailAssetUrl(img?.url) };
    }
    await sendMailWithRetry({
      to: recipient.email,
      subject: params.subject,
      html: renderEmail({ ...email, reason: REASON_PREFS, baseUrl: emailBaseUrl() }),
      text: params.text,
    });
    logger.info('Notification email sent', { userId: params.userId, subject: params.subject, ...params.context });
    return true;
  } catch (error) {
    logger.warn('Could not send notification email', { userId: params.userId, subject: params.subject, error, ...params.context });
    return false;
  }
};

// Crear directorio de uploads si no existe
if (!existsSync(UPLOADS_DIR)) {
  mkdirSync(UPLOADS_DIR, { recursive: true });
}

// La extensión se deriva del MIME validado, nunca del nombre que envía el cliente
const MIME_EXT: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOADS_DIR),
  filename: (req, file, cb) => {
    cb(null, `${file.fieldname}-${Date.now()}-${crypto.randomBytes(8).toString('hex')}${MIME_EXT[file.mimetype] || '.bin'}`);
  },
});

const imageFileFilter = (_: any, file: Express.Multer.File, cb: multer.FileFilterCallback) => {
  const allowed = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
  cb(null, allowed.includes(file.mimetype));
};

const upload = multer({ storage, limits: { fileSize: 10 * 1024 * 1024 }, fileFilter: imageFileFilter });

/** Borra las fotos que multer ya guardó cuando la petición se rechaza antes de procesarlas. */
function cleanupUploadedFiles(req: any) {
  const list: any[] = req.file ? [req.file] : Array.isArray(req.files) ? req.files : Object.values(req.files || {}).flat();
  for (const f of list) if (f?.path) safeUnlink(f.path);
}

// Middleware - CORS configuration
const allowedOrigins = [
  process.env.SERVICE_FQDN_APP ? `https://${process.env.SERVICE_FQDN_APP}` : null,
  process.env.SERVICE_URL_APP,
  process.env.FRONTEND_URL,
  'https://estilovivo.xyoncloud.win',
  'http://localhost:5173',
  'http://localhost:3000',
  'capacitor://localhost', // Potential Capacitor/Mobile origin
  'https://localhost',
  'http://localhost',
].filter(Boolean) as string[]; // Remove undefined values

const corsMiddleware = cors({
  origin: (origin, callback) => {
    // Allow requests with no origin (like mobile apps or curl)
    if (!origin) return callback(null, true);

    // Check if origin is in allowed list
    if (allowedOrigins.some(allowed => origin === allowed)) {
      callback(null, true);
    } else {
      logger.warn(`CORS blocked origin: ${origin}`);
      callback(new Error('Not allowed by CORS'));
    }
  },
  credentials: true,
});
// La página de moderación (enlace firmado del correo) envía sus formularios con "Origin: null" porque usa
// Referrer-Policy: no-referrer; CORS la bloqueaba con un error 500. Su seguridad es la firma del enlace.
app.use((req, res, next) => (req.path.startsWith('/moderacion/') ? next() : corsMiddleware(req, res, next)));

const io = new Server(httpServer, {
  cors: {
    origin: (origin, callback) => {
      if (!origin || allowedOrigins.some(allowed => origin === allowed)) {
        callback(null, true);
      } else {
        callback(new Error('Not allowed by CORS'));
      }
    },
    credentials: true,
  }
});

const parseCookieHeader = (header?: string): Record<string, string> => {
  const out: Record<string, string> = {};
  (header || '').split(';').forEach(part => {
    const idx = part.indexOf('=');
    if (idx > 0) {
      try { out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim()); } catch { /* ignore */ }
    }
  });
  return out;
};

// Autenticación obligatoria en el handshake: el userId sale del token, nunca del cliente
io.use((socket, next) => {
  const token = socket.handshake.auth?.token
    || socket.handshake.headers?.authorization?.replace('Bearer ', '')
    || parseCookieHeader(socket.handshake.headers?.cookie).auth_token;
  if (!token) return next(new Error('Authentication required'));
  try {
    const decoded = jwt.verify(token, JWT_SECRET) as any;
    if (!decoded?.userId) return next(new Error('Invalid token'));
    socket.data.userId = decoded.userId;
    next();
  } catch {
    next(new Error('Invalid token'));
  }
});

const isConversationParticipant = async (conversationId: unknown, userId: string) => {
  if (typeof conversationId !== 'string' || !conversationId) return false;
  const p = await prisma.conversationParticipant.findUnique({
    where: { conversationId_userId: { conversationId, userId } }
  });
  return !!p;
};

io.on('connection', (socket) => {
  const authUserId: string = socket.data.userId;
  logger.info(`Socket connected: ${socket.id}`);
  // La sala personal se asigna siempre a partir del token
  socket.join(`user_${authUserId}`);

  socket.on('join_user', () => {
    // Compatibilidad con clientes antiguos: la sala personal ya está asignada
    socket.join(`user_${authUserId}`);
  });

  socket.on('join_room', async (roomId) => {
    try {
      if (await isConversationParticipant(roomId, authUserId)) socket.join(`conv_${roomId}`);
    } catch (e) { logger.warn('join_room failed', { e }); }
  });

  socket.on('leave_room', (roomId) => {
    if (typeof roomId === 'string') socket.leave(`conv_${roomId}`);
  });

  socket.on('typing', (payload) => {
    const roomId = payload?.roomId;
    if (typeof roomId === 'string' && socket.rooms.has(`conv_${roomId}`)) {
      socket.to(`conv_${roomId}`).emit('typing', { userId: authUserId, roomId });
    }
  });

  socket.on('stop_typing', (payload) => {
    const roomId = payload?.roomId;
    if (typeof roomId === 'string' && socket.rooms.has(`conv_${roomId}`)) {
      socket.to(`conv_${roomId}`).emit('stop_typing', { userId: authUserId, roomId });
    }
  });

  socket.on('disconnect', () => {
    logger.info(`Socket disconnected: ${socket.id}`);
  });
});

app.disable('x-powered-by');

// Cabeceras de seguridad básicas
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  if (NODE_ENV === 'production') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

// Los presets del probador incluyen miniaturas en base64
app.use('/api/tryon-presets', express.json({ limit: '3mb' }));
app.use(express.json({ limit: '200kb' }));
app.use(express.urlencoded({ extended: true, limit: '200kb' }));
app.use(cookieParser());
app.use('/api/uploads', express.static(UPLOADS_DIR, {
  dotfiles: 'deny',
  index: false,
  setHeaders: (res) => {
    // Un upload nunca se interpreta como documento activo
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; sandbox");
    res.setHeader('Cache-Control', 'public, max-age=604800');
  },
}));

// Digital Asset Links para los deep links verificados de la app Android
app.get('/.well-known/assetlinks.json', (req: Request, res: Response) => {
  const fingerprints = (process.env.ANDROID_SHA256_FINGERPRINTS || '').split(',').map(v => v.trim()).filter(Boolean);
  res.json(fingerprints.length === 0 ? [] : [{
    relation: ['delegate_permission/common.handle_all_urls'],
    target: {
      namespace: 'android_app',
      package_name: process.env.ANDROID_PACKAGE_NAME || 'com.estilovivo.app',
      sha256_cert_fingerprints: fingerprints,
    },
  }]);
});

// Política de privacidad pública (sin sesión ni JavaScript): es la URL que se da a Google Play. Texto en legal.ts;
// el responsable sale de DATA_CONTROLLER (Coolify) para no publicar datos personales en el repositorio.
app.get(['/privacidad', '/privacy-policy'], (req: Request, res: Response) => {
  const email = process.env.CONTACT_EMAIL || 'appestilovivo@gmail.com';
  const controller = (process.env.DATA_CONTROLLER || '').trim() || 'la persona titular del proyecto Estilo Vivo (persona física)';
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.type('html').send(renderPolicyPage(controller, email));
});

// Condiciones de uso y normas de la comunidad (públicas, sin JavaScript). Titular: el mismo DATA_CONTROLLER.
app.get(['/condiciones', '/terminos', '/terms'], (req: Request, res: Response) => {
  const email = process.env.CONTACT_EMAIL || 'appestilovivo@gmail.com';
  const owner = (process.env.DATA_CONTROLLER || '').trim() || 'la persona titular del proyecto Estilo Vivo (persona física)';
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.type('html').send(renderTermsPage(owner, email));
});

// Normas de seguridad infantil (CSAE): Google Play las exige publicadas a las apps sociales
app.get(['/seguridad-infantil', '/child-safety'], (req: Request, res: Response) => {
  const email = process.env.CONTACT_EMAIL || 'appestilovivo@gmail.com';
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.type('html').send(renderChildSafetyPage(email));
});

// Para buscadores: la web pública (páginas legales) se puede indexar; la API no
app.get('/robots.txt', (_req: Request, res: Response) => {
  res.type('text/plain').send(['User-agent: *', 'Disallow: /api/', 'Allow: /', ''].join('\n'));
});

// Página pública (sin sesión ni JavaScript) para pedir el borrado de la cuenta: Google Play exige una URL así.
// Contacto configurable con CONTACT_EMAIL; por defecto, el mismo que la política de privacidad.
// email_off: Cloudflare no lo ofusca (su script de descifrado lo bloquearía esta CSP y el correo no se vería).
app.get(['/eliminar-cuenta', '/delete-account'], (req: Request, res: Response) => {
  const email = escapeHtml(process.env.CONTACT_EMAIL || 'appestilovivo@gmail.com');
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.type('html').send(`<!doctype html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Eliminar tu cuenta · Estilo Vivo</title>
<style>body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:680px;margin:0 auto;padding:32px 20px;line-height:1.6;color:#111;background:#fafafa}h1{font-size:28px;margin:0 0 8px}h2{font-size:19px;margin-top:28px}li{margin:4px 0}a{color:#111}.box{background:#fff;border-radius:16px;padding:16px 20px;border:1px solid #e5e5e5}</style>
</head><body>
<h1>Eliminar tu cuenta de Estilo Vivo</h1>
<p>Puedes borrar tu cuenta y tus datos cuando quieras. El borrado es definitivo y no se puede deshacer.</p>
<h2>Desde la app (inmediato)</h2>
<ol><li>Abre Estilo Vivo e inicia sesión.</li><li>Ve a <strong>Perfil › Ajustes</strong>.</li><li>Pulsa <strong>Eliminar mi cuenta</strong> y confirma escribiendo <strong>ELIMINAR</strong>.</li></ol>
<p>También puedes hacerlo desde la web, en <a href="/">estilovivo.xyoncloud.win</a>, en Perfil › Ajustes.</p>
<h2>Sin la app</h2>
<div class="box"><p>Escribe a <!--email_off--><a href="mailto:${email}?subject=Eliminar%20mi%20cuenta">${email}</a><!--/email_off--> desde el correo con el que te registraste, con el asunto «Eliminar mi cuenta». Para proteger tu cuenta, solo atendemos solicitudes enviadas desde ese correo.</p></div>
<h2>Qué se borra</h2>
<ul><li>Tu perfil (nombre, correo, fecha de nacimiento, fotos de perfil y de cuerpo entero) y tus preferencias.</li><li>Tus prendas, looks, planificador, maletas, historias, participaciones en retos y sus imágenes.</li><li>Tus comentarios, me gusta, favoritos, seguidores y seguidos, bloqueos y notificaciones.</li><li>Los mensajes de chat que enviaste.</li></ul>
<h2>Qué se conserva</h2>
<ul><li>El contenido de otras personas (sus publicaciones, comentarios y los mensajes que te enviaron).</li><li>Las denuncias que hayas presentado, sin tus datos de perfil, para poder revisarlas.</li><li>Las copias de seguridad técnicas del servidor se sustituyen de forma rotativa; tus datos desaparecen de ellas al rotarse.</li></ul>
<p><a href="/privacidad">Política de privacidad</a></p>
</body></html>`);
});

// Prevent browser/PWA from caching API responses (ensures fresh data per user)
app.use('/api', (req, res, next) => {
  if (req.path.startsWith('/uploads/')) return next();
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.set('Pragma', 'no-cache');
  next();
});

// ============= RATE LIMITING =============
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: { error: 'Demasiados intentos. Por favor, espera 15 minutos.' },
  standardHeaders: true,
  legacyHeaders: false,
});

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: { error: 'Demasiados intentos. Por favor, espera 15 minutos.' },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `${req.ip}-${(req.body?.email || '').toLowerCase().trim()}`,
});

const generalLimiter = rateLimit({
  windowMs: 1 * 60 * 1000, // 1 minuto
  max: 100, // 100 requests por minuto
  message: { error: 'Demasiadas peticiones. Por favor, espera un momento.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// Aplicar rate limiter general a todas las rutas API
app.use('/api/', generalLimiter);

// ============= AUTH MIDDLEWARE =============
const authenticateToken = (req: any, res: Response, next: NextFunction) => {
  // Check for token in cookie first, then fall back to Authorization header
  let token = req.cookies?.auth_token;

  if (!token) {
    const authHeader = req.headers['authorization'];
    token = authHeader && authHeader.split(' ')[1];
  }

  if (!token) return res.status(401).json({ error: 'Token required' });

  jwt.verify(token, JWT_SECRET, (err: any, user: any) => {
    if (err) {
      logger.warn('Invalid token attempt', { error: err.message });
      return res.status(403).json({ error: 'Invalid or expired token' });
    }
    isSuspended(user?.userId).then((suspended) => {
      // La app intentará renovar la sesión, el refresh también se rechaza y vuelve al inicio de sesión
      if (suspended) return res.status(403).json({ error: SUSPENDED_MESSAGE, code: 'ACCOUNT_SUSPENDED' });
      req.user = user;
      next();
    }).catch(() => { req.user = user; next(); });
  });
};

// ============= VERIFICACIÓN DE CORREO =============
// Las cuentas creadas desde que el correo funciona en producción deben confirmar el correo antes de entrar.
// Las anteriores (registradas cuando el envío fallaba y se verificaban solas o quedaban pendientes) siguen entrando,
// para no dejar fuera a nadie que ya usaba la app. Configurable con EMAIL_VERIFICATION_REQUIRED_SINCE (ISO).
const VERIFICATION_REQUIRED_SINCE = new Date(process.env.EMAIL_VERIFICATION_REQUIRED_SINCE || '2026-10-15T15:45:00Z');
const mustVerifyBeforeLogin = (createdAt?: Date | null) =>
  !createdAt || isNaN(VERIFICATION_REQUIRED_SINCE.getTime()) || createdAt >= VERIFICATION_REQUIRED_SINCE;

// ============= CUENTAS SUSPENDIDAS (moderación) =============
const SUSPENDED_MESSAGE = 'Tu cuenta está suspendida por incumplir las normas de la comunidad. Si crees que es un error, escribe a appestilovivo@gmail.com.';
// Caché corta para no consultar la BD en cada petición (una suspensión tarda como mucho 60 s en aplicarse)
const suspendedCache = new Map<string, { s: boolean; t: number }>();
const isSuspended = async (userId?: string) => {
  if (!userId) return false;
  const hit = suspendedCache.get(userId);
  if (hit && Date.now() - hit.t < 60_000) return hit.s;
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { suspendedAt: true } });
  const s = !!u?.suspendedAt;
  suspendedCache.set(userId, { s, t: Date.now() });
  if (suspendedCache.size > 5000) suspendedCache.clear();
  return s;
};

// Optional authentication - allows public access but sets req.user if token is valid
const optionalAuth = (req: any, res: Response, next: NextFunction) => {
  let token = req.cookies?.auth_token;

  if (!token) {
    const authHeader = req.headers['authorization'];
    token = authHeader && authHeader.split(' ')[1];
  }

  if (token) {
    jwt.verify(token, JWT_SECRET, (err: any, user: any) => {
      if (!err) {
        req.user = user;
      }
      next();
    });
  } else {
    next();
  }
};

// ============= REFRESH TOKEN HELPERS =============
const REFRESH_TOKEN_EXPIRY_DAYS = 30;

const generateRefreshToken = async (userId: string): Promise<string> => {
  const token = crypto.randomBytes(64).toString('hex');
  const expiresAt = new Date(Date.now() + REFRESH_TOKEN_EXPIRY_DAYS * 24 * 60 * 60 * 1000);

  // Clean up expired tokens for this user
  await prisma.refreshToken.deleteMany({
    where: { userId, expiresAt: { lt: new Date() } }
  });

  // Limit to 5 active refresh tokens per user
  const existingTokens = await prisma.refreshToken.findMany({
    where: { userId },
    orderBy: { createdAt: 'asc' }
  });
  if (existingTokens.length >= 5) {
    await prisma.refreshToken.deleteMany({
      where: { id: { in: existingTokens.slice(0, existingTokens.length - 4).map(t => t.id) } }
    });
  }

  await prisma.refreshToken.create({
    data: { token, userId, expiresAt }
  });

  return token;
};

// Último acceso (solo fecha y hora, sin IP ni dispositivo): lo ve la administración para la seguridad de las cuentas y
// para detectar cuentas inactivas. Se sobrescribe en cada acceso (como mucho una vez cada 10 minutos) y se borra con la cuenta.
const touchLastLogin = (userId: string) => {
  const now = new Date();
  prisma.user.updateMany({
    where: { id: userId, OR: [{ lastLoginAt: null }, { lastLoginAt: { lt: new Date(now.getTime() - 10 * 60 * 1000) } }] },
    data: { lastLoginAt: now },
  }).catch((error) => logger.warn('No se pudo guardar el último acceso', { error: error?.message }));
};

const issueTokenPair = async (userId: string, res: Response) => {
  touchLastLogin(userId);
  const accessToken = jwt.sign({ userId }, JWT_SECRET!, { expiresIn: '7d' });
  const refreshToken = await generateRefreshToken(userId);

  res.cookie('auth_token', accessToken, {
    httpOnly: true,
    secure: NODE_ENV === 'production',
    sameSite: 'lax',
    maxAge: 7 * 24 * 60 * 60 * 1000,
  });

  return { accessToken, refreshToken };
};

const invalidateRefreshTokens = async (userId: string) => {
  await prisma.refreshToken.deleteMany({ where: { userId } });
};

// Borra una imagen procesada y sus variantes (-medium / -thumb / -original)
const unlinkImageVariants = (filename?: string | null) => {
  if (!filename) return;
  const name = path.basename(filename);
  const base = name.replace(/-(medium|thumb|original)\.[a-z0-9]+$/i, '');
  safeUnlink(path.join(UPLOADS_DIR, name));
  if (base !== name) {
    for (const suffix of ['-medium.webp', '-thumb.webp', '-original.webp', '-original.jpg', '-original.png', '-original.gif']) {
      safeUnlink(path.join(UPLOADS_DIR, base + suffix));
    }
  }
};

// Convierte una URL /api/uploads/... en ruta de disco (o null si no es nuestra)
const uploadUrlToPath = (url?: string | null) => {
  if (!isOwnUploadUrl(url)) return null;
  return path.join(UPLOADS_DIR, url.replace(/^\/api\/uploads\//, ''));
};

// ============= ACCESS HELPERS =============

// ---- Bloqueos: ids bloqueados en cualquier sentido (a quien bloqueé + quien me bloqueó). 1 consulta indexada.
const getBlockedIds = async (userId?: string | null): Promise<string[]> => {
  if (!userId) return [];
  const rows = await prisma.block.findMany({
    where: { OR: [{ blockerId: userId }, { blockedId: userId }] },
    select: { blockerId: true, blockedId: true }
  });
  return [...new Set(rows.map(r => (r.blockerId === userId ? r.blockedId : r.blockerId)))];
};
const isBlockedBetween = async (a: string, b: string): Promise<boolean> =>
  !!(await prisma.block.findFirst({
    where: { OR: [{ blockerId: a, blockedId: b }, { blockerId: b, blockedId: a }] },
    select: { id: true }
  }));
// Fragmento Prisma "campo notIn ids" (vacío si no hay bloqueos)
const notBlocked = (ids: string[], field = 'userId') => (ids.length ? { [field]: { notIn: ids } } : {});
// ¿Algún otro participante de la conversación está bloqueado (en cualquier sentido) respecto a userId?
const conversationHasBlocked = async (conversationId: string, userId: string): Promise<boolean> => {
  const others = await prisma.conversationParticipant.findMany({ where: { conversationId, userId: { not: userId } }, select: { userId: true } });
  if (others.length === 0) return false;
  const blocked = new Set(await getBlockedIds(userId));
  return others.some(o => blocked.has(o.userId));
};

// Un look es visible si es propio, o público y de un perfil público / seguido (y sin bloqueo con el autor)
const canViewLook = async (lookId: unknown, viewerId?: string) => {
  if (typeof lookId !== 'string' || !lookId) return null;
  const look = await prisma.look.findUnique({
    where: { id: lookId },
    select: { id: true, userId: true, isPublic: true, user: { select: { isProfilePublic: true } } }
  });
  if (!look) return null;
  if (viewerId && look.userId === viewerId) return look;
  if (viewerId && (await isBlockedBetween(viewerId, look.userId))) return null;
  if (!look.isPublic) return null;
  if (look.user?.isProfilePublic === false) {
    if (!viewerId) return null;
    const follows = await prisma.follow.findUnique({
      where: { followerId_followingId: { followerId: viewerId, followingId: look.userId } }
    });
    if (!follows) return null;
  }
  return look;
};

// Filtra una lista de IDs de prendas dejando sólo las del usuario
const ownProductIds = async (ids: unknown, userId: string): Promise<string[]> => {
  if (!Array.isArray(ids)) return [];
  const clean = ids.filter((v): v is string => typeof v === 'string' && v.length > 0).slice(0, 200);
  if (clean.length === 0) return [];
  const rows = await prisma.product.findMany({ where: { id: { in: clean }, userId }, select: { id: true } });
  return rows.map(r => r.id);
};

const parseJsonArray = (value: unknown): unknown[] | null => {
  if (value === undefined || value === null || value === '') return [];
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return null;
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

// Procesa con sharp las imágenes subidas; si falla, se descarta el fichero (nunca se sirve el original sin validar)
const processUploadedImages = async (files: Express.Multer.File[] | undefined, removeBg = false) => {
  const out: { filename: string; url: string }[] = [];
  for (const file of files || []) {
    try {
      const processed = await processImage(file.path, UPLOADS_DIR, file.filename, removeBg);
      out.push({ filename: processed.medium, url: `/api/uploads/${processed.medium}` });
    } catch (imgError) {
      logger.error('Image processing failed', { error: imgError, filename: file.filename });
    } finally {
      safeUnlink(file.path);
    }
  }
  return out;
};

// Re-codifica una imagen suelta (chat, retos) para eliminar contenido no-imagen y metadatos EXIF
const reencodeSingleImage = async (file: Express.Multer.File, dir: string = UPLOADS_DIR): Promise<string | null> => {
  try {
    const sharp = (await import('sharp')).default;
    const outName = `${path.basename(file.filename, path.extname(file.filename))}.webp`;
    await sharp(file.path).rotate().resize(1600, 1600, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 85 }).toFile(path.join(dir, outName));
    return outName;
  } catch (e) {
    logger.warn('Image re-encode failed', { e, filename: file.filename });
    return null;
  } finally {
    safeUnlink(file.path);
  }
};

// ============= HEALTH =============
app.get('/api/health', async (req: Request, res: Response) => {
  const healthCheck: any = {
    status: 'ok',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    database: 'unknown',
    version: process.env.npm_package_version || '0.0.0'
  };

  try {
    await prisma.$queryRaw`SELECT 1`;
    healthCheck.database = 'connected';
    res.status(200).json(healthCheck);
  } catch (error: any) {
    healthCheck.status = 'error';
    healthCheck.database = 'disconnected';
    logger.error('Health check DB error', { error: error?.message });
    res.status(503).json(healthCheck);
  }
});

// Health check detallado (solo para desarrollo o admin)
app.get('/api/health/detailed', authenticateToken, async (req: any, res: Response) => {
  if (!(await isAdminUser(req.user.userId))) return res.status(403).json({ error: 'Admin only' });
  try {
    const [userCount, productCount, lookCount] = await Promise.all([
      prisma.user.count(),
      prisma.product.count(),
      prisma.look.count(),
    ]);

    res.json({
      status: 'ok',
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      environment: NODE_ENV,
      database: 'connected',
      stats: {
        users: userCount,
        products: productCount,
        looks: lookCount,
      },
      memory: process.memoryUsage(),
      versions: {
        node: process.version,
      },
      // Para comprobar que los límites de intentos ven la dirección real (solo administración)
      network: {
        clientIp: req.ip,
        peer: req.socket?.remoteAddress,
        cfConnectingIp: req.headers['cf-connecting-ip'] || null,
        forwardedFor: req.headers['x-forwarded-for'] || null,
      },
    });
  } catch (error) {
    res.status(500).json({ error: 'Error fetching health details' });
  }
});

// ============= AUTHENTICATION =============

app.post('/api/auth/register', authLimiter, validate(registerSchema), async (req: Request, res: Response) => {
  try {
    const normalizedEmail = normalizeEmail(req.body.email);
    const { password, name, gender, birthDate } = req.body;
    const birthError = birthDateError(birthDate);
    if (birthError) return res.status(400).json({ error: birthError, code: 'birthDate' });

    // Case-insensitive check to prevent duplicate emails with different casing
    const existingUser = (await findUsersByEmail(normalizedEmail))[0];

    if (existingUser) return res.status(400).json({ error: 'Email already registered' });

    const hashedPassword = await bcrypt.hash(password, 10);
    const verificationToken = crypto.randomBytes(32).toString('hex');

    const user = await prisma.user.create({
      data: {
        email: normalizedEmail,
        password: hashedPassword,
        name,
        gender: gender || 'female',
        birthDate: new Date(birthDate),
        isProfilePublic: !isMinorDate(birthDate),
        verificationToken
      }
    });

    // Send verification email
    let emailSent = false;
    if (transporter) {
      const verifyUrl = `${getEmailFriendlyUrl('/auth?verifyToken=' + verificationToken)}`;
      try {
        await sendMailWithRetry({
          to: user.email,
          subject: 'Te damos la bienvenida a Estilo Vivo',
          text: `Hola, ${user.name}. Confirma tu correo para empezar: ${verifyUrl}`,
          html: renderEmail({
            preheader: 'Confirma tu correo y empieza a crear tus looks',
            eyebrow: 'Bienvenida',
            headline: `Hola, *${user.name}*`,
            intro: 'Gracias por unirte a Estilo Vivo. Confirma tu correo y tendrás tu armario, tus looks y la comunidad a un toque.',
            cta: { label: 'Confirmar mi correo', url: verifyUrl },
            note: 'El enlace caduca en 24 horas.',
            fallbackUrl: verifyUrl,
            reason: REASON_ACCOUNT,
            baseUrl: emailBaseUrl(),
          })
        });
        logger.info('Verification email sent', { userId: user.id });
        emailSent = true;
      } catch (mailError) {
        logger.error('Failed to send verification email (account stays unverified; can resend)', { userId: user.id, error: mailError });
      }
    } else {
      logger.warn('SMTP not configured. Auto-verifying user.', { userId: user.id });
    }

    // Sin SMTP configurado (desarrollo local) se verifica sola para poder probar. Si el SMTP existe pero el envío
    // falla, la cuenta queda SIN verificar: se podrá reenviar el correo desde "Revisa tu correo".
    if (!emailSent && transporter) {
      logger.info('User registered (verification email failed, pending)', { userId: user.id });
      const { password: _p, verificationToken: _v, resetToken: _r, resetTokenExpiry: _re, googleSub: _gs, ...pending } = user;
      return res.status(201).json({ user: { ...pending, ...(await accountFlags(prisma, user)) }, message: 'verificationEmailFailed', requiresVerification: true });
    }
    if (!emailSent) {
      await prisma.user.update({
        where: { id: user.id },
        data: { isVerified: true, verificationToken: null }
      });
      user.isVerified = true;
    }

    const { password: _, verificationToken: _vt, resetToken: _rt, resetTokenExpiry: _rte, googleSub: _gs, ...safe } = user;
    if (emailSent) {
      logger.info('User registered (pending verification)', { userId: user.id, email: user.email });
      res.status(201).json({
        user: { ...safe, ...(await accountFlags(prisma, user)) },
        message: 'verificationEmailSent',
        requiresVerification: true
      });
    } else {
      logger.info('User registered & auto-verified', { userId: user.id, email: user.email });
      const { accessToken, refreshToken } = await issueTokenPair(user.id, res);
      res.status(201).json({
        user: { ...safe, ...(await accountFlags(prisma, user)) },
        token: accessToken,
        refreshToken,
        requiresVerification: false
      });
    }
  } catch (error: any) {
    logger.error('Registration error', { error: error.message });
    res.status(500).json({ error: 'Error during registration' });
  }
});

app.post('/api/auth/login', loginLimiter, validate(loginSchema), async (req: Request, res: Response) => {
  try {
    const normalizedEmail = normalizeEmail(req.body.email);
    const { password } = req.body;

    const candidates = await findUsersByEmail(normalizedEmail);

    if (candidates.length === 0) {
      // Igualamos el tiempo de respuesta para no revelar qué emails existen
      await bcrypt.compare(password, DUMMY_BCRYPT_HASH);
      logger.warn('Login failed: User not found');
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    // Check password for each candidate until one matches
    let user = null;
    for (const candidate of candidates) {
      const isMatch = await bcrypt.compare(password, candidate.password);
      if (isMatch) {
        user = candidate;
        break;
      }
    }

    if (!user) {
      logger.warn('Login failed: Password mismatch for all candidates', { email: normalizedEmail, count: candidates.length });
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    if (user.suspendedAt) {
      logger.warn('Login blocked: account suspended', { userId: user.id });
      return res.status(403).json({ error: SUSPENDED_MESSAGE, code: 'ACCOUNT_SUSPENDED' });
    }

    const requiresVerification = !user.isVerified;
    if (requiresVerification && transporter && mustVerifyBeforeLogin(user.createdAt)) {
      // Sin confirmar el correo no se entra: evita cuentas con correos falsos. La app y la web muestran
      // "Revisa tu correo" con el botón de reenviar al recibir este error.
      logger.warn('Login blocked: email not verified', { userId: user.id });
      return res.status(403).json({ error: 'emailNotVerified', code: 'EMAIL_NOT_VERIFIED' });
    } else if (requiresVerification && transporter) {
      logger.warn('Login for unverified legacy account allowed, verification still pending', { userId: user.id });
    } else if (requiresVerification) {
      logger.warn('Login for unverified account allowed because SMTP is unavailable', { userId: user.id });
      await prisma.user.update({
        where: { id: user.id },
        data: { isVerified: true, verificationToken: null }
      });
      user.isVerified = true;
    }

    const { accessToken, refreshToken } = await issueTokenPair(user.id, res);

    const { password: _, _count, verificationToken: _vt, resetToken: _rt, resetTokenExpiry: _rte, googleSub: _gs, ...safe } = user;
    logger.info('User logged in', { userId: user.id });
    res.json({
      user: { ...safe, followersCount: _count.followers, followingCount: _count.following, ...(await accountFlags(prisma, user)) },
      token: accessToken,
      refreshToken,
      requiresVerification
    });
  } catch (error: any) {
    logger.error('Login error', { error });
    res.status(500).json({ error: 'Error interno en el inicio de sesión' });
  }
});

// ============= CONTINUAR CON GOOGLE =============
// Formas de entrar disponibles. La web y la app piden el ID de cliente aquí (se configura en el servidor con
// GOOGLE_CLIENT_ID, sin recompilar); si no está, no muestran el botón de Google.
app.get('/api/auth/providers', (_req: Request, res: Response) => {
  res.json({ google: googleClientIds()[0] || null });
});

const GOOGLE_ERRORS: Record<string, string> = {
  disabled: 'El acceso con Google no está disponible ahora mismo. Entra con tu correo.',
  invalid: 'No hemos podido comprobar tu cuenta de Google. Inténtalo de nuevo.',
  unverified: 'Tu cuenta de Google no tiene el correo verificado. Verifícalo en Google o entra con tu correo.',
};

app.post('/api/auth/google', authLimiter, validate(googleAuthSchema), async (req: Request, res: Response) => {
  if (!isGoogleEnabled()) return res.status(503).json({ error: GOOGLE_ERRORS.disabled, code: 'GOOGLE_DISABLED' });
  try {
    let identity;
    try {
      identity = await verifyGoogleIdToken(req.body.credential);
    } catch (e: any) {
      const reason = e instanceof GoogleAuthError ? e.message : 'invalid';
      logger.warn('Google sign-in rejected', { reason });
      return res.status(401).json({ error: GOOGLE_ERRORS[reason] || GOOGLE_ERRORS.invalid, code: 'GOOGLE_INVALID' });
    }
    const email = normalizeEmail(identity.email);
    const withCounts = { _count: { select: { followers: true, following: true } } } as const;

    // 1) Ya entró antes con esta cuenta de Google
    let user = await prisma.user.findUnique({ where: { googleSub: identity.sub }, include: withCounts });
    let isNewUser = false;

    // 2) Ya tenía cuenta con ese correo: se vincula. Google garantiza que el correo es suyo; si esa cuenta estaba sin
    //    verificar, la contraseña la pudo poner otra persona, así que se anula (podrá crear una con "¿Olvidaste tu contraseña?").
    if (!user) {
      const existing = (await findUsersByEmail(email))[0];
      if (existing) {
        const takeOver = !existing.isVerified;
        if (takeOver) await invalidateRefreshTokens(existing.id);
        user = await prisma.user.update({
          where: { id: existing.id },
          data: {
            googleSub: identity.sub,
            ...(takeOver ? { isVerified: true, verificationToken: null, password: await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10) } : {}),
          },
          include: withCounts,
        });
        logger.info('Google account linked to existing user', { userId: user.id, wasUnverified: takeOver });
      }
    }

    // 3) Cuenta nueva: como en el registro con correo, hace falta la fecha de nacimiento (edad mínima y protección de
    //    menores). Si no viene, se pide y no se crea nada todavía.
    if (!user) {
      const { birthDate, gender } = req.body;
      if (!birthDate) return res.json({ needsProfile: true, name: googleDisplayName(identity.name, email), email });
      const birthError = birthDateError(birthDate);
      if (birthError) return res.status(400).json({ error: birthError, code: 'birthDate' });
      user = await prisma.user.create({
        data: {
          email,
          // Sin contraseña utilizable: se entra con Google (o se crea una con "¿Olvidaste tu contraseña?")
          password: await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10),
          name: googleDisplayName(identity.name, email),
          gender: gender || 'other',
          birthDate: new Date(birthDate),
          isProfilePublic: !isMinorDate(birthDate),
          isVerified: true,
          googleSub: identity.sub,
        },
        include: withCounts,
      });
      isNewUser = true;
      logger.info('User registered with Google', { userId: user.id });
    }

    if (user.suspendedAt) {
      logger.warn('Google login blocked: account suspended', { userId: user.id });
      return res.status(403).json({ error: SUSPENDED_MESSAGE, code: 'ACCOUNT_SUSPENDED' });
    }

    const { accessToken, refreshToken } = await issueTokenPair(user.id, res);
    const { password: _, _count, verificationToken: _vt, resetToken: _rt, resetTokenExpiry: _rte, googleSub: _gs, ...safe } = user;
    logger.info('User logged in with Google', { userId: user.id });
    res.status(isNewUser ? 201 : 200).json({
      user: { ...safe, followersCount: _count.followers, followingCount: _count.following, ...(await accountFlags(prisma, user)) },
      token: accessToken,
      refreshToken,
      requiresVerification: false,
      isNewUser,
    });
  } catch (error: any) {
    logger.error('Google login error', { error: error?.message });
    res.status(500).json({ error: 'Error interno al entrar con Google' });
  }
});

app.post('/api/auth/resend-verification', authLimiter, validate(resendVerificationSchema), async (req: Request, res: Response) => {
  try {
    const { email } = req.body;
    const normalizedEmail = normalizeEmail(email);

    const user = (await findUsersByEmail(normalizedEmail))[0];

    // Respuesta genérica: no revela si el email existe o ya está verificado
    if (!user || user.isVerified) return res.json({ success: true });

    if (!transporter) {
      logger.error('Resend verification blocked: SMTP not configured', { userId: user.id, email: user.email });
      return res.status(503).json({ error: 'SMTP not configured' });
    }

    const verificationToken = crypto.randomBytes(32).toString('hex');
    await prisma.user.update({
      where: { id: user.id },
      data: { verificationToken }
    });

    const verifyUrl = `${getEmailFriendlyUrl('/auth?verifyToken=' + verificationToken)}`;
    await sendMailWithRetry({
      to: user.email,
      subject: 'Confirma tu correo - Estilo Vivo',
      text: `Hola, ${user.name}. Confirma tu correo: ${verifyUrl}`,
      html: renderEmail({
        preheader: 'Un toque y tu cuenta queda lista',
        eyebrow: 'Confirma tu correo',
        headline: `Casi está, *${user.name}*`,
        intro: 'Confirma tu dirección de correo para activar todo: crear looks, compartirlos, chatear y participar en los retos.',
        cta: { label: 'Confirmar mi correo', url: verifyUrl },
        note: 'El enlace caduca en 24 horas.',
        fallbackUrl: verifyUrl,
        reason: REASON_ACCOUNT,
        baseUrl: emailBaseUrl(),
      })
    });

    res.json({ success: true });
  } catch (error) {
    logger.error('Resend verification error', { error });
    res.status(500).json({ error: 'Error resending verification email' });
  }
});

app.post('/api/auth/logout', async (req: Request, res: Response) => {
  // Try to invalidate refresh token if user is authenticated
  try {
    let token = req.cookies?.auth_token;
    if (!token) {
      const authHeader = req.headers['authorization'];
      token = authHeader && authHeader.split(' ')[1];
    }
    if (token) {
      const decoded = jwt.verify(token, JWT_SECRET!) as any;
      if (decoded?.userId) {
        await invalidateRefreshTokens(decoded.userId);
      }
    }
  } catch {}
  res.clearCookie('auth_token');
  res.json({ success: true });
});

// ============= PUSH (FCM) =============
// La app registra el token del dispositivo tras iniciar sesión (y cuando FCM lo renueva) y lo anula al cerrar sesión.
const pushTokenSchema = z.object({
  token: z.string().refine(isValidPushToken, 'Token no válido'),
  platform: z.enum(['android']).optional(),
});

app.post('/api/push/register', authenticateToken, validate(pushTokenSchema), async (req: any, res: Response) => {
  try {
    await registerPushToken(prisma, req.user.userId, req.body.token, req.body.platform || 'android');
    res.json({ success: true, enabled: isPushEnabled() });
  } catch (error: any) {
    logger.error('Error registering push token', { error: error?.message });
    res.status(500).json({ error: 'No se pudo registrar el dispositivo' });
  }
});

app.delete('/api/push/register', authenticateToken, validate(pushTokenSchema), async (req: any, res: Response) => {
  try {
    const removed = await unregisterPushToken(prisma, req.user.userId, req.body.token);
    res.json({ success: true, removed });
  } catch (error: any) {
    logger.error('Error unregistering push token', { error: error?.message });
    res.status(500).json({ error: 'No se pudo anular el registro del dispositivo' });
  }
});

app.post('/api/auth/refresh', validate(refreshSchema), async (req: Request, res: Response) => {
  try {
    const { refreshToken } = req.body;
    if (!refreshToken) {
      return res.status(400).json({ error: 'Refresh token required' });
    }

    const storedToken = await prisma.refreshToken.findUnique({
      where: { token: refreshToken },
      include: { user: true }
    });

    if (!storedToken) {
      return res.status(401).json({ error: 'Invalid refresh token' });
    }

    if (storedToken.expiresAt < new Date()) {
      await prisma.refreshToken.delete({ where: { id: storedToken.id } });
      return res.status(401).json({ error: 'Refresh token expired' });
    }

    if (storedToken.user.suspendedAt) {
      await prisma.refreshToken.deleteMany({ where: { userId: storedToken.userId } });
      return res.status(401).json({ error: SUSPENDED_MESSAGE, code: 'ACCOUNT_SUSPENDED' });
    }

    // Rotate: delete old refresh token and issue new pair
    await prisma.refreshToken.delete({ where: { id: storedToken.id } });
    const { accessToken, refreshToken: newRefreshToken } = await issueTokenPair(storedToken.userId, res);

    const { password: _, verificationToken: _vt, resetToken: _rt, resetTokenExpiry: _rte, googleSub: _gs, ...safe } = storedToken.user;
    res.json({
      token: accessToken,
      refreshToken: newRefreshToken,
      user: { ...safe, ...(await accountFlags(prisma, storedToken.user)) }
    });
  } catch (error: any) {
    logger.error('Refresh token error', { error: error.message });
    res.status(500).json({ error: 'Error refreshing token' });
  }
});

// ============= ACCOUNT MANAGEMENT =============

app.post('/api/auth/change-password', authenticateToken, validate(changePasswordSchema), async (req: any, res: Response) => {
  try {
    const userId = req.user.userId;
    const { currentPassword, newPassword } = req.body;

    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) return res.status(404).json({ error: 'User not found' });

    const isMatch = await bcrypt.compare(currentPassword, user.password);
    if (!isMatch) return res.status(400).json({ error: 'invalidCurrentPassword' });

    if (currentPassword === newPassword) return res.status(400).json({ error: 'samePassword' });

    const hashedPassword = await bcrypt.hash(newPassword, 10);
    await prisma.user.update({
      where: { id: userId },
      data: { password: hashedPassword }
    });

    // Cierra el resto de sesiones y entrega un par nuevo a la sesión actual
    await invalidateRefreshTokens(userId);
    const { accessToken, refreshToken } = await issueTokenPair(userId, res);
    res.json({ success: true, token: accessToken, refreshToken });
  } catch (error) {
    res.status(500).json({ error: 'Error changing password' });
  }
});

app.post('/api/auth/test-email', authenticateToken, validate(testEmailSchema), async (req: any, res: Response) => {
  if (!(await isAdminUser(req.user.userId))) return res.status(403).json({ error: 'Admin only' });
  if (!transporter) return res.status(503).json({ error: 'SMTP not configured. Set SMTP_HOST, SMTP_USER, SMTP_PASS.' });
  try {
    await transporter.verify();
    const info = await transporter.sendMail({
      to: req.body.email || process.env.SMTP_USER,
      subject: 'Test Email - Estilo Vivo',
      text: 'Si recibes este correo, la configuración SMTP funciona correctamente.',
    });
    logger.info('Test email sent', { messageId: info.messageId, response: info.response });
    res.json({ success: true, messageId: info.messageId });
  } catch (err: any) {
    logger.error('Test email failed', { error: String(err) });
    res.status(500).json({ error: `SMTP Error: ${err.message || err.code || 'Unknown'}` });
  }
});

app.post('/api/auth/forgot-password', authLimiter, validate(forgotPasswordSchema), async (req: Request, res: Response) => {
  try {
    const { email } = req.body;
    const user = (await findUsersByEmail(email))[0];

    if (!user) {
      // Don't reveal if user exists for security, just send success
      return res.json({ success: true, message: 'recoveryEmailSent' });
    }

    const token = crypto.randomBytes(32).toString('hex');
    const expiry = new Date(Date.now() + 3600000); // 1 hour

    await prisma.user.update({
      where: { id: user.id },
      data: {
        resetToken: token,
        resetTokenExpiry: expiry
      }
    });

    const resetUrl = `${getEmailFriendlyUrl('/api/reset-password/' + token)}`;

    if (!transporter) {
      logger.error('Forgot password blocked: SMTP not configured', { userId: user.id, email: user.email });
      return res.status(503).json({ error: 'SMTP not configured' });
    }

    await sendMailWithRetry({
      to: user.email,
      subject: 'Restablece tu contraseña - Estilo Vivo',
      text: `Hola, ${user.name}. Para crear una contraseña nueva entra aquí (caduca en 1 hora): ${resetUrl}`,
      html: renderEmail({
        preheader: 'El enlace caduca en 1 hora',
        eyebrow: 'Seguridad',
        headline: 'Crea una *contraseña* nueva',
        intro: `Hola, ${user.name}. Hemos recibido una solicitud para cambiar la contraseña de tu cuenta. Si no has sido tú, ignora este correo: tu contraseña sigue igual.`,
        cta: { label: 'Cambiar contraseña', url: resetUrl },
        note: 'Por seguridad, el enlace caduca en 1 hora y solo se puede usar una vez.',
        fallbackUrl: resetUrl,
        reason: REASON_ACCOUNT,
        baseUrl: emailBaseUrl(),
      })
    });

    res.json({ success: true, message: 'recoveryEmailSent' });
  } catch (error) {
    logger.error('Forgot password error', { error });
    res.status(500).json({ error: 'Error processing request' });
  }
});

app.post('/api/auth/reset-password', authLimiter, validate(resetPasswordSchema), async (req: Request, res: Response) => {
  try {
    const { token, newPassword } = req.body;
    const user = await prisma.user.findFirst({
      where: {
        resetToken: token,
        resetTokenExpiry: { gt: new Date() }
      }
    });

    if (!user) return res.status(400).json({ error: 'Invalid or expired token' });

    const hashedPassword = await bcrypt.hash(newPassword, 10);
    await prisma.user.update({
      where: { id: user.id },
      data: {
        password: hashedPassword,
        resetToken: null,
        resetTokenExpiry: null
      }
    });
    await invalidateRefreshTokens(user.id);

    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Error resetting password' });
  }
});

// Root-level recovery routes
const handleResetTokenRedirect = async (req: Request, res: Response) => {
  try {
    const { token } = req.params;
    const user = await prisma.user.findFirst({
      where: {
        resetToken: token,
        resetTokenExpiry: { gt: new Date() }
      }
    });

    if (!user) {
      logger.warn('GET /reset-password/:token: Invalid or expired token attempt');
      return res.redirect(`${getFrontendUrl()}/auth?error=invalid_token`);
    }

    logger.info('GET /reset-password/:token: Valid token redirection', { userId: user.id });
    res.redirect(`${getFrontendUrl()}/auth?token=${encodeURIComponent(token)}&type=reset`);
  } catch (error) {
    logger.error('Error in GET /reset-password/:token', { error });
    res.redirect(`${getFrontendUrl()}/auth?error=server_error`);
  }
};

app.get('/reset-password/:token', handleResetTokenRedirect);
app.get('/api/reset-password/:token', handleResetTokenRedirect);

app.post('/reset-password', authLimiter, async (req: Request, res: Response) => {
  try {
    const { token, newPassword, password } = req.body;
    const actualNewPassword = newPassword || password;

    if (!token) {
      return res.status(400).json({ error: 'Token requerido' });
    }
    if (!actualNewPassword || actualNewPassword.length < 8) {
      return res.status(400).json({ error: 'Contraseña debe tener al menos 8 caracteres' });
    }

    const user = await prisma.user.findFirst({
      where: {
        resetToken: token,
        resetTokenExpiry: { gt: new Date() }
      }
    });

    if (!user) {
      return res.status(400).json({ error: 'Invalid or expired token' });
    }

    const hashedPassword = await bcrypt.hash(actualNewPassword, 10);
    await prisma.user.update({
      where: { id: user.id },
      data: {
        password: hashedPassword,
        resetToken: null,
        resetTokenExpiry: null
      }
    });
    await invalidateRefreshTokens(user.id);

    logger.info('POST /reset-password: Password reset successfully', { userId: user.id });
    res.json({ success: true });
  } catch (error) {
    logger.error('Error resetting password on root endpoint', { error });
    res.status(500).json({ error: 'Error resetting password' });
  }
});

app.post('/api/auth/verify-email', authLimiter, validate(verifyEmailSchema), async (req: Request, res: Response) => {
  try {
    const { token } = req.body;
    const user = await prisma.user.findFirst({
      where: { verificationToken: token }
    });

    if (!user) return res.status(400).json({ error: 'Invalid or expired verification token' });

    await prisma.user.update({
      where: { id: user.id },
      data: {
        isVerified: true,
        verificationToken: null
      }
    });

    logger.info('Email verified successfully', { userId: user.id });
    res.json({ success: true });
  } catch (error) {
    logger.error('Email verification error', { error });
    res.status(500).json({ error: 'Error verifying email' });
  }
});

app.delete('/api/auth/profile', authenticateToken, async (req: any, res: Response) => {
  try {
    const userId = req.user.userId;

    // Invalidate all refresh tokens before deleting
    await invalidateRefreshTokens(userId);

    // Recoge las imágenes del usuario para borrarlas del disco (RGPD)
    const [productImages, lookImages, owner, submissions, stories, messages, tryonThumbs] = await Promise.all([
      prisma.productImage.findMany({ where: { product: { userId } }, select: { filename: true } }),
      prisma.lookImage.findMany({ where: { look: { userId } }, select: { filename: true } }),
      prisma.user.findUnique({ where: { id: userId }, select: { avatar: true, fullBodyAvatar: true } }),
      prisma.challengeSubmission.findMany({ where: { userId }, select: { imageUrl: true } }),
      prisma.story.findMany({ where: { userId }, select: { imageUrl: true } }),
      prisma.message.findMany({ where: { senderId: userId, imageUrl: { not: null } }, select: { imageUrl: true } }),
      prisma.tryonPreset.findMany({ where: { userId }, select: { thumbnail: true } }),
    ]);

    // Cascading deletes in Prisma will handle products, looks, etc.
    await prisma.user.delete({
      where: { id: userId }
    });

    for (const img of [...productImages, ...lookImages]) unlinkImageVariants(img.filename);
    // Conversaciones que se quedan sin participantes (huérfanas) se eliminan; las de otros usuarios se conservan
    await prisma.conversation.deleteMany({ where: { participants: { none: {} } } });
    for (const url of [owner?.avatar, owner?.fullBodyAvatar, ...tryonThumbs.map(t => t.thumbnail), ...submissions.map(s => s.imageUrl), ...stories.map(s => s.imageUrl), ...messages.map(m => m.imageUrl)]) {
      const p = uploadUrlToPath(url);
      if (p) safeUnlink(p);
    }
    res.clearCookie('auth_token');
    logger.info('User deleted account successfully', { userId });
    res.json({ success: true });
  } catch (error) {
    logger.error('Account deletion error', { error });
    res.status(500).json({ error: 'Error deleting account' });
  }
});


app.get('/api/auth/me', authenticateToken, async (req: any, res: Response) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.user.userId },
      include: { _count: { select: { followers: true, following: true, products: true, looks: true } } }
    });
    if (!user) return res.status(404).json({ error: 'User not found' });
    touchLastLogin(user.id);
    const { password: _, _count, verificationToken: _vt, resetToken: _rt, resetTokenExpiry: _rte, googleSub: _gs, ...safe } = user;
    res.json({
      ...safe,
      followersCount: _count.followers,
      followingCount: _count.following,
      garmentCount: _count.products,
      lookCount: _count.looks,
      ...(await accountFlags(prisma, user)),
      isAdmin: await isAdminUser(user.id),
      sellerDeclared: !!user.sellerDeclaredAt,
    });
  } catch (error) {
    logger.error('Error occurred', { error });
    res.status(500).json({ error: 'Error fetching user' });
  }
});

app.put('/api/auth/profile', authenticateToken, upload.fields([{ name: 'avatar', maxCount: 1 }, { name: 'fullBodyAvatar', maxCount: 1 }]), rejectExplicitImages, validate(updateProfileSchema), async (req: any, res: Response) => {
  try {
    const { name, bio, mood, cycleTracking, musicSync, emailNotifications, emailChat, emailFollows, emailWashing, emailChallenges, gender, birthDate, themePreset, customColor, fontSize, highContrast, isProfilePublic, locationName, darkModeSetting, language, dialect, styleColors, styleStyles, styleOccasions, styleFabrics } = req.body;
    const files = req.files as { [fieldname: string]: Express.Multer.File[] } | undefined;
    const avatarFile = files?.['avatar']?.[0];
    const fullBodyFile = files?.['fullBodyAvatar']?.[0];

    const updateData: any = {};
    if (name !== undefined) updateData.name = name;
    if (bio !== undefined) updateData.bio = bio;
    if (mood !== undefined) updateData.mood = mood;
    if (themePreset !== undefined) updateData.themePreset = themePreset;
    if (customColor !== undefined) updateData.customColor = customColor;
    if (cycleTracking !== undefined) updateData.cycleTracking = cycleTracking === 'true' || cycleTracking === true;
    if (musicSync !== undefined) updateData.musicSync = musicSync === 'true' || musicSync === true;
    if (emailNotifications !== undefined) updateData.emailNotifications = emailNotifications === 'true' || emailNotifications === true;
    if (emailChat !== undefined) updateData.emailChat = emailChat === 'true' || emailChat === true;
    if (emailFollows !== undefined) updateData.emailFollows = emailFollows === 'true' || emailFollows === true;
    if (emailWashing !== undefined) updateData.emailWashing = emailWashing === 'true' || emailWashing === true;
    if (emailChallenges !== undefined) updateData.emailChallenges = emailChallenges === 'true' || emailChallenges === true;
    if (gender !== undefined) updateData.gender = gender;
    if (birthDate !== undefined && birthDate) {
      const current = await prisma.user.findUnique({ where: { id: req.user.userId }, select: { birthDate: true } });
      if (!current?.birthDate) {
        const birthError = birthDateError(birthDate);
        if (birthError) return res.status(400).json({ error: birthError, code: 'birthDate' });
        updateData.birthDate = new Date(birthDate);
        if (isMinorDate(birthDate)) updateData.isProfilePublic = false;
      } else if (new Date(birthDate).toISOString().slice(0, 10) !== current.birthDate.toISOString().slice(0, 10)) {
        return res.status(400).json({ error: 'La fecha de nacimiento no se puede cambiar. Si es incorrecta, escríbenos.', code: 'birthDateLocked' });
      }
    }
    if (fontSize !== undefined) updateData.fontSize = fontSize;
    if (highContrast !== undefined) updateData.highContrast = highContrast === 'true' || highContrast === true;
    if (isProfilePublic !== undefined) updateData.isProfilePublic = isProfilePublic === 'true' || isProfilePublic === true;
    if (locationName !== undefined) updateData.locationName = locationName;
    if (darkModeSetting !== undefined) updateData.darkModeSetting = darkModeSetting;
    if (language !== undefined) updateData.language = language;
    if (dialect !== undefined) updateData.dialect = dialect;
    if (styleColors !== undefined) updateData.styleColors = styleColors;
    if (styleStyles !== undefined) updateData.styleStyles = styleStyles;
    if (styleOccasions !== undefined) updateData.styleOccasions = styleOccasions;
    if (styleFabrics !== undefined) updateData.styleFabrics = styleFabrics;
    const previous = await prisma.user.findUnique({ where: { id: req.user.userId }, select: { avatar: true, fullBodyAvatar: true } });
    if (avatarFile) {
      const stored = await reencodeSingleImage(avatarFile);
      if (!stored) return res.status(400).json({ error: 'No se pudo procesar la foto de perfil' });
      updateData.avatar = `/api/uploads/${stored}`;
    }
    if (fullBodyFile) {
      const stored = await reencodeSingleImage(fullBodyFile);
      if (!stored) return res.status(400).json({ error: 'No se pudo procesar la foto de cuerpo entero' });
      updateData.fullBodyAvatar = `/api/uploads/${stored}`;
    }

    const user = await prisma.user.update({
      where: { id: req.user.userId },
      data: updateData,
      include: { _count: { select: { followers: true, following: true } } }
    });
    // Borra las imágenes anteriores reemplazadas
    if (updateData.avatar && isOwnUploadUrl(previous?.avatar)) safeUnlink(path.join(UPLOADS_DIR, path.basename(previous!.avatar!)));
    if (updateData.fullBodyAvatar && isOwnUploadUrl(previous?.fullBodyAvatar)) safeUnlink(path.join(UPLOADS_DIR, path.basename(previous!.fullBodyAvatar!)));
    const { password: _, _count, verificationToken: _vt, resetToken: _rt, resetTokenExpiry: _rte, googleSub: _gs, ...safe } = user;
    res.json({ ...safe, followersCount: _count.followers, followingCount: _count.following, ...(await accountFlags(prisma, user)) });
  } catch (error) {
    logger.error('Error occurred', { error });
    res.status(500).json({ error: 'Error updating profile' });
  }
});

app.put('/api/auth/preferences', authenticateToken, async (req: any, res: Response) => {
  try {
    const booleanKeys = ['cycleTracking', 'musicSync', 'emailNotifications', 'emailChat', 'emailFollows', 'emailWashing', 'emailChallenges', 'isProfilePublic', 'highContrast', 'hideFromTrends'];
    const stringKeys = ['themePreset', 'customColor', 'styleColors', 'styleStyles', 'styleOccasions', 'styleFabrics', 'locationName', 'darkModeSetting', 'fontSize', 'language', 'dialect'];
    const updateData: any = {};
    for (const key of booleanKeys) {
      const val = req.body[key];
      if (val === undefined) continue;
      if (typeof val === 'boolean') updateData[key] = val;
      else if (val === 'true' || val === '1') updateData[key] = true;
      else if (val === 'false' || val === '0') updateData[key] = false;
      else return res.status(400).json({ error: `Invalid value for ${key}` });
    }
    for (const key of stringKeys) {
      const val = req.body[key];
      if (val === undefined) continue;
      if (val === null) { updateData[key] = null; continue; }
      const str = Array.isArray(val) ? JSON.stringify(val) : typeof val === 'string' ? val : null;
      if (str === null || str.length > 2000) return res.status(400).json({ error: `Invalid value for ${key}` });
      updateData[key] = str;
    }
    if (Object.keys(updateData).length === 0) {
      return res.status(400).json({ error: 'No valid preferences provided' });
    }
    const user = await prisma.user.update({
      where: { id: req.user.userId },
      data: updateData,
    });
    const { password: _, verificationToken: _vt, resetToken: _rt, resetTokenExpiry: _rte, googleSub: _gs, ...safe } = user;
    res.json({ ...safe, ...(await accountFlags(prisma, user)) });
  } catch (error) {
    logger.error('Error occurred', { error });
    res.status(500).json({ error: 'Error updating preferences' });
  }
});

// ============= PRODUCTOS =============

app.get('/api/products', authenticateToken, async (req: any, res: Response) => {
  try {
    const { cursor, limit = '20' } = req.query;
    const pageSize = Math.max(1, Math.min(100, parseInt(limit as string) || 20));
    const take = pageSize + 1;

    const products = await prisma.product.findMany({
      where: { userId: req.user.userId },
      include: { images: true, user: { select: { id: true, name: true, avatar: true } } },
      orderBy: { createdAt: 'desc' },
      take,
      ...(cursor ? { cursor: { id: cursor as string }, skip: 1 } : {}),
    });

    const hasMore = products.length > pageSize;
    const items = hasMore ? products.slice(0, -1) : products;
    const nextCursor = hasMore ? items[items.length - 1]?.id : null;

    res.json({ items, nextCursor, hasMore });
  } catch (error: any) {
    logger.error('Error fetching products', {
      error: error.message,
      stack: error.stack,
      userId: req.user.userId
    });
    res.status(500).json({ error: 'Error fetching products' });
  }
});

app.get('/api/products/shop', authenticateToken, async (req: any, res: Response) => {
  try {
    const { search, category } = req.query;
    const shopBlocked = await getBlockedIds(req.user.userId);
    const where: any = { forSale: true, userId: { notIn: [req.user.userId, ...shopBlocked] } };
    if (search) {
      where.OR = [
        { name: { contains: search as string } },
        { brand: { contains: search as string } },
        { category: { contains: search as string } },
      ];
    }
    if (category && category !== 'all') where.category = category as string;

    const products = await prisma.product.findMany({
      where,
      include: { images: true, user: { select: { id: true, name: true, avatar: true } } },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
    res.json(products);
  } catch (error) {
    logger.error('Error occurred', { error });
    res.status(500).json({ error: 'Error fetching shop products' });
  }
});

/** Motivo por el que no se puede poner a la venta (o null si se puede). Durante la beta no hay límite de anuncios. */
const saleBlocked = async (userId: string, price: unknown): Promise<{ status: number; body: Record<string, string> } | null> => {
  const market = await marketplaceStatus(prisma, userId);
  if (!market.allowed) return { status: 403, body: { error: MARKETPLACE_ERRORS[market.reason!], code: market.reason! } };
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { sellerDeclaredAt: true } });
  if (!u?.sellerDeclaredAt) return { status: 403, body: { ...SELLER_DECLARATION_REQUIRED } };
  if (salePrice(price) === null) return { status: 400, body: { error: PRICE_ERROR, code: 'INVALID_PRICE' } };
  return null;
};

// Declaración única de quien vende: "vendo como particular, no como profesional" (ver marketplace.ts)
app.post('/api/marketplace/seller-declaration', authenticateToken, async (req: any, res: Response) => {
  try {
    if (req.body?.particular !== true) return res.status(400).json({ error: 'Debes confirmar que vendes como particular' });
    const u = await prisma.user.update({ where: { id: req.user.userId }, data: { sellerDeclaredAt: new Date() }, select: { sellerDeclaredAt: true } });
    res.json({ ok: true, sellerDeclaredAt: u.sellerDeclaredAt });
  } catch (error) {
    logger.error('Error al guardar la declaración de vendedor', { error });
    res.status(500).json({ error: 'No se pudo guardar' });
  }
});

app.post('/api/products', authenticateToken, upload.array('images', 5), rejectExplicitImages, validate(productSchema), async (req: any, res: Response) => {
  try {
    const { name, category, color, season, brand, size, condition, description, price, forSale, isWashing } = req.body;
    const files = req.files as Express.Multer.File[] | undefined;

    // Poner a la venta: permiso (menores), declaración de particular y precio válido (ver marketplace.ts)
    if (forSale === true || forSale === 'true') {
      const blocked = await saleBlocked(req.user.userId, price);
      if (blocked) { cleanupUploadedFiles(req); return res.status(blocked.status).json(blocked.body); }
    }

    const processedImages = await processUploadedImages(files, true);
    if (files && files.length > 0 && processedImages.length === 0) {
      return res.status(400).json({ error: 'No se pudo procesar la imagen. Prueba con otra foto (JPG, PNG o WEBP).' });
    }

    const parsedPrice = price !== undefined && price !== null && price !== '' ? parseFloat(price) : null;
    if (parsedPrice !== null && (isNaN(parsedPrice) || parsedPrice < 0 || parsedPrice > 100000)) {
      return res.status(400).json({ error: 'Precio inválido' });
    }

    const product = await prisma.product.create({
      data: {
        name: name || category || 'Sin nombre',
        category: category || 'top',
        color: color || null,
        season: season || 'all',
        brand: brand || null,
        size: size || null,
        condition: condition || 'new',
        description: description || null,
        price: parsedPrice,
        forSale: forSale === 'true' || forSale === true,
        isWashing: isWashing === 'true' || isWashing === true,
        userId: req.user.userId,
        images: {
          create: processedImages.map(img => ({
            filename: img.filename,
            url: img.url
          })),
        },
      },
      include: { images: true, user: { select: { id: true, name: true, avatar: true } } },
    });

    logger.info('Product created', { productId: product.id, userId: req.user.userId });
    res.status(201).json(product);
    // Fire-and-forget: award XP for uploading a garment
    awardPoints(prisma, req.user.userId, 'garment').catch(e => logger.warn('awardPoints failed', { e }));
  } catch (error) {
    logger.error('Error occurred', { error });
    res.status(500).json({ error: 'Error creating product' });
  }
});

app.put('/api/products/:id', authenticateToken, upload.array('images', 5), rejectExplicitImages, validate(productSchema), async (req: any, res: Response) => {
  try {
    const { id } = req.params;
    const { name, category, color, season, brand, size, condition, description, price, forSale, usageCount, isWashing } = req.body;
    const files = req.files as Express.Multer.File[] | undefined;

    const existing = await prisma.product.findUnique({ where: { id } });
    if (!existing || existing.userId !== req.user.userId) return res.status(403).json({ error: 'Not authorized' });

    // Poner a la venta (o cambiar el precio de algo en venta): mismas reglas que al crear
    const willBeForSale = forSale === undefined ? existing.forSale : (forSale === true || forSale === 'true');
    if (willBeForSale && (!existing.forSale || price !== undefined)) {
      const blocked = await saleBlocked(req.user.userId, price !== undefined ? price : existing.price);
      if (blocked) { cleanupUploadedFiles(req); return res.status(blocked.status).json(blocked.body); }
    }

    const updateData: any = {};
    if (name !== undefined) updateData.name = name;
    if (category !== undefined) updateData.category = category;
    if (color !== undefined) updateData.color = color;
    if (season !== undefined) updateData.season = season;
    if (brand !== undefined) updateData.brand = brand;
    if (size !== undefined) updateData.size = size;
    if (condition !== undefined) updateData.condition = condition;
    if (description !== undefined) updateData.description = description;
    if (price !== undefined) {
      const parsedPrice = price === null || price === '' ? null : parseFloat(price);
      if (parsedPrice !== null && (isNaN(parsedPrice) || parsedPrice < 0 || parsedPrice > 100000)) {
        return res.status(400).json({ error: 'Precio inválido' });
      }
      updateData.price = parsedPrice;
    }
    if (forSale !== undefined) updateData.forSale = forSale === 'true' || forSale === true;
    if (isWashing !== undefined) updateData.isWashing = isWashing === 'true' || isWashing === true;
    if (usageCount !== undefined) {
      const parsedUsage = parseInt(usageCount);
      if (!isNaN(parsedUsage) && parsedUsage >= 0) updateData.usageCount = parsedUsage;
    }

    const processedImages = await processUploadedImages(files, true);

    // Delete old images when new ones are uploaded (replace, not append)
    if (processedImages.length > 0) {
      const oldImages = await prisma.productImage.findMany({ where: { productId: id } });
      for (const img of oldImages) unlinkImageVariants(img.filename);
      await prisma.productImage.deleteMany({ where: { productId: id } });
    }

    const product = await prisma.product.update({
      where: { id },
      data: {
        ...updateData,
        ...(processedImages.length > 0 ? {
          images: { create: processedImages.map((img) => ({ filename: img.filename, url: img.url })) }
        } : {}),
      },
      include: { images: true, user: { select: { id: true, name: true, avatar: true } } },
    });

    if (existing.isWashing !== updateData.isWashing && updateData.isWashing === true) {
      const notification = await prisma.notification.create({
        data: {
          type: 'WASHING',
          content: `La prenda "${product.name}" está ahora en la lavadora`,
          userId: req.user.userId
        }
      });
      io.to(`user_${req.user.userId}`).emit('notification', notification);
      void sendPushForNotification(prisma, notification);
      // Sin correo: quien mete la prenda en la lavadora ya lo sabe (solo aviso dentro de la app)
    }

    res.json(product);
  } catch (error) {
    logger.error('Error occurred', { error });
    res.status(500).json({ error: 'Error updating product' });
  }
});

app.delete('/api/products/:id', authenticateToken, async (req: any, res: Response) => {
  try {
    const { id } = req.params;
    const existing = await prisma.product.findUnique({ where: { id }, include: { images: true } });
    if (!existing || existing.userId !== req.user.userId) return res.status(403).json({ error: 'Not authorized' });

    await prisma.product.delete({ where: { id } });
    for (const img of existing.images) unlinkImageVariants(img.filename);
    res.json({ success: true });
  } catch (error) {
    logger.error('Error occurred', { error });
    res.status(500).json({ error: 'Error deleting product' });
  }
});

app.post('/api/products/:id/wear', authenticateToken, async (req: any, res: Response) => {
  try {
    const existing = await prisma.product.findUnique({ where: { id: req.params.id } });
    if (!existing || existing.userId !== req.user.userId) return res.status(403).json({ error: 'Not authorized' });
    const product = await prisma.product.update({
      where: { id: req.params.id },
      data: { usageCount: { increment: 1 }, lastWorn: new Date() },
      include: { images: true }
    });
    res.json(product);
  } catch (error) {
    logger.error('Error occurred', { error });
    res.status(500).json({ error: 'Error updating wear count' });
  }
});

// ============= LOOKS =============

app.get('/api/looks', authenticateToken, async (req: any, res: Response) => {
  try {
    const { cursor, limit = '20' } = req.query;
    const pageSize = Math.max(1, Math.min(100, parseInt(limit as string) || 20));
    const take = pageSize + 1;

    const looks = await prisma.look.findMany({
      where: { userId: req.user.userId },
      include: {
        images: true,
        user: { select: { id: true, name: true, avatar: true } },
        products: { include: { images: true } },
        _count: { select: { likes: true, comments: true } }
      },
      orderBy: { createdAt: 'desc' },
      take,
      ...(cursor ? { cursor: { id: cursor as string }, skip: 1 } : {}),
    });

    const hasMore = looks.length > pageSize;
    const items = hasMore ? looks.slice(0, -1) : looks;

    const likedIds = new Set((await prisma.like.findMany({
      where: { userId: req.user.userId, lookId: { in: items.map(l => l.id) } },
      select: { lookId: true }
    })).map(l => l.lookId));

    const looksWithMeta = items.map(l => ({
      ...l, likesCount: l._count.likes, commentsCount: l._count.comments, isLiked: likedIds.has(l.id)
    }));

    const nextCursor = hasMore ? items[items.length - 1]?.id : null;

    res.json({ items: looksWithMeta, nextCursor, hasMore });
  } catch (error) {
    logger.error('Error occurred', { error });
    res.status(500).json({ error: 'Error fetching looks' });
  }
});

app.get('/api/looks/feed', optionalAuth, async (req: any, res: Response) => {
  try {
    const { cursor, limit = '20' } = req.query;
    const pageSize = Math.max(1, Math.min(100, parseInt(limit as string) || 20));
    const take = pageSize + 1;

    const feedBlocked = await getBlockedIds(req.user?.userId);
    const looks = await prisma.look.findMany({
      where: { isPublic: true, products: { none: { forSale: true } }, ...notBlocked(feedBlocked) },
      include: {
        images: true,
        user: { select: { id: true, name: true, avatar: true } },
        products: { include: { images: true } },
        _count: { select: { likes: true, comments: true } }
      },
      orderBy: { createdAt: 'desc' },
      take,
      ...(cursor ? { cursor: { id: cursor as string }, skip: 1 } : {}),
    });

    const hasMore = looks.length > pageSize;
    const items = hasMore ? looks.slice(0, -1) : looks;
    const lookIds = items.map(l => l.id);

    // Only fetch user-specific data if user is authenticated
    let likedIds = new Set<string>();
    let favIds = new Set<string>();

    if (req.user?.userId) {
      const likedLooks = await prisma.like.findMany({
        where: { userId: req.user.userId, lookId: { in: lookIds } },
        select: { lookId: true }
      });
      likedIds = new Set(likedLooks.map(l => l.lookId));

      const favLooks = await prisma.favorite.findMany({
        where: { userId: req.user.userId, lookId: { in: lookIds } },
        select: { lookId: true }
      });
      favIds = new Set(favLooks.map(f => f.lookId));
    }

    const looksWithMeta = items.map(l => ({
      ...l, likesCount: l._count.likes, commentsCount: l._count.comments,
      isLiked: likedIds.has(l.id), isFavorited: favIds.has(l.id)
    }));

    const nextCursor = hasMore ? items[items.length - 1]?.id : null;

    res.json({ items: looksWithMeta, nextCursor, hasMore });
  } catch (error) {
    logger.error('Error occurred', { error });
    res.status(500).json({ error: 'Error fetching feed' });
  }
});

app.post('/api/looks', authenticateToken, upload.array('images', 10), rejectExplicitImages, validate(lookSchema), async (req: any, res: Response) => {
  try {
    const { title, productIds, isPublic, mood, tags } = req.body;
    const files = req.files as Express.Multer.File[] | undefined;
    const rawIds = parseJsonArray(productIds);
    if (!rawIds) {
      (files || []).forEach(file => safeUnlink(file.path));
      return res.status(400).json({ error: 'Invalid productIds' });
    }
    const parsedTags = parseJsonArray(tags);
    if (!parsedTags) {
      (files || []).forEach(file => safeUnlink(file.path));
      return res.status(400).json({ error: 'Invalid tags' });
    }
    // Sólo se pueden vincular prendas propias
    const parsedIds = await ownProductIds(rawIds, req.user.userId);

    const processedImages = await processUploadedImages(files);

    const look = await prisma.look.create({
      data: {
        title,
        userId: req.user.userId,
        isPublic: isPublic === 'true' || isPublic === true,
        mood: mood || null,
        tags: parsedTags.length > 0 ? JSON.stringify(parsedTags.filter(t => typeof t === 'string').slice(0, 20)) : null,
        products: { connect: parsedIds.map((id: string) => ({ id })) },
        images: {
          create: processedImages.map(img => ({
            filename: img.filename,
            url: img.url
          }))
        },
      },
      include: {
        images: true, products: { include: { images: true } },
        user: { select: { id: true, name: true, avatar: true } },
        _count: { select: { likes: true, comments: true } }
      },
    });

    logger.info('Look created', { lookId: look.id, userId: req.user.userId });
    res.status(201).json({ ...look, likesCount: 0, commentsCount: 0, isLiked: false });
    // Fire-and-forget: award XP for creating a look
    awardPoints(prisma, req.user.userId, 'look').catch(e => logger.warn('awardPoints failed', { e }));
  } catch (error) {
    logger.error('Error occurred', { error });
    res.status(500).json({ error: 'Error creating look' });
  }
});

app.put('/api/looks/:id', authenticateToken, validate(lookUpdateSchema), async (req: any, res: Response) => {
  try {
    const { id } = req.params;
    const { title, isPublic, mood, productIds, tags } = req.body;
    const existing = await prisma.look.findUnique({ where: { id } });
    if (!existing || existing.userId !== req.user.userId) return res.status(403).json({ error: 'Not authorized' });

    const updateData: any = {};
    if (title !== undefined) updateData.title = title;
    if (isPublic !== undefined) updateData.isPublic = isPublic === 'true' || isPublic === true;
    if (mood !== undefined) updateData.mood = mood;
    if (tags !== undefined) {
      const parsedTags = parseJsonArray(tags);
      if (!parsedTags) return res.status(400).json({ error: 'Invalid tags' });
      updateData.tags = parsedTags.length > 0 ? JSON.stringify(parsedTags.filter(t => typeof t === 'string').slice(0, 20)) : null;
    }
    if (productIds !== undefined) {
      const rawIds = parseJsonArray(productIds);
      if (!rawIds) return res.status(400).json({ error: 'Invalid productIds JSON' });
      const ids = await ownProductIds(rawIds, req.user.userId);
      updateData.products = { set: ids.map((pid: string) => ({ id: pid })) };
    }

    const look = await prisma.look.update({
      where: { id }, data: updateData,
      include: { images: true, products: { include: { images: true } }, user: { select: { id: true, name: true, avatar: true } } },
    });
    res.json(look);
  } catch (error) {
    logger.error('Error occurred', { error });
    res.status(500).json({ error: 'Error updating look' });
  }
});

app.delete('/api/looks/:id', authenticateToken, async (req: any, res: Response) => {
  try {
    const { id } = req.params;
    const existing = await prisma.look.findUnique({ where: { id }, include: { images: true } });
    if (!existing || existing.userId !== req.user.userId) return res.status(403).json({ error: 'Not authorized' });
    await prisma.look.delete({ where: { id } });
    for (const img of existing.images) unlinkImageVariants(img.filename);
    res.json({ success: true });
  } catch (error) {
    logger.error('Error occurred', { error });
    res.status(500).json({ error: 'Error deleting look' });
  }
});

// ============= TRYON PRESETS =============

app.get('/api/tryon-presets', authenticateToken, async (req: any, res: Response) => {
  try {
    const presets = await prisma.tryonPreset.findMany({
      where: { userId: req.user.userId },
      orderBy: { createdAt: 'asc' },
    });
    res.json(presets.map(p => ({
      id: p.id,
      name: p.name,
      thumbnail: p.thumbnail,
      layers: JSON.parse(p.layers || '[]'),
      rating: p.rating,
      occasion: p.occasion,
    })));
  } catch (error) {
    logger.error('Error fetching tryon presets', { error });
    res.status(500).json({ error: 'Error fetching presets' });
  }
});

app.post('/api/tryon-presets', authenticateToken, async (req: any, res: Response) => {
  try {
    const { name, thumbnail, layers, rating, occasion } = req.body;
    if (layers !== undefined && !Array.isArray(layers)) return res.status(400).json({ error: 'Invalid layers' });
    if (thumbnail && (typeof thumbnail !== 'string' || !/^data:image\/(png|jpeg|webp);base64,/.test(thumbnail) && !isOwnUploadUrl(thumbnail))) {
      return res.status(400).json({ error: 'Invalid thumbnail' });
    }
    const presetCount = await prisma.tryonPreset.count({ where: { userId: req.user.userId } });
    if (presetCount >= 50) return res.status(400).json({ error: 'Has alcanzado el máximo de 50 looks guardados' });
    const preset = await prisma.tryonPreset.create({
      data: {
        userId: req.user.userId,
        name: typeof name === 'string' && name.trim() ? name.trim().slice(0, 80) : 'Look',
        thumbnail: thumbnail || null,
        layers: JSON.stringify(layers || []),
        rating: rating || null,
        occasion: occasion || null,
      },
    });
    res.json({
      id: preset.id,
      name: preset.name,
      thumbnail: preset.thumbnail,
      layers: JSON.parse(preset.layers || '[]'),
      rating: preset.rating,
      occasion: preset.occasion,
    });
  } catch (error) {
    logger.error('Error creating tryon preset', { error });
    res.status(500).json({ error: 'Error creating preset' });
  }
});

app.put('/api/tryon-presets/:id', authenticateToken, async (req: any, res: Response) => {
  try {
    const { id } = req.params;
    const existing = await prisma.tryonPreset.findUnique({ where: { id } });
    if (!existing || existing.userId !== req.user.userId) return res.status(403).json({ error: 'Not authorized' });
    const { name, thumbnail, layers, rating, occasion } = req.body;
    const preset = await prisma.tryonPreset.update({
      where: { id },
      data: {
        ...(name !== undefined && { name }),
        ...(thumbnail !== undefined && { thumbnail }),
        ...(layers !== undefined && { layers: JSON.stringify(layers) }),
        ...(rating !== undefined && { rating }),
        ...(occasion !== undefined && { occasion }),
      },
    });
    res.json({
      id: preset.id,
      name: preset.name,
      thumbnail: preset.thumbnail,
      layers: JSON.parse(preset.layers || '[]'),
      rating: preset.rating,
      occasion: preset.occasion,
    });
  } catch (error) {
    logger.error('Error updating tryon preset', { error });
    res.status(500).json({ error: 'Error updating preset' });
  }
});

app.delete('/api/tryon-presets/:id', authenticateToken, async (req: any, res: Response) => {
  try {
    const { id } = req.params;
    const existing = await prisma.tryonPreset.findUnique({ where: { id } });
    if (!existing || existing.userId !== req.user.userId) return res.status(403).json({ error: 'Not authorized' });
    await prisma.tryonPreset.delete({ where: { id } });
    res.json({ success: true });
  } catch (error) {
    logger.error('Error deleting tryon preset', { error });
    res.status(500).json({ error: 'Error deleting preset' });
  }
});

// ============= SOCIAL =============

app.post('/api/social/like', authenticateToken, async (req: any, res: Response) => {
  try {
    const { lookId } = req.body;
    const userId = req.user.userId;
    const look = await canViewLook(lookId, userId);
    if (!look) return res.status(404).json({ error: 'Look no encontrado' });
    let liked = false;
    try {
      await prisma.like.create({ data: { userId, lookId } });
      liked = true;
    } catch (e: any) {
      if (e.code === 'P2002') {
        await prisma.like.delete({ where: { userId_lookId: { userId, lookId } } });
      } else {
        throw e;
      }
    }
    // El XP de "recibir like" es para el autor del look (y se retira al quitar el like)
    if (look.userId !== userId) {
      if (liked) awardXp(prisma, look.userId, XP_VALUES.receiveLike).catch(() => {});
      else removeXp(prisma, look.userId, XP_VALUES.receiveLike).catch(() => {});
    }
    if (liked) {
      if (look.userId !== userId) {
        const me = await prisma.user.findUnique({ where: { id: userId }, select: { name: true } });
        const notif = await prisma.notification.create({
          data: { type: 'LIKE', content: `A ${me?.name || 'alguien'} le gustó tu publicación`, userId: look.userId, relatedId: lookId }
        });
        io.to(`user_${look.userId}`).emit('notification', notif);
        void sendPushForNotification(prisma, notif);
        void sendPreferenceEmail({
          userId: look.userId,
          subject: `A ${me?.name || 'alguien'} le gusta tu look - Estilo Vivo`,
          text: `A ${me?.name || 'alguien'} le gustó tu publicación`,
          email: {
            preheader: `A ${me?.name || 'alguien'} le ha gustado tu publicación`,
            eyebrow: 'Me gusta',
            headline: `A *${me?.name || 'alguien'}* le gusta tu look`,
            intro: 'Tu publicación está gustando. Entra para ver quién más le ha dado a me gusta.',
            imageAlt: 'Tu look',
            cta: { label: 'Ver publicación', url: getEmailFriendlyUrl('/look/' + encodeURIComponent(lookId)) },
          },
          lookImageFor: lookId,
          context: { type: 'LIKE', relatedId: lookId }
        });
      }
    }
    res.json({ liked, likesCount: await prisma.like.count({ where: { lookId } }) });
  } catch (error) {
    logger.error('Error occurred', { error });
    res.status(500).json({ error: 'Error toggling like' });
  }
});

// Lista paginada (cursor) de quién dio "me gusta" a un look: más recientes primero.
// Cursor opaco = base64url("<createdAt ms>:<likeId>"); orden estable (createdAt desc, id desc).
const LIKES_PAGE_DEFAULT = 30;
const LIKES_PAGE_MAX = 50;
const likesQuerySchema = z.object({
  limit: z.preprocess(
    (v) => (v === undefined || v === '' ? LIKES_PAGE_DEFAULT : typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : NaN),
    z.number({ error: 'limit debe ser un entero' }).int().min(1, 'limit mínimo 1').max(LIKES_PAGE_MAX, `limit máximo ${LIKES_PAGE_MAX}`)
  ),
  cursor: z.string().max(200, 'cursor inválido').optional()
});
const encodeLikesCursor = (createdAt: Date, id: string) =>
  Buffer.from(`${createdAt.getTime()}:${id}`, 'utf8').toString('base64url');
const decodeLikesCursor = (raw: string): { createdAt: Date; id: string } | null => {
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  const m = /^(\d{1,15}):([A-Za-z0-9_-]{1,64})$/.exec(Buffer.from(raw, 'base64url').toString('utf8'));
  if (!m) return null;
  const createdAt = new Date(Number(m[1]));
  return isNaN(createdAt.getTime()) ? null : { createdAt, id: m[2] };
};

app.get('/api/social/likes/:lookId', authenticateToken, async (req: any, res: Response) => {
  try {
    const parsed = likesQuerySchema.safeParse({
      limit: typeof req.query.limit === 'string' ? req.query.limit : req.query.limit === undefined ? undefined : 'x',
      cursor: typeof req.query.cursor === 'string' ? req.query.cursor : req.query.cursor === undefined ? undefined : 'x'
    });
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Error de validación',
        details: parsed.error.issues.map(e => ({ field: e.path.join('.'), message: e.message }))
      });
    }
    const { limit, cursor } = parsed.data;
    let after: { createdAt: Date; id: string } | null = null;
    if (cursor) {
      after = decodeLikesCursor(cursor);
      if (!after) return res.status(400).json({ error: 'Error de validación', details: [{ field: 'cursor', message: 'cursor inválido' }] });
    }
    const lookId = req.params.lookId;
    // Misma regla de acceso que POST /like y GET /comments (404 si no existe / privado sin seguir)
    if (!(await canViewLook(lookId, req.user.userId))) return res.status(404).json({ error: 'Look no encontrado' });

    const rows = await prisma.like.findMany({
      where: {
        lookId,
        ...notBlocked(await getBlockedIds(req.user.userId)),
        ...(after ? { OR: [{ createdAt: { lt: after.createdAt } }, { createdAt: after.createdAt, id: { lt: after.id } }] } : {})
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      select: { id: true, createdAt: true, user: { select: { id: true, name: true, avatar: true } } }
    });
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const last = page[page.length - 1];
    res.json({
      users: page.map(r => ({ id: r.user.id, name: r.user.name, avatar: r.user.avatar })),
      nextCursor: hasMore && last ? encodeLikesCursor(last.createdAt, last.id) : null
    });
  } catch (error) {
    logger.error('Error occurred', { error });
    res.status(500).json({ error: 'Error fetching likes' });
  }
});

app.post('/api/social/comment', authenticateToken, validate(commentSchema), async (req: any, res: Response) => {
  try {
    const { lookId, content, parentId } = req.body;
    const visibleLook = await canViewLook(lookId, req.user.userId);
    if (!visibleLook) return res.status(404).json({ error: 'Look no encontrado' });
    if (parentId) {
      const parentComment = await prisma.comment.findUnique({ where: { id: parentId }, select: { lookId: true } });
      if (!parentComment || parentComment.lookId !== lookId) return res.status(400).json({ error: 'Comentario padre inválido' });
    }
    const comment = await prisma.comment.create({
      data: { userId: req.user.userId, lookId, content, parentId: parentId || null },
      include: { user: { select: { id: true, name: true, avatar: true } }, replies: { include: { user: { select: { id: true, name: true, avatar: true } } }, orderBy: { createdAt: 'asc' } } }
    });
    const look = await prisma.look.findUnique({ where: { id: lookId }, select: { userId: true } });
    if (look && look.userId !== req.user.userId) {
      const me = await prisma.user.findUnique({ where: { id: req.user.userId }, select: { name: true } });
      const notif = await prisma.notification.create({
        data: { type: 'COMMENT', content: `${me?.name || 'Alguien'} comentó tu publicación`, userId: look.userId, relatedId: lookId }
      });
      io.to(`user_${look.userId}`).emit('notification', notif);
      void sendPushForNotification(prisma, notif);
      void sendPreferenceEmail({
        userId: look.userId,
        subject: 'Nuevo comentario en tu publicación - Estilo Vivo',
        text: `${me?.name || 'Alguien'} comentó tu publicación`,
        email: {
          preheader: `${me?.name || 'Alguien'}: ${String(content).slice(0, 90)}`,
          eyebrow: 'Comentario nuevo',
          headline: `*${me?.name || 'Alguien'}* ha comentado tu look`,
          quote: String(content).slice(0, 300),
          imageAlt: 'Tu look',
          cta: { label: 'Ver comentario', url: getEmailFriendlyUrl('/look/' + encodeURIComponent(lookId)) },
        },
        lookImageFor: lookId,
        context: { type: 'COMMENT', relatedId: lookId }
      });
    }
    if (parentId) {
      const parent = await prisma.comment.findUnique({ where: { id: parentId }, select: { userId: true } });
      if (parent && parent.userId !== req.user.userId) {
        const me = await prisma.user.findUnique({ where: { id: req.user.userId }, select: { name: true } });
        const notif = await prisma.notification.create({
          data: { type: 'COMMENT', content: `${me?.name || 'Alguien'} respondió a tu comentario`, userId: parent.userId, relatedId: lookId }
        });
        io.to(`user_${parent.userId}`).emit('notification', notif);
        void sendPushForNotification(prisma, notif);
        void sendPreferenceEmail({
          userId: parent.userId,
          subject: 'Respuesta a tu comentario - Estilo Vivo',
          text: `${me?.name || 'Alguien'} respondió a tu comentario`,
          email: {
            preheader: `${me?.name || 'Alguien'}: ${String(content).slice(0, 90)}`,
            eyebrow: 'Respuesta',
            headline: `*${me?.name || 'Alguien'}* te ha respondido`,
            quote: String(content).slice(0, 300),
            cta: { label: 'Ver conversación', url: getEmailFriendlyUrl('/look/' + encodeURIComponent(lookId)) },
          },
          context: { type: 'COMMENT_REPLY', relatedId: lookId }
        });
      }
    }
    res.status(201).json(comment);
    awardXp(prisma, req.user.userId, XP_VALUES.comment).catch(() => {});
  } catch (error) {
    logger.error('Error occurred', { error });
    res.status(500).json({ error: 'Error adding comment' });
  }
});

app.get('/api/social/comments/:lookId', authenticateToken, async (req: any, res: Response) => {
  try {
    if (!(await canViewLook(req.params.lookId, req.user.userId))) return res.status(404).json({ error: 'Look no encontrado' });
    const cBlocked = await getBlockedIds(req.user.userId);
    const comments = await prisma.comment.findMany({
      where: { lookId: req.params.lookId, parentId: null, ...notBlocked(cBlocked) },
      include: { user: { select: { id: true, name: true, avatar: true } }, replies: { where: notBlocked(cBlocked), include: { user: { select: { id: true, name: true, avatar: true } } }, orderBy: { createdAt: 'asc' } } },
      orderBy: { createdAt: 'desc' }
    });
    res.json(comments);
  } catch (error) {
    logger.error('Error occurred', { error });
    res.status(500).json({ error: 'Error fetching comments' });
  }
});

app.delete('/api/social/comment/:id', authenticateToken, async (req: any, res: Response) => {
  try {
    const existing = await prisma.comment.findUnique({ where: { id: req.params.id }, include: { look: { select: { userId: true } } } });
    // Puede borrar el autor del comentario o el dueño del look (moderación)
    if (!existing || (existing.userId !== req.user.userId && existing.look?.userId !== req.user.userId)) {
      return res.status(403).json({ error: 'Not authorized' });
    }
    await prisma.comment.delete({ where: { id: req.params.id } });
    res.json({ success: true });
  } catch (error) {
    logger.error('Error occurred', { error });
    res.status(500).json({ error: 'Error deleting comment' });
  }
});

app.post('/api/social/favorite', authenticateToken, validate(favoriteSchema), async (req: any, res: Response) => {
  try {
    const { lookId, productId } = req.body;
    const userId = req.user.userId;
    if (lookId) {
      if (!(await canViewLook(lookId, userId))) return res.status(404).json({ error: 'Look no encontrado' });
      let favorited = false;
      try {
        await prisma.favorite.create({ data: { userId, lookId } });
        favorited = true;
      } catch (e: any) {
        if (e.code === 'P2002') {
          await prisma.favorite.delete({ where: { userId_lookId: { userId, lookId } } });
        } else { throw e; }
      }
      res.json({ favorited });
    } else if (productId) {
      const product = await prisma.product.findUnique({ where: { id: productId }, select: { userId: true, forSale: true } });
      if (!product || (product.userId !== userId && !product.forSale)) return res.status(404).json({ error: 'Prenda no encontrada' });
      let favorited = false;
      try {
        await prisma.favorite.create({ data: { userId, productId } });
        favorited = true;
      } catch (e: any) {
        if (e.code === 'P2002') {
          await prisma.favorite.delete({ where: { userId_productId: { userId, productId } } });
        } else { throw e; }
      }
      res.json({ favorited });
    } else {
      res.status(400).json({ error: 'lookId or productId required' });
    }
  } catch (error) {
    logger.error('Error occurred', { error });
    res.status(500).json({ error: 'Error toggling favorite' });
  }
});

app.get('/api/social/favorites', authenticateToken, async (req: any, res: Response) => {
  try {
    const favBlocked = await getBlockedIds(req.user.userId);
    const favorites = await prisma.favorite.findMany({
      where: {
        userId: req.user.userId,
        ...(favBlocked.length ? { AND: [
          { OR: [{ lookId: null }, { look: { userId: { notIn: favBlocked } } }] },
          { OR: [{ productId: null }, { product: { userId: { notIn: favBlocked } } }] }
        ] } : {})
      },
      include: {
        look: { include: { images: true, user: { select: { id: true, name: true, avatar: true } }, products: { include: { images: true } }, _count: { select: { likes: true, comments: true } } } },
        product: { include: { images: true, user: { select: { id: true, name: true, avatar: true } } } }
      },
      orderBy: { createdAt: 'desc' }
    });
    res.json(favorites);
  } catch (error) {
    logger.error('Error occurred', { error });
    res.status(500).json({ error: 'Error fetching favorites' });
  }
});

app.post('/api/social/follow', authenticateToken, validate(followSchema), async (req: any, res: Response) => {
  try {
    const { targetUserId } = req.body;
    const userId = req.user.userId;
    if (userId === targetUserId) return res.status(400).json({ error: 'Cannot follow yourself' });

    const targetUser = await prisma.user.findUnique({ where: { id: targetUserId }, select: { isProfilePublic: true } });
    if (!targetUser) return res.status(404).json({ error: 'Usuario no encontrado' });
    if (await isBlockedBetween(userId, targetUserId)) return res.status(404).json({ error: 'Usuario no encontrado' });

    // Si ya le sigue, el botón siempre deja de seguir (también en perfiles privados)
    const alreadyFollowing = await prisma.follow.findUnique({
      where: { followerId_followingId: { followerId: userId, followingId: targetUserId } }
    });
    if (alreadyFollowing) {
      await prisma.follow.delete({ where: { id: alreadyFollowing.id } });
      await prisma.followRequest.deleteMany({ where: { requesterId: userId, targetId: targetUserId } });
      return res.json({ following: false });
    }

    if (targetUser.isProfilePublic === false) {
      // Private profile: create a follow request instead of direct follow
      const existing = await prisma.followRequest.findUnique({
        where: { requesterId_targetId: { requesterId: userId, targetId: targetUserId } }
      });
      if (existing) {
        if (existing.status === 'pending') {
          // Segundo toque: cancelar la solicitud
          await prisma.followRequest.delete({ where: { id: existing.id } });
          return res.json({ requesting: false, following: false });
        }
        await prisma.followRequest.update({ where: { id: existing.id }, data: { status: 'pending', createdAt: new Date() } });
      } else {
        await prisma.followRequest.create({ data: { requesterId: userId, targetId: targetUserId } });
      }
      const me = await prisma.user.findUnique({ where: { id: userId }, select: { name: true, avatar: true } });
      const notif = await prisma.notification.create({
        data: { type: 'FOLLOW', content: `${me?.name || 'Alguien'} quiere seguirte`, userId: targetUserId, relatedId: userId }
      });
      io.to(`user_${targetUserId}`).emit('notification', notif);
      void sendPushForNotification(prisma, notif);
      return res.json({ requesting: true });
    }

    // Public profile: direct follow toggle
    let following = false;
    try {
      await prisma.follow.create({ data: { followerId: userId, followingId: targetUserId } });
      following = true;
    } catch (e: any) {
      if (e.code === 'P2002') {
        await prisma.follow.delete({ where: { followerId_followingId: { followerId: userId, followingId: targetUserId } } });
      } else { throw e; }
    }
    if (following) {
      const me = await prisma.user.findUnique({ where: { id: userId }, select: { name: true, avatar: true } });
      const notif = await prisma.notification.create({
        data: { type: 'FOLLOW', content: `${me?.name || 'Alguien'} te siguió`, userId: targetUserId, relatedId: userId }
      });
      io.to(`user_${targetUserId}`).emit('notification', notif);
      void sendPushForNotification(prisma, notif);
      void sendPreferenceEmail({
        userId: targetUserId,
        subject: 'Nuevo seguidor en Estilo Vivo',
        text: `${me?.name || 'Alguien'} te siguió`,
        email: {
          preheader: `${me?.name || 'Alguien'} ha empezado a seguirte`,
          eyebrow: 'Seguidores',
          headline: `*${me?.name || 'Alguien'}* ya te sigue`,
          intro: 'Tienes una persona más pendiente de tus looks. Echa un vistazo a su perfil y, si te gusta su estilo, síguela tú también.',
          cta: { label: 'Ver su perfil', url: getEmailFriendlyUrl('/user/' + encodeURIComponent(userId)) },
        },
        context: { type: 'FOLLOW' },
        preference: 'emailFollows'
      });
    }
    res.json({ following });
  } catch (error) {
    logger.error('Error occurred', { error });
    res.status(500).json({ error: 'Error toggling follow' });
  }
});

// ============= FOLLOW REQUESTS =============
app.get('/api/social/follow-requests', authenticateToken, async (req: any, res: Response) => {
  try {
    const requests = await prisma.followRequest.findMany({
      where: { targetId: req.user.userId, status: 'pending' },
      include: { requester: { select: { id: true, name: true, avatar: true } } },
      orderBy: { createdAt: 'desc' }
    });
    res.json(requests);
  } catch (error) {
    logger.error('Error fetching follow requests', { error });
    res.status(500).json({ error: 'Error fetching follow requests' });
  }
});

app.put('/api/social/follow-requests/:id/approve', authenticateToken, async (req: any, res: Response) => {
  try {
    const { id } = req.params;
    const request = await prisma.followRequest.findUnique({ where: { id } });
    if (!request || request.targetId !== req.user.userId) return res.status(403).json({ error: 'Not authorized' });
    if (request.status !== 'pending') return res.status(400).json({ error: 'La solicitud ya fue gestionada' });
    await prisma.followRequest.update({ where: { id }, data: { status: 'approved' } });
    await prisma.follow.upsert({
      where: { followerId_followingId: { followerId: request.requesterId, followingId: request.targetId } },
      update: {},
      create: { followerId: request.requesterId, followingId: request.targetId },
    });
    // Notify requester
    const me = await prisma.user.findUnique({ where: { id: req.user.userId }, select: { name: true, avatar: true } });
    const notif = await prisma.notification.create({
      data: { type: 'FOLLOW', content: `${me?.name || 'Alguien'} aceptó tu solicitud de seguimiento`, userId: request.requesterId, relatedId: req.user.userId }
    });
    io.to(`user_${request.requesterId}`).emit('notification', notif);
    void sendPushForNotification(prisma, notif);
    res.json({ approved: true });
  } catch (error) {
    logger.error('Error approving follow request', { error });
    res.status(500).json({ error: 'Error approving follow request' });
  }
});

app.put('/api/social/follow-requests/:id/reject', authenticateToken, async (req: any, res: Response) => {
  try {
    const { id } = req.params;
    const request = await prisma.followRequest.findUnique({ where: { id } });
    if (!request || request.targetId !== req.user.userId) return res.status(403).json({ error: 'Not authorized' });
    await prisma.followRequest.update({ where: { id }, data: { status: 'rejected' } });
    res.json({ rejected: true });
  } catch (error) {
    logger.error('Error rejecting follow request', { error });
    res.status(500).json({ error: 'Error rejecting follow request' });
  }
});

// ============= MODERACIÓN: DENUNCIAS Y BLOQUEOS =============

const REPORT_TARGETS = ['USER', 'LOOK', 'COMMENT', 'STORY', 'MESSAGE', 'PRODUCT', 'POLL'] as const;
const REPORT_REASONS = ['SPAM', 'HARASSMENT', 'INAPPROPRIATE', 'IMPERSONATION', 'ILLEGAL_ITEM', 'SCAM', 'OTHER'] as const;
const reportSchema = z.object({
  targetType: z.enum(REPORT_TARGETS),
  targetId: z.string().trim().min(1).max(100),
  reason: z.enum(REPORT_REASONS),
  details: z.string().trim().max(500, 'details máximo 500 caracteres').optional()
});
const blockSchema = z.object({ userId: z.string().trim().min(1).max(100) });
const userKeyLimiter = (max: number, windowMs: number, message: string) => rateLimit({
  windowMs, max, message: { error: message }, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req: any) => `u:${req.user?.userId || 'anon'}`,
});
// Anti-abuso: máx. REPORT_RATE_MAX denuncias por usuario y hora (defecto 20)
const reportLimiter = userKeyLimiter(parseInt(process.env.REPORT_RATE_MAX || '20', 10), 60 * 60 * 1000, 'Demasiadas denuncias. Inténtalo más tarde.');
const exportLimiter = userKeyLimiter(parseInt(process.env.EXPORT_RATE_MAX || '3', 10), 60 * 60 * 1000, 'Solo puedes exportar tus datos 3 veces por hora.');

app.post('/api/reports', authenticateToken, reportLimiter, validate(reportSchema), async (req: any, res: Response) => {
  try {
    const { targetType, targetId, reason, details } = req.body;
    const reporterId: string = req.user.userId;
    let ownerId: string | null = null; // autor del objetivo (para impedir la auto-denuncia)

    if (targetType === 'USER') {
      const u = await prisma.user.findUnique({ where: { id: targetId }, select: { id: true } });
      ownerId = u?.id ?? null;
    } else if (targetType === 'LOOK') {
      ownerId = (await canViewLook(targetId, reporterId))?.userId ?? null;
    } else if (targetType === 'COMMENT') {
      const c = await prisma.comment.findUnique({ where: { id: targetId }, select: { userId: true, lookId: true } });
      if (c && (await canViewLook(c.lookId, reporterId))) ownerId = c.userId;
    } else if (targetType === 'STORY') {
      const s = await prisma.story.findUnique({ where: { id: targetId }, select: { userId: true, expiresAt: true } });
      if (s && (s.userId === reporterId || !(await isBlockedBetween(reporterId, s.userId)))) ownerId = s.userId;
    } else if (targetType === 'PRODUCT') {
      // Solo anuncios a la venta, y no de alguien con quien hay un bloqueo
      const p = await prisma.product.findUnique({ where: { id: targetId }, select: { userId: true, forSale: true } });
      if (p?.forSale && !(await isBlockedBetween(reporterId, p.userId))) ownerId = p.userId;
    } else if (targetType === 'POLL') {
      const p = await prisma.poll.findUnique({ where: { id: targetId }, select: { userId: true } });
      if (p && !(await isBlockedBetween(reporterId, p.userId))) ownerId = p.userId;
    } else if (targetType === 'MESSAGE') {
      const m = await prisma.message.findUnique({ where: { id: targetId }, select: { senderId: true, conversationId: true } });
      if (m) {
        const part = await prisma.conversationParticipant.findUnique({ where: { conversationId_userId: { conversationId: m.conversationId, userId: reporterId } } });
        if (part) ownerId = m.senderId;
      }
    }
    if (!ownerId) return res.status(404).json({ error: 'Contenido no encontrado' });
    if (ownerId === reporterId) return res.status(400).json({ error: 'No puedes denunciarte a ti mismo' });

    // Misma denuncia abierta del mismo usuario y objetivo: no se duplica (idempotente)
    const dup = await prisma.report.findFirst({ where: { reporterId, targetType, targetId, status: 'OPEN' }, select: { id: true } });
    if (dup) return res.status(200).json({ ok: true, duplicate: true });

    const report = await prisma.report.create({ data: { reporterId, targetType, targetId, reason, details: details || null } });
    logger.info('Report created', { reporterId, targetType, targetId, reason });
    res.status(201).json({ ok: true });
    void notifyModerators(report.id);
  } catch (error) {
    logger.error('Error creating report', { error });
    res.status(500).json({ error: 'Error al enviar la denuncia' });
  }
});

// ============= OPINIONES (Perfil › Enviar opinión) =============
// Solo se envían por correo al equipo (no se guardan en la base de datos). Nombre y correo van para poder contestar.
const FEEDBACK_KINDS = { idea: 'Idea o sugerencia', bug: 'Algo no funciona', other: 'Otra cosa' } as const;
const feedbackSchema = z.object({
  kind: z.enum(['idea', 'bug', 'other']),
  message: z.string().trim().min(5, { error: 'Cuéntanos un poco más (mínimo 5 caracteres)' }).max(2000),
  rating: z.number().int().min(1).max(5).optional().nullable(),
  platform: z.string().trim().max(20).optional().nullable(),
  appVersion: z.string().trim().max(30).optional().nullable(),
});
const feedbackLimiter = userKeyLimiter(parseInt(process.env.FEEDBACK_RATE_MAX || '5', 10), 60 * 60 * 1000, 'Ya nos has enviado varias opiniones. Inténtalo más tarde.');

app.post('/api/feedback', authenticateToken, feedbackLimiter, validate(feedbackSchema), async (req: any, res: Response) => {
  try {
    const { kind, message, rating, platform, appVersion } = req.body;
    if (!transporter) return res.status(503).json({ error: 'Ahora mismo no podemos recibir opiniones. Escríbenos a ' + moderationEmail() });
    const user = await prisma.user.findUnique({ where: { id: req.user.userId }, select: { name: true, email: true } });
    if (!user) return res.status(404).json({ error: 'Usuario no encontrado' });
    const label = FEEDBACK_KINDS[kind as keyof typeof FEEDBACK_KINDS];
    const stars = rating ? '★'.repeat(rating) + '☆'.repeat(5 - rating) : '';
    const device = [platform, appVersion].filter(Boolean).join(' ');
    const meta = [stars, device].filter(Boolean).join(' · ');
    await sendMailWithRetry({
      to: moderationEmail(),
      replyTo: user.email,
      subject: `Opinión: ${label.toLowerCase()} - Estilo Vivo`,
      text: `${user.name} (${user.email}) · ${label}${meta ? ' · ' + meta : ''}\n\n${message}`,
      html: renderEmail({
        preheader: `${label} de ${user.name}`,
        eyebrow: 'Opiniones',
        headline: 'Nueva *opinión* de la comunidad',
        intro: `${user.name} (${user.email}) nos escribe: ${label.toLowerCase()}.${meta ? ' ' + meta : ''}`,
        quote: message,
        note: 'Responde a este correo para contestar directamente a esta persona.',
        reason: 'Recibes este correo porque esta dirección está configurada como contacto de Estilo Vivo (MODERATION_EMAIL o CONTACT_EMAIL).',
        baseUrl: emailBaseUrl(),
      }),
    });
    logger.info('Feedback sent', { userId: req.user.userId, kind });
    res.status(201).json({ ok: true });
  } catch (error: any) {
    logger.error('Feedback email failed', { error: error?.message });
    res.status(500).json({ error: 'No se pudo enviar. Inténtalo de nuevo en un momento.' });
  }
});

// ============= MODERACIÓN (denuncias) =============
// Cada denuncia avisa por correo a MODERATION_EMAIL (o CONTACT_EMAIL) con un enlace firmado a /moderacion/:id,
// donde se elimina el contenido, se suspende la cuenta del autor o se descarta. Ver moderation.ts.
const moderationSecret = () => `${JWT_SECRET}:moderation`;
const moderationEmail = () => (process.env.MODERATION_EMAIL || process.env.CONTACT_EMAIL || 'appestilovivo@gmail.com').trim();

/** Autor, texto e imagen del contenido denunciado (null si ya no existe). */
const describeReportTarget = async (targetType: string, targetId: string) => {
  if (targetType === 'USER') {
    const u = await prisma.user.findUnique({ where: { id: targetId }, select: { id: true, name: true, bio: true, avatar: true } });
    return u ? { ownerId: u.id, text: [u.name, u.bio].filter(Boolean).join('\n'), image: u.avatar } : null;
  }
  if (targetType === 'LOOK') {
    const l = await prisma.look.findUnique({ where: { id: targetId }, select: { userId: true, title: true, description: true, images: { take: 1, select: { url: true } } } });
    return l ? { ownerId: l.userId, text: [l.title, l.description].filter(Boolean).join('\n'), image: l.images[0]?.url } : null;
  }
  if (targetType === 'COMMENT') {
    const c = await prisma.comment.findUnique({ where: { id: targetId }, select: { userId: true, content: true } });
    return c ? { ownerId: c.userId, text: c.content, image: null } : null;
  }
  if (targetType === 'STORY') {
    const s = await prisma.story.findUnique({ where: { id: targetId }, select: { userId: true, text: true, imageUrl: true } });
    return s ? { ownerId: s.userId, text: s.text, image: s.imageUrl } : null;
  }
  if (targetType === 'MESSAGE') {
    const m = await prisma.message.findUnique({ where: { id: targetId }, select: { senderId: true, content: true, imageUrl: true } });
    return m ? { ownerId: m.senderId, text: m.content, image: m.imageUrl } : null;
  }
  if (targetType === 'POLL') {
    const p = await prisma.poll.findUnique({ where: { id: targetId }, select: { userId: true, question: true, lookA: { select: { images: { take: 1, select: { url: true } } } } } });
    return p ? { ownerId: p.userId, text: p.question, image: p.lookA?.images[0]?.url } : null;
  }
  if (targetType === 'PRODUCT') {
    const p = await prisma.product.findUnique({ where: { id: targetId }, select: { userId: true, name: true, description: true, price: true, forSale: true, images: { take: 1, select: { url: true } } } });
    return p && p.forSale ? { ownerId: p.userId, text: [p.name, p.price != null ? `${p.price} €` : null, p.description].filter(Boolean).join('\n'), image: p.images[0]?.url } : null;
  }
  return null;
};

const moderationUrl = (reportId: string) => {
  const { e, s } = signModerationLink(moderationSecret(), reportId);
  return getEmailFriendlyUrl(`/moderacion/${encodeURIComponent(reportId)}?e=${e}&s=${encodeURIComponent(s)}`);
};

const notifyModerators = async (reportId: string) => {
  if (!transporter) return;
  try {
    const report = await prisma.report.findUnique({ where: { id: reportId } });
    if (!report) return;
    const target = await describeReportTarget(report.targetType, report.targetId);
    const [reporter, owner] = await Promise.all([
      prisma.user.findUnique({ where: { id: report.reporterId }, select: { name: true } }),
      target ? prisma.user.findUnique({ where: { id: target.ownerId }, select: { name: true } }) : null,
    ]);
    const typeLabel = TYPE_LABEL[report.targetType] || report.targetType;
    const reasonLabel = REASON_LABEL[report.reason] || report.reason;
    const url = moderationUrl(report.id);
    const quote = [target?.text, report.details ? `Comentario de quien denuncia: ${report.details}` : ''].filter(Boolean).join('\n\n').slice(0, 600);
    await sendMailWithRetry({
      to: moderationEmail(),
      subject: `Denuncia: ${typeLabel.toLowerCase()} · ${reasonLabel} - Estilo Vivo`,
      text: `${reporter?.name || 'Alguien'} ha denunciado ${typeLabel.toLowerCase()} de ${owner?.name || 'un usuario'} por "${reasonLabel}".\n\n${quote}\n\nRevisar y decidir: ${url}`,
      html: renderEmail({
        preheader: `${typeLabel} de ${owner?.name || 'un usuario'} · ${reasonLabel}`,
        eyebrow: 'Moderación',
        headline: 'Nueva *denuncia* para revisar',
        intro: `${reporter?.name || 'Alguien'} ha denunciado ${typeLabel.toLowerCase() === 'perfil' ? 'el perfil' : 'un/a ' + typeLabel.toLowerCase()} de ${owner?.name || 'un usuario'}. Motivo: ${reasonLabel}.`,
        quote: quote || undefined,
        imageUrl: emailAssetUrl(target?.image),
        imageAlt: 'Contenido denunciado',
        cta: { label: 'Revisar y decidir', url },
        note: 'Google Play exige revisar las denuncias con rapidez. El enlace es privado y caduca en 30 días.',
        reason: 'Recibes este correo porque esta dirección está configurada para moderar Estilo Vivo (MODERATION_EMAIL).',
        baseUrl: emailBaseUrl(),
      }),
    });
    logger.info('Moderation email sent', { reportId: report.id });
  } catch (error: any) {
    logger.error('Moderation email failed', { reportId, error: error?.message });
  }
};

/** Borra el contenido denunciado (y sus ficheros). Devuelve false si ya no existía. */
const removeReportedContent = async (targetType: string, targetId: string) => {
  if (targetType === 'LOOK') {
    const look = await prisma.look.findUnique({ where: { id: targetId }, include: { images: true } });
    if (!look) return false;
    await prisma.look.delete({ where: { id: targetId } });
    for (const img of look.images) unlinkImageVariants(img.filename);
    return true;
  }
  if (targetType === 'POLL') {
    return (await prisma.poll.deleteMany({ where: { id: targetId } })).count > 0;
  }
  if (targetType === 'COMMENT') {
    return (await prisma.comment.deleteMany({ where: { id: targetId } })).count > 0;
  }
  if (targetType === 'STORY') {
    const story = await prisma.story.findUnique({ where: { id: targetId } });
    if (!story) return false;
    await prisma.story.delete({ where: { id: targetId } });
    if (story.imageUrl?.startsWith('/api/uploads/stories/')) safeUnlink(path.join(STORIES_DIR, path.basename(story.imageUrl)));
    return true;
  }
  if (targetType === 'PRODUCT') {
    return (await prisma.product.updateMany({ where: { id: targetId, forSale: true }, data: { forSale: false } })).count > 0;
  }
  if (targetType === 'MESSAGE') {
    const msg = await prisma.message.findUnique({ where: { id: targetId } });
    if (!msg) return false;
    await prisma.message.delete({ where: { id: targetId } });
    if (msg.imageUrl && isOwnUploadUrl(msg.imageUrl)) safeUnlink(path.join(UPLOADS_DIR, path.basename(msg.imageUrl)));
    return true;
  }
  return false;
};

/** Suspende una cuenta: cierra sus sesiones, quita sus avisos push y la desconecta al momento. */
const suspendUser = async (userId: string) => {
  await prisma.user.update({ where: { id: userId }, data: { suspendedAt: new Date() } });
  await Promise.all([
    prisma.refreshToken.deleteMany({ where: { userId } }),
    prisma.pushToken.deleteMany({ where: { userId } }),
  ]);
  suspendedCache.delete(userId);
  io.in(`user_${userId}`).disconnectSockets(true);
};

const unsuspendUser = async (userId: string) => {
  await prisma.user.update({ where: { id: userId }, data: { suspendedAt: null } });
  suspendedCache.delete(userId);
};

/** Retira un anuncio de la tienda: deja de estar a la venta, pero la prenda sigue en el armario de su dueña. */
const removeProduct = async (productId: string) => {
  const p = await prisma.product.findUnique({ where: { id: productId }, select: { userId: true, name: true, forSale: true } });
  if (!p || !p.forSale) return null;
  await prisma.product.update({ where: { id: productId }, data: { forSale: false } });
  return { userId: p.userId, name: p.name };
};

/** Explica a la persona afectada la decisión de moderación (aviso en la app y correo). */
const notifyModerationDecision = async (userId: string, d: ModerationDecision) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
    if (!user) return;
    const msg = decisionMessage(d, moderationEmail());
    if (msg.notification) await notifyUser(userId, 'MODERATION', msg.notification);
    if (transporter) await sendMailWithRetry({ to: user.email, subject: msg.subject, text: msg.text });
  } catch (error: any) {
    logger.error('No se pudo avisar de la decisión de moderación', { userId, error: error?.message });
  }
};

const moderationView = async (reportId: string, e: string, s: string, flash?: string) => {
  const report = await prisma.report.findUnique({ where: { id: reportId } });
  if (!report) return null;
  const target = await describeReportTarget(report.targetType, report.targetId);
  // Si el contenido ya no existe no se puede saber el autor (salvo denuncias de perfil)
  const ownerId = target?.ownerId ?? (report.targetType === 'USER' ? report.targetId : null);
  const [reporter, owner, others] = await Promise.all([
    prisma.user.findUnique({ where: { id: report.reporterId }, select: { name: true } }),
    ownerId ? prisma.user.findUnique({ where: { id: ownerId }, select: { name: true, email: true, suspendedAt: true } }) : null,
    prisma.report.count({ where: { targetType: report.targetType, targetId: report.targetId, status: 'OPEN', id: { not: report.id } } }),
  ]);
  return {
    report, ownerId,
    view: {
      reportId: report.id, e, s,
      targetType: report.targetType, reason: report.reason, details: report.details, status: report.status, createdAt: report.createdAt,
      reporterName: reporter?.name || '(cuenta eliminada)',
      ownerName: owner ? `${owner.name} <${owner.email}>` : '(desconocido o eliminado)',
      ownerSuspended: !!owner?.suspendedAt,
      contentText: target?.text, contentImage: emailAssetUrl(target?.image) ?? null,
      contentGone: !target, otherOpenReports: others, flash,
    },
  };
};

app.get('/moderacion/:id', async (req: Request, res: Response) => {
  res.setHeader('Content-Security-Policy', MODERATION_CSP);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  const { e, s } = req.query;
  if (!verifyModerationLink(moderationSecret(), req.params.id, e, s)) {
    return res.status(403).type('html').send(renderModerationError('El enlace no es válido o ha caducado.'));
  }
  try {
    const data = await moderationView(req.params.id, String(e), String(s));
    if (!data) return res.status(404).type('html').send(renderModerationError('La denuncia ya no existe.'));
    res.type('html').send(renderModerationPage(data.view));
  } catch (error: any) {
    logger.error('Moderation page error', { error: error?.message });
    res.status(500).type('html').send(renderModerationError('Error al cargar la denuncia.'));
  }
});

app.post('/moderacion/:id', async (req: Request, res: Response) => {
  res.setHeader('Content-Security-Policy', MODERATION_CSP);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  const { e, s, action } = req.body || {};
  if (!verifyModerationLink(moderationSecret(), req.params.id, e, s)) {
    return res.status(403).type('html').send(renderModerationError('El enlace no es válido o ha caducado.'));
  }
  try {
    const data = await moderationView(req.params.id, String(e), String(s));
    if (!data) return res.status(404).type('html').send(renderModerationError('La denuncia ya no existe.'));
    const { report, ownerId } = data;
    const closeAll = (status: string) =>
      prisma.report.updateMany({ where: { targetType: report.targetType, targetId: report.targetId, status: 'OPEN' }, data: { status } });
    let flash = '';
    if (action === 'remove' && report.targetType !== 'USER') {
      const removed = await removeReportedContent(report.targetType, report.targetId);
      await closeAll('REMOVED');
      if (removed && ownerId) void notifyModerationDecision(ownerId, { kind: 'removed', what: (TYPE_LABEL[report.targetType] || 'contenido').toLowerCase(), reason: REASON_LABEL[report.reason] || report.reason });
      flash = removed ? 'Contenido eliminado. La denuncia queda cerrada.' : 'El contenido ya no existía. La denuncia queda cerrada.';
    } else if (action === 'suspend' && ownerId && req.body.confirm === '1') {
      await suspendUser(ownerId);
      await closeAll('SUSPENDED');
      void notifyModerationDecision(ownerId, { kind: 'suspended', reason: REASON_LABEL[report.reason] || report.reason });
      flash = 'Cuenta suspendida: ya no puede entrar ni usar la app. Puedes reactivarla desde esta página.';
    } else if (action === 'unsuspend' && ownerId) {
      await unsuspendUser(ownerId);
      void notifyModerationDecision(ownerId, { kind: 'unsuspended', reason: '' });
      flash = 'Cuenta reactivada.';
    } else if (action === 'dismiss') {
      await prisma.report.update({ where: { id: report.id }, data: { status: 'DISMISSED' } });
      flash = 'Denuncia descartada.';
    } else {
      flash = 'No se ha hecho nada (falta la confirmación o la acción no aplica).';
    }
    logger.info('Moderation action', { reportId: report.id, action, targetType: report.targetType });
    const after = await moderationView(req.params.id, String(e), String(s), flash);
    res.type('html').send(renderModerationPage(after!.view));
  } catch (error: any) {
    logger.error('Moderation action error', { error: error?.message });
    res.status(500).type('html').send(renderModerationError('No se pudo completar la acción.'));
  }
});

app.post('/api/blocks', authenticateToken, validate(blockSchema), async (req: any, res: Response) => {
  try {
    const blockerId: string = req.user.userId;
    const blockedId: string = req.body.userId;
    if (blockerId === blockedId) return res.status(400).json({ error: 'No puedes bloquearte a ti mismo' });
    const target = await prisma.user.findUnique({ where: { id: blockedId }, select: { id: true } });
    if (!target) return res.status(404).json({ error: 'Usuario no encontrado' });
    await prisma.$transaction([
      prisma.block.upsert({
        where: { blockerId_blockedId: { blockerId, blockedId } },
        create: { blockerId, blockedId },
        update: {}
      }),
      prisma.follow.deleteMany({ where: { OR: [{ followerId: blockerId, followingId: blockedId }, { followerId: blockedId, followingId: blockerId }] } }),
      prisma.followRequest.deleteMany({ where: { OR: [{ requesterId: blockerId, targetId: blockedId }, { requesterId: blockedId, targetId: blockerId }] } }),
    ]);
    res.json({ ok: true });
  } catch (error) {
    logger.error('Error blocking user', { error });
    res.status(500).json({ error: 'Error al bloquear' });
  }
});

app.delete('/api/blocks/:userId', authenticateToken, async (req: any, res: Response) => {
  try {
    await prisma.block.deleteMany({ where: { blockerId: req.user.userId, blockedId: req.params.userId } });
    res.json({ ok: true });
  } catch (error) {
    logger.error('Error unblocking user', { error });
    res.status(500).json({ error: 'Error al desbloquear' });
  }
});

// Solo los que YO he bloqueado (no quién me ha bloqueado a mí)
app.get('/api/blocks', authenticateToken, async (req: any, res: Response) => {
  try {
    const rows = await prisma.block.findMany({
      where: { blockerId: req.user.userId },
      orderBy: { createdAt: 'desc' },
      take: 500,
      select: { blocked: { select: { id: true, name: true, avatar: true } } }
    });
    res.json({ users: rows.map(r => r.blocked) });
  } catch (error) {
    logger.error('Error listing blocks', { error });
    res.status(500).json({ error: 'Error al listar bloqueos' });
  }
});

// ============= PORTABILIDAD DE DATOS =============
// Exporta SOLO los datos del propio usuario (sin hash de contraseña ni tokens). Límites por colección para acotar tamaño.
app.get('/api/auth/export', authenticateToken, exportLimiter, async (req: any, res: Response) => {
  try {
    const userId: string = req.user.userId;
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) return res.status(404).json({ error: 'User not found' });
    const { password: _p, verificationToken: _vt, resetToken: _rt, resetTokenExpiry: _rte, ...profile } = user as any;
    const LIM = { products: 2000, looks: 2000, comments: 5000, favorites: 5000, likes: 10000, stories: 500, messages: 10000, notifications: 1000, other: 1000 };
    const [products, looks, comments, favorites, likes, stories, submissions, convs, notifications, follows, blocks, tryonPresets, plannerEntries, trips, achievements, badges, streak, polls, pollVotes] = await Promise.all([
      prisma.product.findMany({ where: { userId }, include: { images: true }, orderBy: { createdAt: 'desc' }, take: LIM.products }),
      prisma.look.findMany({ where: { userId }, include: { images: true, products: { select: { id: true } } }, orderBy: { createdAt: 'desc' }, take: LIM.looks }),
      prisma.comment.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: LIM.comments }),
      prisma.favorite.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: LIM.favorites }),
      prisma.like.findMany({ where: { userId }, select: { lookId: true, createdAt: true }, orderBy: { createdAt: 'desc' }, take: LIM.likes }),
      prisma.story.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: LIM.stories }),
      prisma.challengeSubmission.findMany({ where: { userId }, include: { challenge: { select: { title: true, tag: true } } }, orderBy: { createdAt: 'desc' }, take: LIM.other }),
      prisma.conversation.findMany({
        where: { participants: { some: { userId } } },
        select: {
          id: true, createdAt: true, itemId: true, itemTitle: true,
          participants: { select: { user: { select: { id: true, name: true } } } },
          messages: { orderBy: { createdAt: 'desc' }, take: LIM.messages, select: { id: true, senderId: true, content: true, imageUrl: true, productId: true, storyId: true, storyThumb: true, createdAt: true } }
        },
        take: LIM.other
      }),
      prisma.notification.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: LIM.notifications }),
      prisma.follow.findMany({ where: { OR: [{ followerId: userId }, { followingId: userId }] }, select: { followerId: true, followingId: true, createdAt: true }, take: LIM.other }),
      prisma.block.findMany({ where: { blockerId: userId }, select: { blockedId: true, createdAt: true } }),
      prisma.tryonPreset.findMany({ where: { userId }, take: LIM.other }),
      prisma.plannerEntry.findMany({ where: { userId }, take: LIM.other }),
      prisma.trip.findMany({ where: { userId }, include: { items: true }, take: LIM.other }),
      prisma.userAchievement.findMany({ where: { userId } }),
      prisma.userBadge.findMany({ where: { userId } }),
      prisma.userStreak.findUnique({ where: { userId } }),
      prisma.poll.findMany({ where: { userId }, select: { id: true, question: true, lookAId: true, lookBId: true, endsAt: true, createdAt: true }, take: LIM.other }),
      prisma.pollVote.findMany({ where: { userId }, select: { pollId: true, choice: true, createdAt: true }, take: LIM.other }),
    ]);
    const payload = {
      exportedAt: new Date().toISOString(),
      format: 'estilovivo-export-v1',
      note: 'Contiene solo tus datos. Los mensajes incluyen los de la otra persona en tus conversaciones. Límites por colección aplicados.',
      profile,
      preferences: {
        emailNotifications: user.emailNotifications, emailChat: user.emailChat, emailFollows: user.emailFollows,
        emailWashing: user.emailWashing, emailChallenges: user.emailChallenges, language: user.language, dialect: user.dialect,
        darkModeSetting: user.darkModeSetting, fontSize: user.fontSize, highContrast: user.highContrast, themePreset: user.themePreset,
        isProfilePublic: user.isProfilePublic
      },
      products, looks, comments, favorites, likes, stories,
      challengeSubmissions: submissions,
      conversations: convs.map(c => ({ ...c, participants: c.participants.map(p => p.user) })),
      notifications, follows, blocks, tryonPresets, plannerEntries, trips, achievements, badges, streak, polls, pollVotes,
    };
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="estilovivo-datos-${new Date().toISOString().slice(0, 10)}.json"`);
    res.send(JSON.stringify(payload, null, 2));
  } catch (error) {
    logger.error('Error exporting data', { error });
    res.status(500).json({ error: 'Error al exportar los datos' });
  }
});

app.get('/api/users/top', optionalAuth, async (req: any, res: Response) => {
  try {
    const topBlocked = await getBlockedIds(req.user?.userId);
    const topUsers = await prisma.user.findMany({
      where: topBlocked.length ? { id: { notIn: topBlocked } } : undefined,
      orderBy: { experiencePoints: 'desc' },
      take: 5,
      select: {
        id: true,
        name: true,
        avatar: true,
        experiencePoints: true,
        level: true
      }
    });
    res.json(topUsers);
  } catch (error) {
    logger.error('Error fetching top users', { error });
    res.status(500).json({ error: 'Error fetching top users' });
  }
});

// Lista de seguidores o seguidos. Perfil privado: solo la propia persona o quien la sigue. Sin bloqueados.
const followList = (kind: 'followers' | 'following') => async (req: any, res: Response) => {
  try {
    const { id } = req.params;
    const viewerId = req.user.userId;
    const target = await prisma.user.findUnique({ where: { id }, select: { id: true, isProfilePublic: true } });
    if (!target || (id !== viewerId && (await isBlockedBetween(viewerId, id)))) return res.status(404).json({ error: 'Usuario no encontrado' });
    if (id !== viewerId && target.isProfilePublic === false) {
      const follows = await prisma.follow.findUnique({ where: { followerId_followingId: { followerId: viewerId, followingId: id } } });
      if (!follows) return res.status(403).json({ error: 'Este perfil es privado', code: 'privateProfile' });
    }
    const blocked = await getBlockedIds(viewerId);
    const rows = await prisma.follow.findMany({
      where: kind === 'followers'
        ? { followingId: id, ...(blocked.length ? { followerId: { notIn: blocked } } : {}) }
        : { followerId: id, ...(blocked.length ? { followingId: { notIn: blocked } } : {}) },
      select: kind === 'followers'
        ? { follower: { select: { id: true, name: true, avatar: true, level: true } } }
        : { following: { select: { id: true, name: true, avatar: true, level: true } } },
      orderBy: { createdAt: 'desc' },
      take: 500,
    });
    const people = rows.map((r: any) => (kind === 'followers' ? r.follower : r.following));
    const mine = await prisma.follow.findMany({ where: { followerId: viewerId, followingId: { in: people.map((p: any) => p.id) } }, select: { followingId: true } });
    const followed = new Set(mine.map((m) => m.followingId));
    res.json(people.map((p: any) => ({ ...p, isFollowing: followed.has(p.id), isMe: p.id === viewerId })));
  } catch (error) {
    logger.error('Error al listar seguidores', { error });
    res.status(500).json({ error: 'No se pudo cargar la lista' });
  }
};
app.get('/api/users/:id/followers', authenticateToken, followList('followers'));
app.get('/api/users/:id/following', authenticateToken, followList('following'));

// ── Informes de error de la app (cuando se cierra sola): se envían al correo de moderación para poder arreglarlos.
// Solo datos técnicos (traza, versión, modelo de móvil); nada del contenido de la cuenta.
const crashLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false });
app.post('/api/diagnostics/crash', crashLimiter, optionalAuth, async (req: any, res: Response) => {
  try {
    const clip = (v: unknown, n: number) => (typeof v === 'string' ? v.slice(0, n) : '');
    const trace = clip(req.body?.trace, 12000);
    if (!trace) return res.status(400).json({ error: 'Falta la traza' });
    const info = { app: clip(req.body?.appVersion, 40), android: clip(req.body?.android, 40), device: clip(req.body?.device, 80), at: clip(req.body?.at, 40), user: req.user?.userId || 'sin sesión' };
    logger.error('Informe de cierre de la app', info);
    const { isNew } = await recordCrash(prisma, { trace, source: info.app === 'web' ? 'web' : 'app', version: info.app, device: info.device, userId: req.user?.userId });
    if (transporter && isNew) {
      const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;');
      void sendMailWithRetry({
        to: moderationEmail(),
        subject: `Estilo Vivo: la app se ha cerrado (${info.app || 'versión ?'})`,
        text: `Versión: ${info.app}\nAndroid: ${info.android}\nMóvil: ${info.device}\nCuándo: ${info.at}\nUsuario: ${info.user}\n\n${trace}`,
        html: `<p>La app se cerró por un error. Reenvía este correo a quien mantiene la app.</p><p>Versión: ${esc(info.app)}<br>Android: ${esc(info.android)}<br>Móvil: ${esc(info.device)}<br>Cuándo: ${esc(info.at)}<br>Usuario: ${esc(info.user)}</p><pre style="white-space:pre-wrap;font-size:12px">${esc(trace)}</pre>`,
      }).catch((error: any) => logger.error('No se pudo enviar el informe de cierre', { error }));
    }
    res.json({ success: true });
  } catch (error) {
    logger.error('Error al recibir informe de cierre', { error });
    res.status(500).json({ error: 'No se pudo guardar el informe' });
  }
});

// ============= COPIAS DE SEGURIDAD DESCARGABLES (ver backup.ts y COPIAS-DE-SEGURIDAD.txt) =============
registerBackupRoutes(app, {
  // VACUUM INTO crea una copia coherente aunque la base de datos se esté usando
  snapshotDb: async (dest) => { await prisma.$executeRawUnsafe(`VACUUM INTO '${dest.replace(/'/g, "''")}'`); },
  uploadsDir: UPLOADS_DIR,
  logger,
});

// ============= PANEL DE ADMINISTRACIÓN (ver admin.ts) =============
registerAdminRoutes(app, {
  prisma, logger, jwtSecret: JWT_SECRET!, production: process.env.NODE_ENV === 'production',
  authenticateToken, isAdminUser,
  sendMail: transporter ? (m) => sendMailWithRetry(m) : null,
  teamEmail: moderationEmail,
  describeReportTarget, removeReportedContent, removeProduct, suspendUser, unsuspendUser, notifyModerationDecision,
  removeXp: (userId, xp) => removeXp(prisma, userId, xp),
  broadcast: async (content) => {
    const users = await prisma.user.findMany({ where: { suspendedAt: null }, select: { id: true } });
    for (let i = 0; i < users.length; i += 50) {
      await Promise.all(users.slice(i, i + 50).map((u) => notifyUser(u.id, 'ANNOUNCEMENT', content).catch(() => {})));
    }
    return users.length;
  },
});

app.get('/api/users/:id', authenticateToken, async (req: any, res: Response) => {
  try {
    const { id } = req.params;
    const viewerId = req.user.userId;
    if (id !== viewerId && (await isBlockedBetween(viewerId, id))) return res.status(404).json({ error: 'User not found' });
    const user = await prisma.user.findUnique({
      where: { id },
      include: {
        // Para otras personas solo cuentan los looks públicos (los privados no se ven en su perfil)
        _count: { select: { followers: true, following: true, products: true, looks: id === viewerId ? true : { where: { isPublic: true } } } },
        products: {
          where: { forSale: true },
          take: 6,
          include: { images: true },
          orderBy: { createdAt: 'desc' },
        },
        looks: {
          where: { isPublic: true },
          take: 6,
          include: { images: true, products: { include: { images: true } } },
          orderBy: { createdAt: 'desc' },
        },
      },
    });
    if (!user) return res.status(404).json({ error: 'User not found' });

    const {
      password: _, _count, email: _email, verificationToken: _vt, resetToken: _rt, resetTokenExpiry: _rte,
      birthDate: _bd, cycleTracking: _ct, googleSub: _gs, lastLoginAt: _ll, ...safe
    } = user as any;
    const isFollowing = await prisma.follow.findUnique({
      where: { followerId_followingId: { followerId: viewerId, followingId: id } },
    });
    const followRequest = await prisma.followRequest.findUnique({
      where: { requesterId_targetId: { requesterId: viewerId, targetId: id } },
      select: { id: true, status: true }
    });

    // Server-side access control: hide products/looks for private profiles if not following
    const canViewContent = safe.isProfilePublic !== false || !!isFollowing || id === viewerId;
    // Las prendas en venta son públicas (tienda); los looks dependen de la privacidad

    res.json({
      ...safe,
      products: safe.products,
      looks: canViewContent ? safe.looks : [],
      isProfilePublic: safe.isProfilePublic ?? true,
      followersCount: _count.followers,
      followingCount: _count.following,
      garmentCount: _count.products,
      lookCount: _count.looks,
      isFollowing: !!isFollowing,
      hasPendingRequest: followRequest?.status === 'pending',
      pendingRequestId: followRequest?.status === 'pending' ? followRequest.id : null,
    });
  } catch (error) {
    logger.error('Error fetching user profile', { error });
    res.status(500).json({ error: 'Error fetching user profile' });
  }
});

// ============= RETOS SEMANALES =============

const CHALLENGES_ROTATION = [
  { title: 'Color Block', description: 'Combina colores vibrantes en un solo look. Usa al menos 3 colores diferentes que contrasten entre sí de forma armoniosa.', reward: 50, tag: 'Color Block', tips: ['Combina al menos 3 colores bien distintos', 'Busca contraste entre prendas', 'Añade un accesorio neutro', 'La luz natural resalta los tonos'] },
  { title: 'Look Monocromático', description: 'Crea un outfit con una sola familia de color. Usa tonos similares y buena iluminación para que se aprecien los matices.', reward: 60, tag: 'Monocromo', tips: ['Usa tonos similares y buena iluminación', 'Varía texturas para evitar monotonía', 'Añade un accesorio en tono metalizado', 'Juega con claroscuros'] },
  { title: 'Street Style', description: 'Combina lo urbano con lo chic. Mezcla prendas casual con elegantes para un look de calle con personalidad.', reward: 50, tag: 'Street', tips: ['Mezcla prendas casual con elegantes', 'Las zapatillas blancas funcionan siempre', 'Añade una chaqueta estructurada', 'Busca fondos urbanos para la foto'] },
  { title: 'Retro Vibes', description: 'Busca inspiración vintage. Prendas de segunda mano, estampados clásicos y complementos que evoquen décadas pasadas.', reward: 55, tag: 'Retro', tips: ['Prendas de segunda mano o herencia', 'Estampados de los 70s u 80s', 'Complementos retro', 'Tono sepia en la foto'] },
  { title: 'Eco Friendly', description: 'Usa prendas sostenibles o recicladas. Materiales naturales, colores tierra y un enfoque consciente de la moda.', reward: 55, tag: 'Eco', tips: ['Materiales naturales o reciclados', 'Colores tierra y verdes', 'Muestra el entorno natural', 'Menos es más'] },
  { title: 'Noche de Gala', description: 'Un look elegante para una ocasión especial. Tejidos nobles, joyería sutil y un acabado impecable.', reward: 60, tag: 'Gala', tips: ['Tejidos nobles como seda o terciopelo', 'Joyas o bisutería elegante', 'Maquillaje acorde', 'Fondo oscuro para destacar'] },
  { title: 'Verano Tropical', description: 'Un look fresco y colorido para el verano. Estampados tropicales, colores vibrantes y tejidos ligeros.', reward: 55, tag: 'Verano', tips: ['Tejidos ligeros como lino o algodón', 'Colores vibrantes y estampados', 'Complementos de playa', 'Luz natural y fondo verde'] },
  { title: 'Otoño Boho', description: 'Looks bohemios con tonos tierra, capas y texturas naturales. Combina prendas holgadas con accesorios artesanales.', reward: 55, tag: 'Boho', tips: ['Capas y texturas naturales', 'Tonos tierra y naranjas', 'Accesorios artesanales', 'Fondo con hojas otoñales'] },
  { title: 'Minimalista Chic', description: 'Menos es más. Un look monocromático con líneas limpias y cortes precisos. La calidad sobre la cantidad.', reward: 60, tag: 'Minimalista', tips: ['Líneas limpias y cortes precisos', 'Paleta de colores neutros', 'Tejidos de calidad', 'Fondo minimalista'] },
  { title: 'Deportivo Elegante', description: 'Athleisure: combina prendas deportivas con toques elegantes para un look versátil y moderno.', reward: 50, tag: 'Sporty', tips: ['Mezcla deportivo con formal', 'Zapatillas blancas o clean', 'Tejidos técnicos', 'Energía y movimiento en la foto'] },
];

async function getChallengeWeekBounds(now: Date): Promise<{ monday: Date; sunday: Date }> {
  const dayOfWeek = now.getDay();
  const mondayOffset = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
  const monday = new Date(now);
  monday.setDate(now.getDate() + mondayOffset);
  monday.setHours(0, 0, 0, 0);
  const sunday = new Date(monday);
  sunday.setDate(monday.getDate() + 6);
  sunday.setHours(23, 59, 59, 999);
  return { monday, sunday };
}

app.get('/api/challenges/current', optionalAuth, async (req: Request, res: Response) => {
  try {
    const now = new Date();
    const { monday, sunday } = await getChallengeWeekBounds(now);

    let challenge = await prisma.weeklyChallenge.findFirst({
      where: {
        startDate: { gte: monday, lte: sunday },
        active: true
      },
      orderBy: { startDate: 'desc' }
    });

    if (!challenge) {
      challenge = await prisma.weeklyChallenge.findFirst({
        where: { startDate: { lte: now }, endDate: { gte: now }, active: true },
        orderBy: { startDate: 'desc' }
      });
    }

    if (!challenge) {
      const weekIndex = Math.floor(now.getTime() / 1000 / 60 / 60 / 24 / 7);
      const fallback = CHALLENGES_ROTATION[weekIndex % CHALLENGES_ROTATION.length];
      challenge = await prisma.weeklyChallenge.create({
        data: {
          title: fallback.title,
          description: fallback.description,
          reward: fallback.reward,
          tag: fallback.tag,
          startDate: monday,
          endDate: sunday,
          active: true,
        }
      });
    }

    res.json(challenge);
  } catch (error) {
    logger.error('Error fetching current challenge', { error });
    res.status(500).json({ error: 'Error fetching current challenge' });
  }
});

app.get('/api/challenges/my-submissions', authenticateToken, async (req: any, res: Response) => {
  try {
    const submissions = await prisma.challengeSubmission.findMany({
      where: { userId: req.user.userId },
      include: { challenge: true },
      orderBy: { createdAt: 'desc' }
    });
    res.json(submissions);
  } catch (error) {
    logger.error('Error fetching my submissions', { error });
    res.status(500).json({ error: 'Error fetching submissions' });
  }
});

app.get('/api/challenges/history', authenticateToken, async (req: any, res: Response) => {
  try {
    const now = new Date();
    const pastChallenges = await prisma.weeklyChallenge.findMany({
      where: { endDate: { lt: now } },
      include: {
        submissions: {
          where: { userId: req.user.userId },
          select: { id: true, imageUrl: true, description: true, verified: true, awarded: true, status: true, reason: true, createdAt: true }
        }
      },
      orderBy: { endDate: 'desc' },
      take: 50
    });
    const totalXp = pastChallenges.reduce((sum, c) => {
      const s = c.submissions[0];
      return sum + (s?.awarded ? c.reward : 0);
    }, 0);
    res.json({ challenges: pastChallenges, totalXp });
  } catch (error) {
    logger.error('Error fetching challenge history', { error });
    res.status(500).json({ error: 'Error fetching challenge history' });
  }
});

app.post('/api/challenges/submit', authenticateToken, upload.fields([{ name: 'image', maxCount: 1 }]), rejectExplicitImages, async (req: any, res: Response) => {
  try {
    const { challengeId, description } = req.body;
    if (!challengeId) return res.status(400).json({ error: 'Falta el ID del reto' });

    const challenge = await prisma.weeklyChallenge.findUnique({ where: { id: challengeId } });
    const challengeError = !challenge
      ? { status: 404, error: 'Reto no encontrado' }
      : (!challenge.active || challenge.endDate < new Date())
        ? { status: 400, error: 'Este reto ya no está activo' }
        : null;
    if (challengeError || !challenge) {
      const fs = req.files as { [fieldname: string]: Express.Multer.File[] } | undefined;
      safeUnlink(fs?.['image']?.[0]?.path);
      return res.status(challengeError?.status || 404).json({ error: challengeError?.error || 'Reto no encontrado' });
    }

    const existing = await prisma.challengeSubmission.findUnique({
      where: { userId_challengeId: { userId: req.user.userId, challengeId } }
    });
    if (existing) {
      const fs = req.files as { [fieldname: string]: Express.Multer.File[] } | undefined;
      safeUnlink(fs?.['image']?.[0]?.path);
      return res.status(400).json({ error: 'Ya participaste en este reto' });
    }

    const files = req.files as { [fieldname: string]: Express.Multer.File[] } | undefined;
    const imageFile = files?.['image']?.[0];

    if (!imageFile) {
      return res.status(400).json({ error: 'Debes subir una imagen para participar en el reto' });
    }

    const desc = (typeof description === 'string' ? description : '').trim();
    const descError = !desc
      ? 'Debes añadir una descripción de al menos 10 caracteres'
      : desc.length < 10
        ? 'La descripción debe tener al menos 10 caracteres'
        : desc.length > 500
          ? 'La descripción no puede superar los 500 caracteres'
          : null;
    if (descError) {
      safeUnlink(imageFile.path);
      return res.status(400).json({ error: descError });
    }

    // Revisión automática: foto real y nueva, no repetida, y que cumpla la regla de color del reto (si la tiene)
    const previous = await prisma.challengeSubmission.findMany({ where: { imageHash: { not: null } }, select: { imageHash: true }, orderBy: { createdAt: 'desc' }, take: 2000 });
    const review = await reviewChallengePhoto(imageFile.path, challenge.tag, previous.map((p) => p.imageHash!));
    if (!review.ok) {
      safeUnlink(imageFile.path);
      return res.status(422).json({ error: review.reason, code: 'challengeRejected' });
    }
    const storedName = await reencodeSingleImage(imageFile);
    if (!storedName) return res.status(400).json({ error: 'No se pudo procesar la imagen' });

    const submission = await prisma.challengeSubmission.create({
      data: {
        userId: req.user.userId,
        challengeId,
        imageUrl: `/api/uploads/${storedName}`,
        description: desc,
        verified: true,
        status: 'VALID',
        reason: review.reason,
        imageHash: review.hash,
        awarded: true,
      }
    });

    const xpResult = await awardXp(prisma, req.user.userId, challenge.reward);

    checkAndUnlockAchievements(prisma, req.user.userId, io).catch(e =>
      logger.warn('Failed to check achievements after challenge submit', { e })
    );

    res.status(201).json({
      ...submission,
      experiencePoints: xpResult.experiencePoints,
      level: xpResult.level,
      leveledUp: xpResult.leveledUp,
      validationMessage: null
    });
  } catch (error) {
    logger.error('Error submitting challenge', { error });
    res.status(500).json({ error: 'Error al participar en el reto' });
  }
});

app.delete('/api/challenges/submissions/:id', authenticateToken, async (req: any, res: Response) => {
  try {
    const submission = await prisma.challengeSubmission.findUnique({
      where: { id: req.params.id },
      include: { challenge: true }
    });
    if (!submission) return res.status(404).json({ error: 'Participación no encontrada' });
    if (submission.userId !== req.user.userId) return res.status(403).json({ error: 'No autorizado' });

    if (submission.awarded) {
      await removeXp(prisma, req.user.userId, submission.challenge.reward);
    }

    await prisma.challengeSubmission.delete({ where: { id: req.params.id } });
    if (isOwnUploadUrl(submission.imageUrl)) {
      safeUnlink(path.join(UPLOADS_DIR, path.basename(submission.imageUrl)));
    }
    res.json({ success: true });
  } catch (error) {
    logger.error('Error deleting challenge submission', { error });
    res.status(500).json({ error: 'Error al eliminar la participación' });
  }
});

app.post('/api/challenges/force-rotate', authenticateToken, async (req: any, res: Response) => {
  if (!(await isAdminUser(req.user.userId))) return res.status(403).json({ error: 'Admin only' });
  try {
    const now = new Date();
    const startOfToday = new Date(now);
    startOfToday.setHours(0, 0, 0, 0);
    const endOfWeek = new Date(startOfToday);
    endOfWeek.setDate(startOfToday.getDate() + 6);
    endOfWeek.setHours(23, 59, 59, 999);

    await prisma.weeklyChallenge.updateMany({
      where: { active: true },
      data: { active: false },
    });

    const challengeCount = await prisma.weeklyChallenge.count();
    const rotationIndex = challengeCount % CHALLENGES_ROTATION.length;
    const next = CHALLENGES_ROTATION[rotationIndex];

    const challenge = await prisma.weeklyChallenge.create({
      data: {
        title: next.title,
        description: next.description,
        reward: next.reward,
        tag: next.tag,
        startDate: startOfToday,
        endDate: endOfWeek,
        active: true,
      }
    });

    // Only delete submissions from previously active challenges, preserve historical data
    await prisma.challengeSubmission.deleteMany({
      where: { challenge: { active: true, id: { not: challenge.id } } },
    });

    res.json({ success: true, challenge });
  } catch (error) {
    logger.error('Error force-rotating challenge', { error });
    res.status(500).json({ error: 'Error al cambiar el reto' });
  }
});

// ============= GAMIFICACIÓN =============

app.get('/api/gamification/progress', authenticateToken, async (req: any, res: Response) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.user.userId },
      include: {
        achievements: { orderBy: { unlockedAt: 'desc' } },
        badges: { orderBy: { unlockedAt: 'desc' } },
        streak: true,
        _count: { select: { challengeSubmissions: true } },
      },
    });
    if (!user) return res.status(404).json({ error: 'Usuario no encontrado' });
    const xp = user.experiencePoints || 0;
    const level = user.level || 1;
    const progress = xpProgress(xp, level);
    res.json({
      experiencePoints: xp,
      level,
      xpCurrent: progress.current,
      xpNeeded: progress.needed,
      xpPercentage: Math.round(progress.percentage),
      streak: user.streak ? { loginCount: user.streak.loginCount, lastDate: user.streak.lastDate } : { loginCount: 0, lastDate: null },
      achievements: user.achievements || [],
      badges: user.badges || [],
      challengeCount: user._count.challengeSubmissions || 0,
    });
  } catch (error) {
    logger.error('Error fetching gamification progress', { error });
    res.status(500).json({ error: 'Error al cargar progreso' });
  }
});

app.get('/api/gamification/achievements', authenticateToken, async (req: any, res: Response) => {
  try {
    const userAchs = await prisma.userAchievement.findMany({
      where: { userId: req.user.userId },
      select: { achievementKey: true, unlockedAt: true },
    });
    const unlockedMap = new Map(userAchs.map(a => [a.achievementKey, a.unlockedAt]));
    const all = ACHIEVEMENTS.map(a => ({
      ...a,
      unlocked: unlockedMap.has(a.key),
      unlockedAt: unlockedMap.get(a.key) || null,
    }));
    res.json(all);
  } catch (error) {
    logger.error('Error fetching achievements', { error });
    res.status(500).json({ error: 'Error al cargar logros' });
  }
});

app.get('/api/gamification/badges', authenticateToken, async (req: any, res: Response) => {
  try {
    const userBgs = await prisma.userBadge.findMany({
      where: { userId: req.user.userId },
      select: { badgeKey: true, unlockedAt: true },
    });
    const unlockedMap = new Map(userBgs.map(b => [b.badgeKey, b.unlockedAt]));
    const all = BADGES.map(b => ({
      ...b,
      unlocked: unlockedMap.has(b.key),
      unlockedAt: unlockedMap.get(b.key) || null,
    }));
    res.json(all);
  } catch (error) {
    logger.error('Error fetching badges', { error });
    res.status(500).json({ error: 'Error al cargar insignias' });
  }
});

app.post('/api/gamification/check-achievements', authenticateToken, async (req: any, res: Response) => {
  try {
    // checkAndUnlockAchievements ya otorga el XP y emite los eventos de socket
    const newlyUnlocked = await checkAndUnlockAchievements(prisma, req.user.userId, io);
    res.json({ newlyUnlocked });
  } catch (error) {
    logger.error('Error checking achievements', { error });
    res.status(500).json({ error: 'Error al verificar logros' });
  }
});

app.post('/api/gamification/login', authenticateToken, async (req: any, res: Response) => {
  try {
    const streakResult = await updateStreak(prisma, req.user.userId);
    let xpAwarded = 0;
    if (streakResult.updated) {
      await awardXp(prisma, req.user.userId, XP_VALUES.dailyLogin);
      xpAwarded = XP_VALUES.dailyLogin;
    }
    const badges = await checkAndUnlockBadges(prisma, req.user.userId, streakResult.count);
    res.json({ streakCount: streakResult.count, xpAwarded, newBadges: badges });
  } catch (error) {
    logger.error('Error processing login', { error });
    res.status(500).json({ error: 'Error al procesar inicio de sesión' });
  }
});

// ============= TRENDS =============
// Titulares de Vogue y GQ: solo titular, revista, fecha y enlace (ver fashionTrends.ts)
app.get('/api/trends', async (_req: Request, res: Response) => {
  try {
    res.json(await magazineHeadlines.get());
  } catch (error) {
    logger.error('Error al leer los titulares de moda', { error });
    res.status(500).json({ error: 'No se pudieron cargar las tendencias' });
  }
});

// "Ideas con esta prenda": combinaciones con el propio armario (y piezas dibujadas si faltan) + looks públicos de la
// comunidad con una prenda parecida. El armario solo se usa para quien lo pide (ver outfitIdeas.ts).
// "Recrea este look con tu armario": ideas a partir de la palabra de la semana de una foto de inspiración
app.get('/api/ideas/keyword', authenticateToken, async (req: any, res: Response) => {
  try {
    const word = String(req.query.word || '').slice(0, 40);
    const mine = await prisma.product.findMany({
      where: { userId: req.user.userId, isWashing: false, forSale: false },
      select: { id: true, name: true, category: true, color: true, images: { take: 1, select: { url: true } } },
      take: 500,
    });
    const result = ideasForKeyword(word, mine.map((p) => ({ id: p.id, name: p.name, category: p.category, color: p.color, image: p.images[0]?.url ?? null })));
    if (!result) return res.status(400).json({ error: 'No hay ideas para esa tendencia' });
    res.json(result);
  } catch (error) {
    logger.error('Error al calcular ideas de una tendencia', { error });
    res.status(500).json({ error: 'No se pudieron calcular las ideas' });
  }
});

app.get('/api/ideas/garment/:id', authenticateToken, async (req: any, res: Response) => {
  try {
    const me: string = req.user.userId;
    const mine = await prisma.product.findMany({
      where: { userId: me, isWashing: false },
      select: { id: true, name: true, category: true, color: true, forSale: true, images: { take: 1, select: { url: true } } },
      take: 500,
    });
    const base = mine.find((p) => p.id === req.params.id);
    if (!base) return res.status(404).json({ error: 'Prenda no encontrada' });
    const toItem = (p: (typeof mine)[number]) => ({ id: p.id, name: p.name, category: p.category, color: p.color, image: p.images[0]?.url ?? null });
    const ideas = buildIdeas(toItem(base), mine.filter((p) => !p.forSale).map(toItem));

    // Inspiración: looks públicos (adultos, perfiles públicos, sin bloqueos) con una prenda del mismo tipo y familia de color
    const slot = slotOf(base.category);
    const family = colorFamily(base.color);
    const blocks = await prisma.block.findMany({ where: { OR: [{ blockerId: me }, { blockedId: me }] }, select: { blockerId: true, blockedId: true } });
    const hidden = [me, ...blocks.map((b) => (b.blockerId === me ? b.blockedId : b.blockerId))];
    const adultBorn = new Date(); adultBorn.setFullYear(adultBorn.getFullYear() - 18);
    const looks = await prisma.look.findMany({
      // Respeta "Mostrar mis looks en Tendencias" (oposición, RGPD art. 21), como el tablero
      where: { isPublic: true, userId: { notIn: hidden }, user: { isProfilePublic: true, suspendedAt: null, hideFromTrends: false, birthDate: { lte: adultBorn } }, images: { some: {} } },
      select: { id: true, title: true, userId: true, user: { select: { name: true } }, images: { take: 1, select: { url: true } }, products: { select: { category: true, color: true } }, _count: { select: { likes: true } } },
      orderBy: { createdAt: 'desc' },
      take: 300,
    });
    const community = looks
      .filter((l) => l.products.some((p) => slotOf(p.category) === slot && (!family || colorFamily(p.color) === family)))
      .sort((a, b) => b._count.likes - a._count.likes)
      .slice(0, 6)
      .map((l) => ({ id: l.id, title: l.title, image: l.images[0]?.url ?? null, likes: l._count.likes, userId: l.userId, userName: l.user.name }));
    res.json({ garment: toItem(base), ideas, community });
  } catch (error) {
    logger.error('Error al calcular ideas con una prenda', { error });
    res.status(500).json({ error: 'No se pudieron calcular las ideas' });
  }
});

// Lo que se lleva en la comunidad (looks públicos), sin las cuentas bloqueadas con quien lo pide. Caché de 10 min.
const communityCache = { at: 0, data: null as CommunityTrends | null };
app.get('/api/trends/community', authenticateToken, async (req: any, res: Response) => {
  try {
    const me: string = req.user.userId;
    const blocks = await prisma.block.findMany({ where: { OR: [{ blockerId: me }, { blockedId: me }] }, select: { blockerId: true, blockedId: true } });
    const hidden = blocks.map((b) => (b.blockerId === me ? b.blockedId : b.blockerId));
    if (hidden.length === 0 && communityCache.data && Date.now() - communityCache.at < 10 * 60 * 1000) return res.json(communityCache.data);
    const headlines = await magazineHeadlines.get().catch(() => []);
    const data = await communityTrends(prisma, hidden, headlines.map((h) => h.title));
    if (hidden.length === 0) { communityCache.data = data; communityCache.at = Date.now(); }
    res.json(data);
  } catch (error) {
    logger.error('Error al calcular las tendencias de la comunidad', { error });
    res.status(500).json({ error: 'No se pudieron cargar las tendencias' });
  }
});

// Fotos de inspiración de Unsplash con las palabras de la semana (las imágenes las carga el dispositivo desde Unsplash
// solo cuando la persona lo decide; aquí solo se devuelven las URL y el crédito).
app.get('/api/trends/inspiration', authenticateToken, async (_req: any, res: Response) => {
  try {
    let keywords = communityCache.data?.keywords;
    if (!keywords) {
      const headlines = await magazineHeadlines.get().catch(() => []);
      keywords = (await communityTrends(prisma, [], headlines.map((h) => h.title))).keywords;
    }
    res.json({ photos: await inspirationPhotos(keywords) });
  } catch (error) {
    logger.error('Error al cargar la inspiración de Unsplash', { error });
    res.json({ photos: [] });
  }
});


// ============= PLANNER =============

app.get('/api/planner/:userId', authenticateToken, async (req: any, res: Response) => {
  try {
    if (req.params.userId !== 'me' && req.params.userId !== req.user.userId) {
      return res.status(403).json({ error: 'Not authorized' });
    }
    const userId = req.user.userId;
    const entries = await prisma.plannerEntry.findMany({
      where: { userId },
      include: { look: { include: { images: true, products: { include: { images: true } } } } }
    });
    res.json(entries);
  } catch (error) {
    logger.error('Error occurred', { error });
    res.status(500).json({ error: 'Error fetching planner' });
  }
});

app.post('/api/planner', authenticateToken, validate(plannerSchema), async (req: any, res: Response) => {
  try {
    const { date, lookId, eventNote } = req.body;
    // El planner siempre es del usuario autenticado (antes se aceptaba userId del cliente)
    const targetUserId = req.user.userId;
    if (lookId) {
      const ownLook = await prisma.look.findFirst({ where: { id: lookId, userId: targetUserId }, select: { id: true } });
      if (!ownLook) return res.status(400).json({ error: 'Look no válido' });
    }

    // Get previous entry to handle look change
    const previousEntry = await prisma.plannerEntry.findUnique({
      where: { userId_date: { userId: targetUserId, date } },
      include: { look: { include: { products: true } } }
    });

    const entry = await prisma.plannerEntry.upsert({
      where: { userId_date: { userId: targetUserId, date } },
      update: { lookId: lookId || null, eventNote },
      create: { date, lookId: lookId || null, eventNote, userId: targetUserId },
      include: { look: { include: { images: true, products: { include: { images: true } } } } }
    });

    // Decrement usage count for previous look's garments (if look changed)
    const lookChanged = (previousEntry?.lookId || null) !== (lookId || null);
    if (previousEntry?.lookId && lookChanged && previousEntry.look) {
      await prisma.product.updateMany({
        where: { id: { in: previousEntry.look.products.map(p => p.id) }, usageCount: { gt: 0 } },
        data: { usageCount: { decrement: 1 } }
      });
    }

    // Increment usage count only when the look actually changes (evita inflar el contador al editar la nota)
    if (lookId && lookChanged) {
      const look = await prisma.look.findUnique({ where: { id: lookId }, include: { products: true } });
      if (look) {
        await prisma.product.updateMany({
          where: { id: { in: look.products.map(p => p.id) } },
          data: { usageCount: { increment: 1 }, lastWorn: new Date() }
        });
      }
    }

    res.json(entry);
    // XP sólo al planificar un día nuevo (evita farmear XP re-guardando)
    if (!previousEntry) awardPoints(prisma, targetUserId, 'planner').catch(e => logger.warn('awardPoints failed', { e }));
  } catch (error) {
    logger.error('Error occurred', { error });
    res.status(500).json({ error: 'Error updating planner' });
  }
});

app.delete('/api/planner/:date', authenticateToken, async (req: any, res: Response) => {
  try {
    const existing = await prisma.plannerEntry.findUnique({
      where: { userId_date: { userId: req.user.userId, date: req.params.date } },
      include: { look: { include: { products: true } } }
    });
    if (!existing) return res.status(404).json({ error: 'Entrada no encontrada' });
    if (existing.look?.products?.length) {
      await prisma.product.updateMany({
        where: { id: { in: existing.look.products.map(p => p.id) }, usageCount: { gt: 0 } },
        data: { usageCount: { decrement: 1 } }
      });
    }
    await prisma.plannerEntry.delete({ where: { userId_date: { userId: req.user.userId, date: req.params.date } } });
    res.json({ success: true });
  } catch (error) {
    logger.error('Error occurred', { error });
    res.status(500).json({ error: 'Error deleting planner entry' });
  }
});

// ============= TRIPS =============

app.get('/api/trips/:userId', authenticateToken, async (req: any, res: Response) => {
  try {
    if (req.params.userId !== 'me' && req.params.userId !== req.user.userId) {
      return res.status(403).json({ error: 'Not authorized' });
    }
    const userId = req.user.userId;
    const trips = await prisma.trip.findMany({
      where: { userId },
      include: { items: true, garments: { include: { product: { include: { images: true } } } } },
      orderBy: { dateStart: 'asc' }
    });
    const mapped = trips.map(trip => ({
      ...trip,
      garments: trip.garments.map(g => g.product)
    }));
    res.json(mapped);
  } catch (error) {
    logger.error('Error occurred', { error });
    res.status(500).json({ error: 'Error fetching trips' });
  }
});

app.post('/api/trips', authenticateToken, validate(tripSchema), async (req: any, res: Response) => {
  try {
    const { destination, dateStart, dateEnd, items, garmentIds } = req.body;
    const isoRe = /^\d{4}-\d{2}-\d{2}$/;
    if (isoRe.test(dateStart) && isoRe.test(dateEnd) && dateEnd < dateStart) return res.status(400).json({ error: 'La fecha de vuelta debe ser posterior a la de ida' });
    const ownGarments = await ownProductIds(garmentIds, req.user.userId);
    const garmentsData = ownGarments.length > 0
      ? { garments: { create: ownGarments.map((id: string) => ({ productId: id })) } }
      : {};
    const trip = await prisma.trip.create({
      data: {
        destination, dateStart, dateEnd, userId: req.user.userId,
        items: { create: items ? items.map((i: any) => ({ label: i.label, checked: i.checked || false, isEssential: i.isEssential || false })) : [] },
        ...garmentsData
      },
      include: { items: true, garments: { include: { product: { include: { images: true } } } } }
    });
    res.status(201).json({
      ...trip,
      garments: trip.garments.map(g => g.product)
    });
  } catch (error) {
    logger.error('Error occurred', { error });
    res.status(500).json({ error: 'Error creating trip' });
  }
});

app.put('/api/trips/:id', authenticateToken, validate(tripSchema), async (req: any, res: Response) => {
  try {
    const existing = await prisma.trip.findUnique({ where: { id: req.params.id } });
    if (!existing || existing.userId !== req.user.userId) return res.status(403).json({ error: 'Not authorized' });
    const { destination, dateStart, dateEnd, garmentIds } = req.body;
    const updateData: any = {
      ...(destination && { destination }),
      ...(dateStart && { dateStart }),
      ...(dateEnd && { dateEnd })
    };
    const newStart = dateStart || existing.dateStart;
    const newEnd = dateEnd || existing.dateEnd;
    const isoRe = /^\d{4}-\d{2}-\d{2}$/;
    if (isoRe.test(newStart) && isoRe.test(newEnd) && newEnd < newStart) return res.status(400).json({ error: 'La fecha de vuelta debe ser posterior a la de ida' });
    if (Array.isArray(garmentIds)) {
      const ownGarments = await ownProductIds(garmentIds, req.user.userId);
      updateData.garments = {
        deleteMany: {},
        create: ownGarments.map((id: string) => ({ productId: id }))
      };
    }
    const trip = await prisma.trip.update({
      where: { id: req.params.id },
      data: updateData,
      include: { items: true, garments: { include: { product: { include: { images: true } } } } }
    });
    res.json({
      ...trip,
      garments: trip.garments.map(g => g.product)
    });
  } catch (error) {
    logger.error('Error occurred', { error });
    res.status(500).json({ error: 'Error updating trip' });
  }
});

app.delete('/api/trips/:id', authenticateToken, async (req: any, res: Response) => {
  try {
    const existing = await prisma.trip.findUnique({ where: { id: req.params.id } });
    if (!existing || existing.userId !== req.user.userId) return res.status(403).json({ error: 'Not authorized' });
    await prisma.trip.delete({ where: { id: req.params.id } });
    res.json({ success: true });
  } catch (error) {
    logger.error('Error occurred', { error });
    res.status(500).json({ error: 'Error deleting trip' });
  }
});

app.put('/api/trips/:tripId/items/:itemId', authenticateToken, async (req: any, res: Response) => {
  try {
    const trip = await prisma.trip.findUnique({ where: { id: req.params.tripId } });
    if (!trip || trip.userId !== req.user.userId) return res.status(403).json({ error: 'Not authorized' });
    const { checked, label, isEssential } = req.body;
    const existingItem = await prisma.tripItem.findFirst({ where: { id: req.params.itemId, tripId: trip.id } });
    if (!existingItem) return res.status(404).json({ error: 'Item not found' });
    const item = await prisma.tripItem.update({
      where: { id: existingItem.id },
      data: {
        ...(typeof checked === 'boolean' && { checked }),
        ...(typeof label === 'string' && label.trim() && { label: label.trim().slice(0, 120) }),
        ...(typeof isEssential === 'boolean' && { isEssential }),
      }
    });
    res.json(item);
  } catch (error) {
    logger.error('Error occurred', { error });
    res.status(500).json({ error: 'Error updating trip item' });
  }
});

app.post('/api/trips/:tripId/items', authenticateToken, async (req: any, res: Response) => {
  try {
    const trip = await prisma.trip.findUnique({ where: { id: req.params.tripId } });
    if (!trip || trip.userId !== req.user.userId) return res.status(403).json({ error: 'Not authorized' });
    const label = typeof req.body.label === 'string' ? req.body.label.trim().slice(0, 120) : '';
    if (!label) return res.status(400).json({ error: 'Label required' });
    const item = await prisma.tripItem.create({
      data: { label, isEssential: req.body.isEssential === true, tripId: req.params.tripId }
    });
    res.json(item);
  } catch (error) {
    logger.error('Error occurred', { error });
    res.status(500).json({ error: 'Error adding trip item' });
  }
});

app.delete('/api/trips/:tripId/items/:itemId', authenticateToken, async (req: any, res: Response) => {
  try {
    const trip = await prisma.trip.findUnique({ where: { id: req.params.tripId } });
    if (!trip || trip.userId !== req.user.userId) return res.status(403).json({ error: 'Not authorized' });
    const deleted = await prisma.tripItem.deleteMany({ where: { id: req.params.itemId, tripId: trip.id } });
    if (deleted.count === 0) return res.status(404).json({ error: 'Item not found' });
    res.json({ success: true });
  } catch (error) {
    logger.error('Error occurred', { error });
    res.status(500).json({ error: 'Error deleting trip item' });
  }
});

// ============= NOTIFICATIONS =============

app.get('/api/notifications', authenticateToken, async (req: any, res: Response) => {
  try {
    const notifications = await prisma.notification.findMany({
      where: { userId: req.user.userId },
      orderBy: { createdAt: 'desc' },
      take: 50
    });
    res.json(notifications);
  } catch (error) {
    logger.error('Error fetching notifications', { error });
    res.status(500).json({ error: 'Error fetching notifications' });
  }
});

app.put('/api/notifications/read-all', authenticateToken, async (req: any, res: Response) => {
  try {
    await prisma.notification.updateMany({
      where: { userId: req.user.userId, isRead: false },
      data: { isRead: true }
    });
    res.json({ success: true });
  } catch (error) {
    logger.error('Error marking all notifications read', { error });
    res.status(500).json({ error: 'Error updating notifications' });
  }
});

app.put('/api/notifications/:id/read', authenticateToken, async (req: any, res: Response) => {
  try {
    const { id } = req.params;
    const notification = await prisma.notification.findUnique({ where: { id } });
    if (!notification || notification.userId !== req.user.userId) return res.status(403).json({ error: 'Not authorized' });

    const updated = await prisma.notification.update({
      where: { id },
      data: { isRead: true }
    });
    res.json(updated);
  } catch (error) {
    logger.error('Error marking notification read', { error });
    res.status(500).json({ error: 'Error updating notification' });
  }
});

// ============= CHAT =============

app.get('/api/chat/conversations', authenticateToken, async (req: any, res: Response) => {
  try {
    const userId = req.user.userId;
    const convBlocked = await getBlockedIds(userId);
    const conversations = await prisma.conversation.findMany({
      where: {
        participants: { some: { userId } },
        ...(convBlocked.length ? { NOT: { participants: { some: { userId: { in: convBlocked } } } } } : {})
      },
      include: {
        participants: { include: { user: { select: { id: true, name: true, avatar: true } } } },
        messages: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          include: { sender: { select: { id: true, name: true, avatar: true } } }
        }
      },
      orderBy: { updatedAt: 'desc' }
    });
    // Compute otherUser server-side so client always has the name
    const result = conversations.map(c => {
      const other = c.participants.find(p => p.userId !== userId);
      const otherUser = other?.user ? { id: other.user.id, name: other.user.name, avatar: other.user.avatar } : null;
      return { ...c, otherUser };
    });
    res.json(result);
  } catch (error) {
    logger.error('Error fetching conversations', { error });
    res.status(500).json({ error: 'Error fetching conversations' });
  }
});

// ============= ADULTO RESPONSABLE (menores 14-17) =============
// El menor indica el correo de un adulto con cuenta en Estilo Vivo (verificada y mayor de edad). El adulto recibe
// aviso y correo; al aceptar, autoriza la compraventa y puede retirarla cuando quiera.

const guardianUser = { select: { id: true, name: true, avatar: true, email: true } };

async function notifyUser(userId: string, type: string, content: string, relatedId?: string) {
  const notification = await prisma.notification.create({ data: { type, content, userId, relatedId: relatedId ?? null } });
  io.to(`user_${userId}`).emit('notification', notification);
  void sendPushForNotification(prisma, notification);
}

/** Retira la venta de las prendas de un menor (al revocar o desactivar la autorización). */
async function unlistMinorProducts(minorId: string) {
  await prisma.product.updateMany({ where: { userId: minorId, forSale: true }, data: { forSale: false } });
}

app.get('/api/guardian', authenticateToken, async (req: any, res: Response) => {
  try {
    const [asMinor, asGuardian] = await Promise.all([
      prisma.guardianLink.findUnique({ where: { minorId: req.user.userId }, include: { guardian: guardianUser } }),
      prisma.guardianLink.findMany({ where: { guardianId: req.user.userId }, include: { minor: { select: { id: true, name: true, avatar: true } } }, orderBy: { createdAt: 'desc' } }),
    ]);
    res.json({
      asMinor: asMinor ? { id: asMinor.id, status: asMinor.status, marketplaceAllowed: asMinor.marketplaceAllowed, guardian: { id: asMinor.guardian.id, name: asMinor.guardian.name, avatar: asMinor.guardian.avatar, email: asMinor.guardian.email } } : null,
      asGuardian: asGuardian.map((l) => ({ id: l.id, status: l.status, marketplaceAllowed: l.marketplaceAllowed, minor: l.minor })),
    });
  } catch (error) {
    logger.error('Error al leer adulto responsable', { error });
    res.status(500).json({ error: 'Error al cargar los datos' });
  }
});

app.post('/api/guardian/request', authenticateToken, async (req: any, res: Response) => {
  try {
    const email = typeof req.body?.email === 'string' ? normalizeEmail(req.body.email) : '';
    if (!email) return res.status(400).json({ error: 'Indica el correo del adulto responsable' });
    const me = await prisma.user.findUnique({ where: { id: req.user.userId }, select: { id: true, name: true, birthDate: true } });
    if (!me || !isMinorDate(me.birthDate)) return res.status(400).json({ error: 'Solo las cuentas de menores de edad necesitan un adulto responsable' });
    const guardian = (await findUsersByEmail(email))[0];
    if (!guardian) return res.status(404).json({ error: 'No hay ninguna cuenta con ese correo. Pide a tu familiar que se registre en Estilo Vivo y vuelve a intentarlo.', code: 'guardianNotFound' });
    if (guardian.id === me.id) return res.status(400).json({ error: 'No puedes ser tu propio adulto responsable' });
    if (!guardian.isVerified) return res.status(400).json({ error: 'Esa cuenta aún no ha confirmado su correo', code: 'guardianNotVerified' });
    if (!isAdultDate(guardian.birthDate)) return res.status(400).json({ error: 'El adulto responsable debe ser mayor de edad (y tener su fecha de nacimiento en su perfil)', code: 'guardianNotAdult' });

    const link = await prisma.guardianLink.upsert({
      where: { minorId: me.id },
      create: { minorId: me.id, guardianId: guardian.id },
      update: { guardianId: guardian.id, status: 'PENDING', marketplaceAllowed: false },
    });
    await unlistMinorProducts(me.id);
    await notifyUser(guardian.id, 'GUARDIAN_REQUEST', `${me.name} te pide que seas su adulto responsable en Estilo Vivo`, link.id);
    if (transporter) {
      const url = getEmailFriendlyUrl('/profile?tab=settings&guardian=1');
      void sendMailWithRetry({
        to: guardian.email,
        subject: `${me.name} te pide autorización en Estilo Vivo`,
        text: `${me.name} (menor de edad) te ha indicado como su adulto responsable en Estilo Vivo. Si lo aceptas, podrá comprar y vender ropa de segunda mano en la app. Revísalo aquí: ${url}`,
        html: renderEmail({
          preheader: `${me.name} te ha indicado como su adulto responsable`,
          eyebrow: 'Adulto responsable',
          headline: `*${me.name}* te pide autorización`,
          intro: `${me.name} es menor de edad y te ha indicado como su adulto responsable en Estilo Vivo. Si aceptas, podrá comprar y vender ropa de segunda mano en la app. Podrás retirar el permiso cuando quieras desde Ajustes.`,
          cta: { label: 'Revisar la solicitud', url },
          note: 'Si no conoces a esta persona, ignora este correo: no se activará nada.',
          fallbackUrl: url,
          reason: REASON_ACCOUNT,
          baseUrl: emailBaseUrl(),
        }),
      }).catch((error: any) => logger.error('No se pudo enviar el correo al adulto responsable', { error }));
    }
    res.status(201).json({ id: link.id, status: link.status, marketplaceAllowed: link.marketplaceAllowed, guardian: { id: guardian.id, name: guardian.name, avatar: guardian.avatar, email: guardian.email } });
  } catch (error) {
    logger.error('Error al pedir adulto responsable', { error });
    res.status(500).json({ error: 'No se pudo enviar la solicitud' });
  }
});

app.post('/api/guardian/:id/approve', authenticateToken, async (req: any, res: Response) => {
  try {
    const link = await prisma.guardianLink.findUnique({ where: { id: req.params.id }, include: { guardian: { select: { name: true } } } });
    if (!link || link.guardianId !== req.user.userId) return res.status(404).json({ error: 'Solicitud no encontrada' });
    const updated = await prisma.guardianLink.update({ where: { id: link.id }, data: { status: 'APPROVED', marketplaceAllowed: true } });
    await notifyUser(link.minorId, 'GUARDIAN_APPROVED', `${link.guardian.name} ha aceptado ser tu adulto responsable: ya puedes comprar y vender`, link.id);
    res.json({ id: updated.id, status: updated.status, marketplaceAllowed: updated.marketplaceAllowed });
  } catch (error) {
    logger.error('Error al aprobar adulto responsable', { error });
    res.status(500).json({ error: 'No se pudo aprobar' });
  }
});

app.post('/api/guardian/:id/marketplace', authenticateToken, async (req: any, res: Response) => {
  try {
    const allowed = req.body?.allowed === true || req.body?.allowed === 'true';
    const link = await prisma.guardianLink.findUnique({ where: { id: req.params.id }, include: { guardian: { select: { name: true } } } });
    if (!link || link.guardianId !== req.user.userId || link.status !== 'APPROVED') return res.status(404).json({ error: 'Vínculo no encontrado' });
    const updated = await prisma.guardianLink.update({ where: { id: link.id }, data: { marketplaceAllowed: allowed } });
    if (!allowed) await unlistMinorProducts(link.minorId);
    await notifyUser(link.minorId, 'GUARDIAN_UPDATED', allowed
      ? `${link.guardian.name} te ha permitido comprar y vender`
      : `${link.guardian.name} ha pausado tu permiso para comprar y vender`, link.id);
    res.json({ id: updated.id, status: updated.status, marketplaceAllowed: updated.marketplaceAllowed });
  } catch (error) {
    logger.error('Error al cambiar permiso de compraventa', { error });
    res.status(500).json({ error: 'No se pudo guardar' });
  }
});

app.delete('/api/guardian/:id', authenticateToken, async (req: any, res: Response) => {
  try {
    const link = await prisma.guardianLink.findUnique({ where: { id: req.params.id } });
    if (!link || (link.guardianId !== req.user.userId && link.minorId !== req.user.userId)) return res.status(404).json({ error: 'Vínculo no encontrado' });
    await prisma.guardianLink.delete({ where: { id: link.id } });
    await unlistMinorProducts(link.minorId);
    const other = link.guardianId === req.user.userId ? link.minorId : link.guardianId;
    await notifyUser(other, 'GUARDIAN_REMOVED', link.guardianId === req.user.userId
      ? 'Tu adulto responsable ha retirado el vínculo: la compraventa queda desactivada'
      : 'Un menor ha quitado tu vínculo como adulto responsable', link.id);
    res.json({ success: true });
  } catch (error) {
    logger.error('Error al quitar adulto responsable', { error });
    res.status(500).json({ error: 'No se pudo quitar el vínculo' });
  }
});

/** Reglas de menores para una conversación existente (otro participante + si es sobre una prenda). */
async function conversationChatAllowed(conversationId: string, userId: string): Promise<boolean> {
  const conv = await prisma.conversation.findUnique({ where: { id: conversationId }, select: { itemId: true, participants: { select: { userId: true } } } });
  const other = conv?.participants.find((p) => p.userId !== userId)?.userId;
  if (!conv || !other) return true;
  return chatAllowed(prisma, userId, other, Boolean(conv.itemId));
}

app.post('/api/chat/conversations', authenticateToken, validate(conversationSchema), async (req: any, res: Response) => {
  try {
    // Accept both targetUserId (frontend) and otherUserId (legacy)
    const { targetUserId, otherUserId, itemId, itemTitle, itemImage, initialMessage } = req.body;
    const recipientId = targetUserId || otherUserId;
    if (!recipientId) return res.status(400).json({ error: 'targetUserId required' });
    if (recipientId === req.user.userId) return res.status(400).json({ error: 'Cannot chat with yourself' });
    const recipient = await prisma.user.findUnique({ where: { id: recipientId }, select: { id: true } });
    if (!recipient) return res.status(404).json({ error: 'Usuario no encontrado' });
    if (await isBlockedBetween(req.user.userId, recipientId)) return res.status(403).json({ error: 'No puedes enviar mensajes a este usuario' });
    if (!(await chatAllowed(prisma, req.user.userId, recipientId, Boolean(itemId)))) {
      return res.status(403).json({ error: MARKETPLACE_ERRORS.minorChat, code: 'minorChat' });
    }
    const safeItemImage = itemImage && (isOwnUploadUrl(itemImage) || /^https:\/\//.test(itemImage)) ? itemImage : null;

    let whereClause: any = {
      AND: [
        { participants: { some: { userId: req.user.userId } } },
        { participants: { some: { userId: recipientId } } }
      ]
    };
    if (itemId) whereClause.AND.push({ itemId });

    const existing = await prisma.conversation.findFirst({
      where: whereClause,
      include: { participants: { include: { user: { select: { id: true, name: true, avatar: true } } } } }
    });

    if (existing) return res.json({ id: existing.id, ...existing });

    const conversation = await prisma.conversation.create({
      data: {
        itemId: itemId || null,
        itemTitle: itemTitle ? String(itemTitle).slice(0, 200) : null,
        itemImage: safeItemImage,
        itemOwnerId: recipientId,
        participants: { create: [{ userId: req.user.userId }, { userId: recipientId }] },
        ...(initialMessage ? {
          messages: { create: [{ senderId: req.user.userId, content: initialMessage }] }
        } : {})
      },
      include: { participants: { include: { user: { select: { id: true, name: true, avatar: true } } } } }
    });

    // Emit initial message via socket so recipient sees it in real-time
    if (initialMessage) {
      const senderUser = await prisma.user.findUnique({ where: { id: req.user.userId }, select: { id: true, name: true, avatar: true } });
      const msgWithSender = {
        id: `init_${conversation.id}_${Date.now()}`,
        conversationId: conversation.id,
        senderId: req.user.userId,
        content: initialMessage,
        createdAt: conversation.createdAt,
        sender: senderUser,
      };
      io.to(`user_${recipientId}`).emit('new_message', msgWithSender);
      // Igual que en POST /messages: el destinatario recibe aviso (campana, socket y push)
      try {
        const notification = await prisma.notification.create({
          data: {
            type: 'CHAT',
            content: `${senderUser?.name ?? 'Alguien'} te ha enviado un mensaje`,
            userId: recipientId,
            relatedId: conversation.id,
          }
        });
        io.to(`user_${recipientId}`).emit('notification', notification);
        void sendPushForNotification(prisma, notification);
      } catch (e) {
        logger.error('Error creating chat notification', { e });
      }
    }

    res.status(201).json({ id: conversation.id, ...conversation });
  } catch (error) {
    logger.error('Error creating conversation', { error });
    res.status(500).json({ error: 'Error creating conversation' });
  }
});

app.get('/api/chat/conversations/:id/messages', authenticateToken, async (req: any, res: Response) => {
  try {
    const { id } = req.params;
    const participation = await prisma.conversationParticipant.findUnique({
      where: { conversationId_userId: { conversationId: id, userId: req.user.userId } }
    });
    if (!participation) return res.status(403).json({ error: 'Not authorized' });
    if (await conversationHasBlocked(id, req.user.userId)) return res.status(404).json({ error: 'Conversación no encontrada' });

    const messages = await prisma.message.findMany({
      where: { conversationId: id },
      include: { sender: { select: { id: true, name: true, avatar: true } } },
      orderBy: { createdAt: 'desc' },
      take: 500,
    });
    messages.reverse();
    res.json(messages);
  } catch (error) {
    logger.error('Error fetching messages', { error });
    res.status(500).json({ error: 'Error fetching messages' });
  }
});

app.post('/api/chat/upload', authenticateToken, upload.single('image'), rejectExplicitImages, async (req: any, res: Response) => {
  try {
    const file = req.file;
    if (!file) return res.status(400).json({ error: 'No image provided' });
    const storedName = await reencodeSingleImage(file);
    if (!storedName) return res.status(400).json({ error: 'No se pudo procesar la imagen' });
    res.json({ imageUrl: `/api/uploads/${storedName}` });
  } catch (error) {
    logger.error('Error uploading chat image', { error });
    res.status(500).json({ error: 'Error uploading image' });
  }
});

/**
 * Entrega un mensaje ya guardado: tiempo real (socket), notificación en la campana y push al móvil.
 * Los mensajes de chat NO envían correo (decisión de producto). Se ejecuta tras responder al emisor.
 */
const deliverChatMessage = async (message: any, conversationId: string, senderId: string) => {
  try {
    const others = await prisma.conversationParticipant.findMany({ where: { conversationId, userId: { not: senderId } }, select: { userId: true } });
    for (const p of others) io.to(`user_${p.userId}`).emit('new_message', message);
    for (const p of others) {
      const notification = await prisma.notification.create({
        data: { type: 'CHAT', content: `${message.sender.name} te ha enviado un mensaje`, userId: p.userId, relatedId: conversationId }
      });
      io.to(`user_${p.userId}`).emit('notification', notification);
      void sendPushForNotification(prisma, notification);
    }
  } catch (error: any) {
    logger.error('Error delivering chat message', { conversationId, error: error?.message });
  }
};

app.post('/api/chat/conversations/:id/messages', authenticateToken, validate(messageSchema), async (req: any, res: Response) => {
  try {
    const conversationId = req.params.id;
    const { content, imageUrl, productId } = req.body;
    if (!content && !imageUrl) return res.status(400).json({ error: 'content or imageUrl required' });
    if (imageUrl && !isOwnUploadUrl(imageUrl)) return res.status(400).json({ error: 'Invalid imageUrl' });

    // Comprobaciones en paralelo (antes iban una detrás de otra)
    const [participation, blocked] = await Promise.all([
      prisma.conversationParticipant.findUnique({ where: { conversationId_userId: { conversationId, userId: req.user.userId } } }),
      conversationHasBlocked(conversationId, req.user.userId),
    ]);
    if (!participation) return res.status(403).json({ error: 'Not authorized' });
    if (blocked) return res.status(403).json({ error: 'No puedes enviar mensajes a este usuario' });
    if (!(await conversationChatAllowed(conversationId, req.user.userId))) return res.status(403).json({ error: MARKETPLACE_ERRORS.minorChat, code: 'minorChat' });

    // Se guarda y se confirma YA; el aviso al otro participante va después (no hace esperar a quien envía)
    const [message] = await prisma.$transaction([
      prisma.message.create({
        data: { conversationId, content: content || '', imageUrl: imageUrl || null, productId: productId || null, senderId: req.user.userId },
        include: { sender: { select: { id: true, name: true, avatar: true } } }
      }),
      prisma.conversation.update({ where: { id: conversationId }, data: { updatedAt: new Date() } }),
    ]);
    res.status(201).json(message);
    void deliverChatMessage(message, conversationId, req.user.userId);
  } catch (error) {
    logger.error('Error sending message', { error });
    res.status(500).json({ error: 'Error sending message' });
  }
});

app.post('/api/chat/messages', authenticateToken, validate(messageSchema), async (req: any, res: Response) => {
  try {
    const { conversationId, content, imageUrl, productId } = req.body;
    if (!content && !imageUrl) return res.status(400).json({ error: 'content or imageUrl required' });
    if (imageUrl && !isOwnUploadUrl(imageUrl)) return res.status(400).json({ error: 'Invalid imageUrl' });
    const [participant, blocked] = await Promise.all([
      prisma.conversationParticipant.findFirst({ where: { conversationId, userId: req.user.userId } }),
      conversationHasBlocked(conversationId, req.user.userId),
    ]);
    if (!participant) return res.status(403).json({ error: 'Not a participant in this conversation' });
    if (blocked) return res.status(403).json({ error: 'No puedes enviar mensajes a este usuario' });
    if (!(await conversationChatAllowed(conversationId, req.user.userId))) return res.status(403).json({ error: MARKETPLACE_ERRORS.minorChat, code: 'minorChat' });
    const [message] = await prisma.$transaction([
      prisma.message.create({
        data: { conversationId, content: content || '', senderId: req.user.userId, imageUrl: imageUrl || null, productId: productId || null },
        include: { sender: { select: { id: true, name: true, avatar: true } } }
      }),
      prisma.conversation.update({ where: { id: conversationId }, data: { updatedAt: new Date() } }),
    ]);
    res.status(201).json(message);
    void deliverChatMessage(message, conversationId, req.user.userId);
  } catch (error) {
    logger.error('Error sending message', { error });
    res.status(500).json({ error: 'Error sending message' });
  }
});

// ============= STATS =============

app.get('/api/stats', authenticateToken, async (req: any, res: Response) => {
  try {
    const userId = req.user.userId;
    const [garmentCount, lookCount, salesCount, tripsCount, totalUsage] = await Promise.all([
      prisma.product.count({ where: { userId } }),
      prisma.look.count({ where: { userId } }),
      prisma.product.count({ where: { userId, forSale: true } }),
      prisma.trip.count({ where: { userId } }),
      prisma.product.aggregate({ where: { userId }, _sum: { usageCount: true } }),
    ]);

    const mostWorn = await prisma.product.findFirst({
      where: { userId }, orderBy: { usageCount: 'desc' }, include: { images: true }
    });
    const leastWorn = await prisma.product.findMany({
      where: { userId, usageCount: { lt: 2 } }, include: { images: true }, take: 5
    });

    res.json({
      garmentCount, lookCount, salesCount, tripsCount,
      totalUsage: totalUsage._sum.usageCount || 0,
      mostWorn, leastWornCount: leastWorn.length, leastWorn
    });
  } catch (error) {
    logger.error('Error occurred', { error });
    res.status(500).json({ error: 'Error fetching stats' });
  }
});

// ============= STORIES =============

const STORIES_DIR = path.join(UPLOADS_DIR, 'stories');
if (!existsSync(STORIES_DIR)) {
  mkdirSync(STORIES_DIR, { recursive: true });
}

const storyStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, STORIES_DIR),
  filename: (req, file, cb) => {
    cb(null, `story-${Date.now()}-${crypto.randomBytes(8).toString('hex')}${MIME_EXT[file.mimetype] || '.bin'}`);
  },
});
const storyUpload = multer({ storage: storyStorage, limits: { fileSize: 10 * 1024 * 1024 }, fileFilter: imageFileFilter });

// ============= VOTACIONES "¿Cuál me pongo?" =============
// Dos looks propios; al crear la votación ambos pasan a ser públicos (la persona lo acepta en la app).
// Los resultados solo se ven tras votar, si eres quien la creó o cuando ha terminado (para no influir en el voto).
const POLL_MAX_ACTIVE = 3;
const pollCreateSchema = z.object({
  question: z.string().trim().min(3, { error: 'Escribe una pregunta (mínimo 3 caracteres)' }).max(140, { error: 'Máximo 140 caracteres' }),
  lookAId: z.string().trim().min(1).max(100),
  lookBId: z.string().trim().min(1).max(100),
  hours: z.number().int().min(1).max(72).optional(),
});
const pollVoteSchema = z.object({ choice: z.number().int().min(0).max(1) });
const pollLimiter = userKeyLimiter(parseInt(process.env.POLL_RATE_MAX || '10', 10), 24 * 60 * 60 * 1000, 'Has creado muchas votaciones hoy. Inténtalo mañana.');
const pollLookSelect = {
  select: {
    id: true, title: true,
    images: { take: 1, select: { url: true } },
    products: { take: 4, select: { images: { take: 1, select: { url: true } } } },
  },
} as const;
const pollInclude = {
  user: { select: { id: true, name: true, avatar: true } },
  lookA: pollLookSelect,
  lookB: pollLookSelect,
  votes: { select: { choice: true, userId: true } },
} as const;
const lookPieces = (l: any): string[] => (l?.products || []).map((p: any) => p.images?.[0]?.url).filter(Boolean).slice(0, 4);
const pollDto = (p: any, viewerId?: string) => {
  const counts = [0, 0];
  let myVote: number | null = null;
  for (const v of p.votes) {
    counts[v.choice] = (counts[v.choice] || 0) + 1;
    if (viewerId && v.userId === viewerId) myVote = v.choice;
  }
  const ended = new Date(p.endsAt).getTime() <= Date.now();
  const isMine = !!viewerId && p.userId === viewerId;
  const showResults = ended || isMine || myVote !== null;
  return {
    id: p.id, question: p.question, endsAt: p.endsAt, createdAt: p.createdAt, user: p.user,
    ended, isMine, myVote, total: showResults ? counts[0] + counts[1] : null,
    options: [p.lookA, p.lookB].map((l: any, i: number) => ({
      lookId: l.id, title: l.title,
      imageUrl: l.images?.[0]?.url || null,
      pieces: lookPieces(l),
      votes: showResults ? counts[i] : null,
    })),
  };
};

app.get('/api/polls', optionalAuth, async (req: any, res: Response) => {
  try {
    const viewerId: string | undefined = req.user?.userId;
    const blocked = await getBlockedIds(viewerId);
    const followingIds = viewerId
      ? (await prisma.follow.findMany({ where: { followerId: viewerId }, select: { followingId: true } })).map(f => f.followingId)
      : [];
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000); // también las terminadas en las últimas 24 h
    const polls = await prisma.poll.findMany({
      where: {
        endsAt: { gt: since },
        ...notBlocked(blocked),
        lookA: { isPublic: true },
        lookB: { isPublic: true },
        user: { suspendedAt: null },
        OR: [
          { user: { isProfilePublic: true } },
          ...(viewerId ? [{ userId: viewerId }, { userId: { in: followingIds } }] : []),
        ],
      },
      include: pollInclude,
      orderBy: { createdAt: 'desc' },
      take: 30,
    });
    // Primero las abiertas que aún no has votado, después las votadas/propias y al final las terminadas
    const rank = (d: ReturnType<typeof pollDto>) => (d.ended ? 2 : d.myVote !== null || d.isMine ? 1 : 0);
    const items = polls.map(p => pollDto(p, viewerId)).sort((a, b) => rank(a) - rank(b));
    res.json(items);
  } catch (error) {
    logger.error('Error fetching polls', { error });
    res.status(500).json({ error: 'No se pudieron cargar las votaciones' });
  }
});

app.post('/api/polls', authenticateToken, pollLimiter, validate(pollCreateSchema), async (req: any, res: Response) => {
  try {
    const userId: string = req.user.userId;
    const { question, lookAId, lookBId, hours } = req.body;
    if (lookAId === lookBId) return res.status(400).json({ error: 'Elige dos looks distintos' });
    const own = await prisma.look.count({ where: { id: { in: [lookAId, lookBId] }, userId } });
    if (own !== 2) return res.status(400).json({ error: 'Solo puedes usar tus propios looks' });
    const active = await prisma.poll.count({ where: { userId, endsAt: { gt: new Date() } } });
    if (active >= POLL_MAX_ACTIVE) return res.status(400).json({ error: `Puedes tener como máximo ${POLL_MAX_ACTIVE} votaciones abiertas a la vez` });
    await prisma.look.updateMany({ where: { id: { in: [lookAId, lookBId] }, userId }, data: { isPublic: true } });
    const poll = await prisma.poll.create({
      data: { question, lookAId, lookBId, userId, endsAt: new Date(Date.now() + (hours || 24) * 60 * 60 * 1000) },
      include: pollInclude,
    });
    logger.info('Poll created', { pollId: poll.id, userId });
    res.status(201).json(pollDto(poll, userId));
  } catch (error) {
    logger.error('Error creating poll', { error });
    res.status(500).json({ error: 'No se pudo crear la votación' });
  }
});

app.post('/api/polls/:id/vote', authenticateToken, validate(pollVoteSchema), async (req: any, res: Response) => {
  try {
    const userId: string = req.user.userId;
    const poll = await prisma.poll.findUnique({ where: { id: String(req.params.id) }, select: { id: true, userId: true, endsAt: true } });
    if (!poll || (await isBlockedBetween(userId, poll.userId))) return res.status(404).json({ error: 'Esta votación ya no existe' });
    if (poll.userId === userId) return res.status(400).json({ error: 'No puedes votar en tu propia votación' });
    if (poll.endsAt.getTime() <= Date.now()) return res.status(400).json({ error: 'Esta votación ya ha terminado' });
    const { choice } = req.body;
    await prisma.pollVote.upsert({
      where: { pollId_userId: { pollId: poll.id, userId } },
      create: { pollId: poll.id, userId, choice },
      update: { choice },
    });
    const full = await prisma.poll.findUnique({ where: { id: poll.id }, include: pollInclude });
    res.json(pollDto(full, userId));
  } catch (error) {
    logger.error('Error voting poll', { error });
    res.status(500).json({ error: 'No se pudo registrar tu voto' });
  }
});

app.delete('/api/polls/:id', authenticateToken, async (req: any, res: Response) => {
  try {
    const userId: string = req.user.userId;
    const id = String(req.params.id);
    const poll = await prisma.poll.findUnique({ where: { id }, select: { userId: true } });
    if (!poll) return res.status(404).json({ error: 'Esta votación ya no existe' });
    if (poll.userId !== userId && !(await isAdminUser(userId))) return res.status(403).json({ error: 'No puedes borrar esta votación' });
    await prisma.poll.delete({ where: { id } });
    res.json({ ok: true });
  } catch (error) {
    logger.error('Error deleting poll', { error });
    res.status(500).json({ error: 'No se pudo borrar la votación' });
  }
});

app.get('/api/stories', optionalAuth, async (req: any, res: Response) => {
  try {
    const viewerId: string | undefined = req.user?.userId;
    const followingIds = viewerId
      ? (await prisma.follow.findMany({ where: { followerId: viewerId }, select: { followingId: true } })).map(f => f.followingId)
      : [];
    const storyBlocked = await getBlockedIds(viewerId);
    const stories = await prisma.story.findMany({
      where: {
        expiresAt: { gt: new Date() },
        ...notBlocked(storyBlocked),
        OR: [
          { user: { isProfilePublic: true } },
          ...(viewerId ? [{ userId: viewerId }, { userId: { in: followingIds } }] : []),
        ],
      },
      include: { user: { select: { id: true, name: true, avatar: true } } },
      orderBy: { createdAt: 'desc' },
    });
    res.json(stories);
  } catch (error) {
    logger.error('Error fetching stories', { error });
    res.status(500).json({ error: 'Error fetching stories' });
  }
});

app.post('/api/stories', authenticateToken, storyUpload.single('image'), rejectExplicitImages, async (req: any, res: Response) => {
  try {
    const { type, text } = req.body;
    const file = req.file;
    let imageUrl: string | null = null;

    if (type !== 'image' && type !== 'text') {
      safeUnlink(file?.path);
      return res.status(400).json({ error: 'Tipo de historia inválido' });
    }
    const cleanText = typeof text === 'string' ? text.trim().slice(0, 500) : '';

    if (type === 'image' && file) {
      const storedName = await reencodeSingleImage(file, STORIES_DIR);
      if (!storedName) return res.status(400).json({ error: 'No se pudo procesar la imagen' });
      imageUrl = `/api/uploads/stories/${storedName}`;
    } else if (type === 'image' && isOwnUploadUrl(req.body.imageUrl)) {
      imageUrl = req.body.imageUrl;
    } else if (type === 'image') {
      return res.status(400).json({ error: 'Falta la imagen de la historia' });
    } else if (!cleanText) {
      safeUnlink(file?.path);
      return res.status(400).json({ error: 'La historia no puede estar vacía' });
    } else {
      safeUnlink(file?.path);
    }

    const expiresAt = new Date(Date.now() + 1000 * 60 * 60 * 24);

    const story = await prisma.story.create({
      data: {
        userId: req.user.userId,
        type,
        text: cleanText || null,
        imageUrl,
        expiresAt,
      },
      include: { user: { select: { id: true, name: true, avatar: true } } },
    });

    res.status(201).json(story);
    awardXp(prisma, req.user.userId, XP_VALUES.publishStory).catch(() => {});
  } catch (error) {
    logger.error('Error creating story', { error });
    res.status(500).json({ error: 'Error creating story' });
  }
});

app.post('/api/stories/:id/view', authenticateToken, async (req: any, res: Response) => {
  try {
    const existingStory = await prisma.story.findUnique({ where: { id: req.params.id }, select: { userId: true } });
    if (!existingStory) return res.status(404).json({ error: 'Historia no encontrada' });
    if (existingStory.userId !== req.user.userId && (await isBlockedBetween(req.user.userId, existingStory.userId))) return res.status(404).json({ error: 'Historia no encontrada' });
    // Las visitas propias no cuentan
    if (existingStory.userId === req.user.userId) return res.json({ success: true });
    const story = await prisma.story.update({
      where: { id: req.params.id },
      data: { views: { increment: 1 } },
      select: { id: true, views: true },
    });
    res.json(story);
  } catch (error) {
    logger.error('Error incrementing story views', { error });
    res.status(500).json({ error: 'Error incrementing story views' });
  }
});

app.post('/api/stories/:id/reaction', authenticateToken, async (req: any, res: Response) => {
  try {
    const { emoji } = req.body;
    if (typeof emoji !== 'string' || !emoji.trim() || [...emoji].length > 4) return res.status(400).json({ error: 'Emoji requerido' });

    const story = await prisma.story.findUnique({
      where: { id: req.params.id },
      include: { user: { select: { id: true, name: true, avatar: true } } },
    });
    if (!story) return res.status(404).json({ error: 'Historia no encontrada' });
    if (story.userId !== req.user.userId && (await isBlockedBetween(req.user.userId, story.userId))) return res.status(404).json({ error: 'Historia no encontrada' });

    // Cannot react to own story
    if (story.userId === req.user.userId) {
      return res.status(200).json({ message: null, conversationId: null });
    }
    if (!(await chatAllowed(prisma, req.user.userId, story.userId, false))) {
      return res.status(403).json({ error: MARKETPLACE_ERRORS.minorChat, code: 'minorChat' });
    }

    const reactor = await prisma.user.findUnique({
      where: { id: req.user.userId },
      select: { id: true, name: true, avatar: true },
    });
    if (!reactor) return res.status(404).json({ error: 'Usuario no encontrado' });

    // Find or create conversation
    let conversation = await prisma.conversation.findFirst({
      where: {
        AND: [
          { participants: { some: { userId: req.user.userId } } },
          { participants: { some: { userId: story.userId } } },
        ],
        itemId: null,
      },
      include: { participants: { include: { user: { select: { id: true, name: true, avatar: true } } } } },
    });

    if (!conversation) {
      conversation = await prisma.conversation.create({
        data: {
          participants: { create: [{ userId: req.user.userId }, { userId: story.userId }] },
        },
        include: { participants: { include: { user: { select: { id: true, name: true, avatar: true } } } } },
      });
    }

    // Send message with reaction including reactor name
    const storyRef = story.imageUrl ? 'una foto' : (story.text ? `"${story.text.slice(0, 60)}"` : 'tu historia');
    const messageContent = `${reactor.name} reaccionó ${emoji} a tu historia: ${storyRef}`;

    const message = await prisma.message.create({
      data: {
        conversationId: conversation.id,
        senderId: req.user.userId,
        content: messageContent,
        storyId: story.id,
        storyThumb: story.imageUrl ?? null,
      },
      include: { sender: { select: { id: true, name: true, avatar: true } } },
    });

    try { await prisma.conversation.update({ where: { id: conversation.id }, data: { updatedAt: new Date() } }); } catch (e) { logger.error('Error updating conversation updatedAt', { e }); }

    try { io.to(`user_${story.userId}`).emit('new_message', message); } catch (e) { logger.error('Error emitting new_message', { e }); }

    // Notify story author
    if (story.userId !== req.user.userId) {
      try {
        const notification = await prisma.notification.create({
          data: {
            type: 'STORY_REACTION',
            content: `${reactor.name} reaccionó ${emoji} a tu historia`,
            userId: story.userId,
            relatedId: conversation.id,
          }
        });
        try { io.to(`user_${story.userId}`).emit('notification', notification); } catch (e) { logger.error('Error emitting notification', { e }); }
        void sendPushForNotification(prisma, notification);
      } catch (e) { logger.error('Error creating notification', { e }); }
    }

    awardXp(prisma, req.user.userId, XP_VALUES.storyReaction).catch((e) => { logger.error('Error awarding XP for story reaction', { e }); });
    // (el XP por reacción es de 1 punto; el rate limit general evita abusos)

    res.status(201).json({ message, conversationId: conversation.id });
  } catch (error: any) {
    logger.error('Error reacting to story', { error: error?.message || error, stack: error?.stack });
    res.status(500).json({ error: 'Error al reaccionar a la historia' });
  }
});

app.delete('/api/stories/:id', authenticateToken, async (req: any, res: Response) => {
  try {
    const { id } = req.params;
    const story = await prisma.story.findUnique({ where: { id } });
    if (!story) return res.status(404).json({ error: 'Historia no encontrada' });
    if (story.userId !== req.user.userId) return res.status(403).json({ error: 'No autorizado' });
    await prisma.story.delete({ where: { id } });
    if (story.imageUrl?.startsWith('/api/uploads/stories/')) {
      safeUnlink(path.join(STORIES_DIR, path.basename(story.imageUrl)));
    }
    res.json({ success: true });
  } catch (error) {
    logger.error('Error deleting story', { error });
    res.status(500).json({ error: 'Error al eliminar la historia' });
  }
});

// ============= FRONTEND SPA =============

const frontendPath = NODE_ENV === 'production'
  ? path.join(__dirname, '../public')
  : path.join(__dirname, '../../dist');

// Modelos de recorte de ropa (MediaPipe, Apache 2.0) con un nombre fijo para la app Android.
// La web los empaqueta con un nombre con huella (assets/<modelo>-<hash>.tflite); aquí se busca el actual.
const MODEL_FILES = new Set(['selfie_multiclass_256x256', 'magic_touch']);
const modelPathCache = new Map<string, string>();
app.get('/models/:name', (req: Request, res: Response) => {
  const base = String(req.params.name || '').replace(/\.tflite$/, '');
  if (!MODEL_FILES.has(base)) return res.status(404).end();
  let file = modelPathCache.get(base);
  if (!file || !existsSync(file)) {
    const dir = path.join(frontendPath, 'assets');
    const found = existsSync(dir) ? readdirSync(dir).find(f => f.startsWith(`${base}-`) && f.endsWith('.tflite')) : undefined;
    if (!found) return res.status(404).end();
    file = path.join(dir, found);
    modelPathCache.set(base, file);
  }
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Cache-Control', 'public, max-age=604800');
  res.sendFile(file);
});

if (NODE_ENV === 'production') {
  app.use(express.static(frontendPath, {
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('.js') || filePath.endsWith('.mjs')) {
        res.setHeader('Content-Type', 'application/javascript');
      } else if (filePath.endsWith('.wasm')) {
        res.setHeader('Content-Type', 'application/wasm');
      } else if (filePath.endsWith('.css')) {
        res.setHeader('Content-Type', 'text/css');
      }
      const basename = filePath.split('/').pop() || '';
      if (basename === 'sw.js' || basename.startsWith('workbox-') || basename === 'registerSW.js') {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
      } else if (filePath.includes('/assets/')) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      }
    }
  }));
  app.get('*', (req: Request, res: Response) => {
    if (!req.path.startsWith('/api') && !req.path.match(/\.(js|mjs|css|wasm|png|jpg|jpeg|gif|svg|ico|json|woff|woff2|ttf|eot)$/)) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
      res.sendFile(path.join(frontendPath, 'index.html'));
    } else {
      res.status(404).end();
    }
  });
}

app.use((err: any, req: Request, res: Response, next: NextFunction) => {
  logger.error('Unhandled error', { error: err.message, path: req.path });
  res.status(err.status || 500).json({ error: 'Internal server error' });
});

// Inicialización del servidor
const startServer = async () => {
  try {
    await prisma.$connect();
    // Attempt to automatically fix schema on startup
    try {
      logger.info('Running startup database schema checks...');
      try {
        await prisma.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN "experiencePoints" INTEGER NOT NULL DEFAULT 0;`);
      } catch (e: any) {
        if (!String(e.message).toLowerCase().includes('duplicate column')) {
          throw e;
        }
      }
      try {
        await prisma.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN "level" INTEGER NOT NULL DEFAULT 1;`);
      } catch (e: any) {
        if (!String(e.message).toLowerCase().includes('duplicate column')) {
          throw e;
        }
      }
      try {
        await prisma.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN "suspendedAt" DATETIME;`);
      } catch (e: any) {
        if (!String(e.message).toLowerCase().includes('duplicate column')) {
          throw e;
        }
      }
      const tableChecks = [
        `CREATE TABLE IF NOT EXISTS "UserAchievement" ("id" TEXT NOT NULL PRIMARY KEY, "userId" TEXT NOT NULL, "achievementKey" TEXT NOT NULL, "title" TEXT NOT NULL, "description" TEXT NOT NULL, "icon" TEXT NOT NULL, "xpReward" INTEGER NOT NULL DEFAULT 0, "unlockedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "UserAchievement_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE);`,
        `CREATE TABLE IF NOT EXISTS "UserBadge" ("id" TEXT NOT NULL PRIMARY KEY, "userId" TEXT NOT NULL, "badgeKey" TEXT NOT NULL, "title" TEXT NOT NULL, "description" TEXT NOT NULL, "icon" TEXT NOT NULL, "unlockedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "UserBadge_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE);`,
        `CREATE TABLE IF NOT EXISTS "UserStreak" ("id" TEXT NOT NULL PRIMARY KEY, "userId" TEXT NOT NULL UNIQUE, "loginCount" INTEGER NOT NULL DEFAULT 0, "lastDate" DATETIME, CONSTRAINT "UserStreak_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE);`,
        `CREATE UNIQUE INDEX IF NOT EXISTS "UserAchievement_userId_achievementKey_key" ON "UserAchievement" ("userId", "achievementKey");`,
        `CREATE UNIQUE INDEX IF NOT EXISTS "UserBadge_userId_badgeKey_key" ON "UserBadge" ("userId", "badgeKey");`,
        `CREATE INDEX IF NOT EXISTS "UserAchievement_userId_idx" ON "UserAchievement" ("userId");`,
        `CREATE INDEX IF NOT EXISTS "UserBadge_userId_idx" ON "UserBadge" ("userId");`,
        `CREATE TABLE IF NOT EXISTS "PushToken" ("id" TEXT NOT NULL PRIMARY KEY, "token" TEXT NOT NULL, "platform" TEXT NOT NULL DEFAULT 'android', "userId" TEXT NOT NULL, "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" DATETIME NOT NULL, CONSTRAINT "PushToken_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE);`,
        `CREATE UNIQUE INDEX IF NOT EXISTS "PushToken_token_key" ON "PushToken" ("token");`,
        `CREATE INDEX IF NOT EXISTS "PushToken_userId_idx" ON "PushToken" ("userId");`,
        // "Continuar con Google" y último acceso (por si `prisma db push` no llegó a aplicarlos)
        `ALTER TABLE "User" ADD COLUMN "googleSub" TEXT;`,
        `CREATE UNIQUE INDEX IF NOT EXISTS "User_googleSub_key" ON "User" ("googleSub");`,
        `ALTER TABLE "User" ADD COLUMN "lastLoginAt" DATETIME;`,
      ];
      for (const sql of tableChecks) {
        try { await prisma.$executeRawUnsafe(sql); } catch (e: any) {
          if (!String(e.message).toLowerCase().includes('duplicate column')) logger.warn('Table creation warning', { error: e.message });
        }
      }
      logger.info('Database gamification schema checks passed.');
      // Participaciones antiguas que se quedaron 'pendientes de revisión' (ya recibieron sus puntos): se dan por revisadas
      try {
        const fixed = await prisma.challengeSubmission.updateMany({ where: { status: 'PENDING' }, data: { status: 'VALID', verified: true, reason: 'Revisado automáticamente: ¡reto superado!' } });
        if (fixed.count) logger.info('Retos pendientes marcados como revisados', { count: fixed.count });
      } catch (e: any) { logger.warn('No se pudieron revisar los retos pendientes', { error: e.message }); }
    } catch (schemaError: any) {
      logger.warn('Schema startup checks could not be completed cleanly', { error: schemaError.message });
    }

    await initPush();
    // Carga el detector de fotos íntimas en segundo plano (la primera subida no espera a la carga)
    void warmUpNsfw();
    setBlockedUploadRecorder((e) => prisma.blockedUpload.create({ data: e }).then(() => undefined));
    const purge = () => purgeOldAdminData(prisma).catch((error) => logger.error('Error al limpiar datos antiguos del panel', { error }));
    void purge();
    setInterval(purge, 24 * 3600 * 1000).unref();

    httpServer.listen(PORT, '0.0.0.0', () => {
      logger.info(`Server running on port ${PORT} in ${NODE_ENV} mode`);
      logger.info(`Uploads directory config: ${UPLOADS_DIR}`);
      const dbUrl = process.env.DATABASE_URL || 'file:./dev.db';
      const isAbsolute = dbUrl.includes('/app/data');
      logger.info(`Database URL path: ${dbUrl.replace(/\/[^/]+\//, '/.../')}`);
      logger.info(`Database persistent: ${isAbsolute ? 'YES (/app/data mounted)' : 'NO (relative path - data will be lost on restart!)'}`);
    });
  } catch (error) {
    logger.error('Failed to start server:', error);
    process.exit(1);
  }
};

export { app, startServer };

const isMain = process.argv[1]
  ? pathToFileURL(process.argv[1]).href === import.meta.url
  : false;

if (isMain) {
  startServer();
}

const shutdown = async (signal: string) => {
  logger.info(`Received ${signal}, shutting down gracefully...`);
  await prisma.$disconnect();
  httpServer.close(() => {
    logger.info('HTTP server closed');
    process.exit(0);
  });
};

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

process.on('unhandledRejection', (reason, promise) => {
  logger.error('Unhandled Rejection at:', { promise, reason: String(reason) });
});

process.on('uncaughtException', (err) => {
  logger.error('Uncaught Exception', { error: err.message, stack: err.stack });
  shutdown('uncaughtException');
});
