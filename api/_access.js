"use strict";

const { createHash, createHmac, randomBytes, timingSafeEqual } = require("node:crypto");

const COOKIE_NAME = "classifier_session";
const SESSION_SECONDS = 8 * 60 * 60;
const requestWindows = new Map();

function configured() {
  return Boolean(process.env.AUTH_PASSWORD && (process.env.APP_SESSION_SECRET || "").length >= 32);
}

function passwordMatches(password) {
  if (typeof password !== "string" || password.length > 1024 || !configured()) return false;
  const digest = value => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(password), digest(process.env.AUTH_PASSWORD));
}

function signature(value) {
  const key = createHmac("sha256", process.env.APP_SESSION_SECRET).update(process.env.AUTH_PASSWORD).digest();
  return createHmac("sha256", key).update(value).digest();
}

function sessionCookie(req, authenticated) {
  let value = "";
  if (authenticated) {
    const expiration = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
    const data = expiration + "." + randomBytes(16).toString("base64url");
    value = data + "." + signature(data).toString("base64url");
  }

  const secure = process.env.VERCEL_ENV === "production" || process.env.VERCEL_ENV === "preview"
    || req.headers["x-forwarded-proto"] === "https";
  return COOKIE_NAME + "=" + value + "; Path=/; HttpOnly; SameSite=Strict"
    + (secure ? "; Secure" : "") + "; Max-Age=" + (authenticated ? SESSION_SECONDS : 0);
}

function getSession(req) {
  if (!configured()) return null;
  const cookie = (req.headers.cookie || "").split(/;\s*/).find(part => part.startsWith(COOKIE_NAME + "="));
  if (!cookie) return null;
  const raw = cookie.slice(COOKIE_NAME.length + 1);
  const match = /^(\d{10})\.([\w-]{22})\.([\w-]{43})$/.exec(raw);
  if (!match || Number(match[1]) <= Math.floor(Date.now() / 1000)) return null;
  const expected = signature(match[1] + "." + match[2]);
  const supplied = Buffer.from(match[3], "base64url");
  return timingSafeEqual(expected, supplied) ? match[2] : null;
}

function sameOrigin(req) {
  if (req.headers["sec-fetch-site"] === "cross-site") return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const url = new URL(origin);
    const protocol = req.headers["x-forwarded-proto"] || (req.socket?.encrypted ? "https" : "http");
    return url.protocol === protocol + ":" && url.host === req.headers.host;
  } catch {
    return false;
  }
}

function requireSession(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (!sameOrigin(req)) {
    res.status(403).json({ error: "Origen de solicitud no permitido." });
    return null;
  }
  if (!configured()) {
    res.status(503).json({ error: "El acceso al clasificador aún no está configurado." });
    return null;
  }
  const session = getSession(req);
  if (!session) {
    res.status(401).json({ error: "Inicia sesión para continuar.", code: "SESSION_REQUIRED" });
  }
  return session;
}

function limitRequests(res, key, max, windowSeconds) {
  const now = Date.now();
  if (requestWindows.size >= 1024) {
    for (const [id, entry] of requestWindows) {
      if (entry.until <= now) requestWindows.delete(id);
    }
  }
  let entry = requestWindows.get(key);
  if (!entry || entry.until <= now) {
    if (requestWindows.size < 4096 || entry) {
      entry = { count: 0, until: now + windowSeconds * 1000 };
      requestWindows.set(key, entry);
    }
  }
  if (!entry || entry.count >= max) {
    res.setHeader("Retry-After", String(entry ? Math.max(1, Math.ceil((entry.until - now) / 1000)) : windowSeconds));
    res.status(429).json({ error: "Demasiadas solicitudes. Espera antes de volver a intentar." });
    return false;
  }
  entry.count++;
  return true;
}

module.exports = { configured, getSession, limitRequests, passwordMatches, requireSession, sameOrigin, sessionCookie };
