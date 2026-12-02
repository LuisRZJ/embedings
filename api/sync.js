"use strict";

/* ============================================================
   Vercel Serverless Function: api/sync.js
   Custodia GITHUB_TOKEN, GITHUB_REPO y GITHUB_BRANCH.
   Sin dependencias externas.
   ============================================================ */

const DEFAULT_PATH = "backup/clasificador-data.json";
const DEFAULT_BRANCH = "main";
const { limitRequests, requireSession } = require("./_access");

function safeBackup(data) {
  if (!data || typeof data.settings !== "object" || !data.settings || !Array.isArray(data.categories)) {
    throw new Error("Formato de respaldo no válido.");
  }

  const settings = {};
  for (const field of ["primaryProvider", "model", "genModel", "googleModel", "googleGenModel", "dimensions", "mode", "inputType"]) {
    if (typeof data.settings[field] === "string") settings[field] = data.settings[field];
  }
  if (typeof data.settings.autoBackup === "boolean") settings.autoBackup = data.settings.autoBackup;
  const date = value => typeof value === "string" && Number.isFinite(Date.parse(value))
    ? new Date(value).toISOString() : undefined;
  const categories = data.categories.filter(category => typeof category?.name === "string").map(category => ({
    name: category.name,
    proto: typeof category.proto === "string" ? category.proto : "",
    collapsed: Boolean(category.collapsed),
    updatedAt: date(category.updatedAt)
  }));
  return {
    $schemaVersion: 1,
    client: "Clasificador Semántico",
    updatedAt: date(data.updatedAt),
    exportedAt: date(data.exportedAt),
    settings,
    categories
  };
}

function utf8ToBase64(str) {
  return Buffer.from(str, "utf8").toString("base64");
}

function base64ToUtf8(b64) {
  return Buffer.from(b64.replace(/\s/g, ""), "base64").toString("utf8");
}

module.exports = async function handler(req, res) {
  const session = requireSession(req, res);
  if (!session) return;
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Método no permitido." });
  }
  if (!limitRequests(res, "sync:" + session, 30, 60)) return;

  const token = process.env.GITHUB_TOKEN;
  const cleanRepoName = (process.env.GITHUB_REPO || "").trim()
    .replace(/^https?:\/\/github\.com\//, "").replace(/\.git$/, "");
  const branch = process.env.GITHUB_BRANCH || DEFAULT_BRANCH;
  const { action, payload, sha, automatic } = req.body || {};

  if (!token || !/^[\w.-]+\/[\w.-]+$/.test(cleanRepoName)) {
    return res.status(503).json({ error: "Configura el token y el repositorio de respaldo en Vercel." });
  }

  const contentsUrl = "https://api.github.com/repos/" + cleanRepoName + "/contents/" + DEFAULT_PATH;
  const github = (url, options) => fetch(url, {
    ...options,
    headers: {
      Authorization: "Bearer " + token,
      Accept: "application/vnd.github+json",
      "User-Agent": "Vercel-Sync-Proxy",
      ...options?.headers
    },
    redirect: "error",
    signal: AbortSignal.timeout(15000)
  });

  try {
    // 1. Obtener usuario autenticado
    if (action === "get_user") {
      const uRes = await github("https://api.github.com/user");
      if (!uRes.ok) {
        return res.status(502).json({ error: "No se pudo verificar la cuenta de GitHub configurada en Vercel." });
      }
      const uData = await uRes.json();
      return res.status(200).json({
        login: uData.login,
        name: uData.name,
        avatar_url: uData.avatar_url,
        html_url: uData.html_url,
        repo: cleanRepoName,
        branch
      });
    }

    // 2. Obtener archivo de respaldo
    if (action === "get_file") {
      const fRes = await github(contentsUrl + "?ref=" + encodeURIComponent(branch));

      if (fRes.status === 404) {
        return res.status(200).json({ found: false });
      }

      if (!fRes.ok) {
        return res.status(502).json({ error: "No se pudo consultar el respaldo en GitHub." });
      }

      const fData = await fRes.json();
      const text = base64ToUtf8(fData.content || "");
      const parsed = safeBackup(JSON.parse(text));
      return res.status(200).json({
        found: true,
        sha: fData.sha,
        content: parsed
      });
    }

    // 3. Guardar / Actualizar archivo de respaldo
    if (action === "put_file") {
      let backup;
      try {
        backup = safeBackup(payload);
      } catch (error) {
        return res.status(400).json({ error: error.message });
      }
      if (sha != null && (typeof sha !== "string" || !/^[0-9a-f]{40}$/i.test(sha))) {
        return res.status(400).json({ error: "Identificador de respaldo no válido." });
      }
      const commitBody = {
        message: automatic === true ? "Respaldo automático del clasificador" : "Respaldo manual del clasificador",
        content: utf8ToBase64(JSON.stringify(backup, null, 2)),
        branch: branch
      };
      if (sha) commitBody.sha = sha;

      const pRes = await github(contentsUrl, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(commitBody)
      });

      if (!pRes.ok) {
        if (pRes.status === 409 || pRes.status === 422) {
          return res.status(409).json({ error: "No se pudo actualizar el respaldo. Comprueba la copia en la nube y vuelve a intentar." });
        }
        return res.status(502).json({ error: "No se pudo guardar el respaldo en GitHub." });
      }

      const pData = await pRes.json();
      return res.status(200).json({
        ok: true,
        sha: pData.content ? pData.content.sha : null
      });
    }

    return res.status(400).json({ error: "Acción de sincronización no soportada." });
  } catch {
    return res.status(502).json({ error: "No se pudo procesar el respaldo de GitHub." });
  }
};
