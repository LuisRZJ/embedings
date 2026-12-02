"use strict";

(function () {
  const settingsKey = "embeddings-classifier-settings-v3";
  const legacyKey = "embeddings-classifier-settings-v2";

  function clearLegacyCredentials() {
    try {
      for (const name of [settingsKey, legacyKey]) {
        const raw = localStorage.getItem(name);
        if (!raw) continue;
        let data;
        try { data = JSON.parse(raw); } catch { continue; }
        if (!data || typeof data !== "object") continue;
        delete data.key;
        delete data.googleKey;
        delete data.githubSync;
        const clean = JSON.stringify(data);
        if (clean !== raw) localStorage.setItem(name, clean);
        if (name === legacyKey && !localStorage.getItem(settingsKey)) localStorage.setItem(settingsKey, clean);
      }
    } catch {}
    try { sessionStorage.removeItem("gh-auth-session-pass"); } catch {}
  }

  clearLegacyCredentials();

  const access = document.querySelector("[data-app-access]");
  if (!access) return;
  access.innerHTML = '<form hidden><label>Contraseña de acceso'
    + '<input class="hexin" type="password" autocomplete="current-password" required></label>'
    + '<button class="btn-ghost" type="submit">Entrar</button></form>'
    + '<button class="btn-ghost" type="button" hidden>Cerrar sesión</button>'
    + '<p class="hint" role="status">Comprobando acceso…</p>';
  const form = access.querySelector("form");
  const input = form.querySelector("input");
  const submit = form.querySelector("button");
  const logout = access.querySelector("button[type=button]");
  const status = access.querySelector("[role=status]");
  let state = { configured: null, authenticated: false, providers: {} };

  function update(next) {
    state = next;
    form.hidden = !state.configured || state.authenticated;
    logout.hidden = !state.authenticated;
    status.textContent = state.authenticated ? "Sesión iniciada."
      : (state.configured ? "Inicia sesión para usar la IA y el respaldo."
        : "El acceso al servidor aún no está disponible.");
    for (const element of document.querySelectorAll("[data-provider-status]")) {
      const provider = element.dataset.providerStatus;
      element.textContent = state.providers[provider] ? "Clave configurada en el servidor."
        : "Clave pendiente de configurar en Vercel.";
    }
    document.dispatchEvent(new Event("classifier-session-change"));
  }

  function focusLogin() {
    if (!form.hidden) input.focus();
  }

  async function request(url, options) {
    const { body, ...rest } = options || {};
    const res = await fetch(url, {
      ...rest, cache: "no-store", credentials: "same-origin",
      ...(body === undefined ? {} : {
        headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
      })
    });
    if (res.ok) return res;
    const data = await res.json().catch(() => ({}));
    if (data.code === "SESSION_REQUIRED") {
      update({ ...state, authenticated: false });
      focusLogin();
    }
    const error = new Error(data.error || "El servidor devolvió un error (" + res.status + ").");
    error.code = data.code;
    error.status = res.status;
    throw error;
  }

  const ready = request("/api/session").then(res => res.json()).then(update).catch(() => {
    update({ configured: false, authenticated: false, providers: {} });
  });

  form.addEventListener("submit", async event => {
    event.preventDefault();
    const password = input.value;
    input.value = "";
    submit.disabled = true;
    try {
      const res = await request("/api/session", { method: "POST", body: { password } });
      update(await res.json());
    } catch (error) {
      status.textContent = error.message;
      input.focus();
    } finally {
      submit.disabled = false;
    }
  });

  logout.addEventListener("click", async () => {
    logout.disabled = true;
    try {
      const res = await request("/api/session", { method: "DELETE" });
      update(await res.json());
      focusLogin();
    } catch (error) {
      status.textContent = error.message;
    } finally {
      logout.disabled = false;
    }
  });

  window.AppSession = {
    ready, request, focusLogin,
    get authenticated() { return state.authenticated; },
    get configured() { return state.configured; },
    get providers() { return state.providers; }
  };
})();
