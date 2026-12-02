"use strict";

const { configured, getSession, limitRequests, passwordMatches, sameOrigin, sessionCookie } = require("./_access");

function status(authenticated) {
  return {
    configured: configured(),
    authenticated,
    providers: {
      openrouter: Boolean(process.env.OPENROUTER_API_KEY),
      google: Boolean(process.env.GEMINI_API_KEY)
    }
  };
}

module.exports = function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (!sameOrigin(req)) return res.status(403).json({ error: "Origen de solicitud no permitido." });
  if (req.method === "GET") return res.status(200).json(status(Boolean(getSession(req))));
  if (req.method === "DELETE") {
    res.setHeader("Set-Cookie", sessionCookie(req, false));
    return res.status(200).json(status(false));
  }
  if (req.method !== "POST") {
    res.setHeader("Allow", "GET, POST, DELETE");
    return res.status(405).json({ error: "Método no permitido." });
  }
  if (!configured()) return res.status(503).json({ error: "El acceso al clasificador aún no está configurado." });

  const ip = req.headers["x-vercel-forwarded-for"] || req.socket?.remoteAddress || "local";
  if (!limitRequests(res, "login:" + ip, 10, 300)) return;
  if (!passwordMatches(req.body?.password)) return res.status(401).json({ error: "Contraseña incorrecta." });

  res.setHeader("Set-Cookie", sessionCookie(req, true));
  return res.status(200).json(status(true));
};
