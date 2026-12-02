"use strict";

(function (global) {
  const SETTINGS_KEY = "embeddings-classifier-settings-v3";
  const BACKUP_DELAY = 3000;

  function loadSettings() {
    try { return JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}") || {}; }
    catch { return {}; }
  }

  function buildPayload() {
    const local = loadSettings();
    const now = new Date().toISOString();
    return {
      $schemaVersion: 1,
      updatedAt: local.updatedAt || now,
      exportedAt: now,
      settings: {
        primaryProvider: local.primaryProvider || "openrouter",
        model: local.model || "",
        genModel: local.genModel || "",
        googleModel: local.googleModel || "",
        googleGenModel: local.googleGenModel || "",
        dimensions: local.dimensions || "",
        mode: local.mode || "single",
        inputType: local.inputType || "text",
        autoBackup: Boolean(local.autoBackup)
      },
      categories: Array.isArray(local.categories) ? local.categories.map(category => ({
        name: category.name, proto: category.proto, collapsed: Boolean(category.collapsed), updatedAt: category.updatedAt
      })) : []
    };
  }

  async function request(action, extra) {
    const response = await AppSession.request("/api/sync", { method: "POST", body: { action, ...extra } });
    return response.json();
  }

  function ensurePill() {
    let pill = document.getElementById("syncCountdownPill");
    if (!pill) {
      pill = document.createElement("div");
      pill.id = "syncCountdownPill";
      pill.className = "sync-countdown-pill hidden";
      pill.setAttribute("aria-live", "polite");
      pill.innerHTML = '<span class="pill-icon">☁</span><span class="pill-text"></span>';
      document.body.appendChild(pill);
    }
    return pill;
  }

  function smartMerge(localData, remoteData) {
    var local = localData || {};
    var remoteSettings = (remoteData && remoteData.settings) || {};
    var remoteCategories = (remoteData && remoteData.categories) || [];

    var catMap = new Map();

    (Array.isArray(local.categories) ? local.categories : []).forEach(function (c) {
      if (typeof c?.name === "string" && c.name.trim()) {
        catMap.set(c.name.trim().toLowerCase(), Object.assign({}, c));
      }
    });

    remoteCategories.forEach(function (rc) {
      if (!rc || !rc.name) return;
      var key = rc.name.trim().toLowerCase();
      if (catMap.has(key)) {
        var existing = catMap.get(key);
        var rProto = (rc.proto || "").trim();
        var lProto = (existing.proto || "").trim();
        if (rProto.length > lProto.length || (rc.updatedAt && (!existing.updatedAt || rc.updatedAt > existing.updatedAt))) {
          existing.proto = rc.proto;
          existing.updatedAt = rc.updatedAt || existing.updatedAt;
        }
      } else {
        catMap.set(key, Object.assign({}, rc));
      }
    });

    var merged = Object.assign({}, local);
    merged.categories = Array.from(catMap.values());

    if (remoteSettings.primaryProvider) merged.primaryProvider = remoteSettings.primaryProvider;
    if (remoteSettings.model) merged.model = remoteSettings.model;
    if (remoteSettings.genModel) merged.genModel = remoteSettings.genModel;
    if (remoteSettings.googleModel) merged.googleModel = remoteSettings.googleModel;
    if (remoteSettings.googleGenModel) merged.googleGenModel = remoteSettings.googleGenModel;
    if (remoteSettings.dimensions) merged.dimensions = remoteSettings.dimensions;
    if (remoteSettings.mode) merged.mode = remoteSettings.mode;
    if (remoteSettings.inputType) merged.inputType = remoteSettings.inputType;
    if (remoteSettings.autoBackup !== undefined) merged.autoBackup = !!remoteSettings.autoBackup;

    merged.updatedAt = new Date().toISOString();
    return merged;
  }

  function forceRestore(localData, remoteData) {
    var local = localData || {};
    var remoteSettings = remoteData.settings || {};
    var remoteCategories = remoteData.categories || [];

    var restored = Object.assign({}, local);
    restored.categories = remoteCategories;

    if (remoteSettings.primaryProvider) restored.primaryProvider = remoteSettings.primaryProvider;
    restored.model = remoteSettings.model || "";
    restored.genModel = remoteSettings.genModel || "";
    restored.googleModel = remoteSettings.googleModel || "";
    restored.googleGenModel = remoteSettings.googleGenModel || "";
    restored.dimensions = remoteSettings.dimensions || "";
    restored.mode = remoteSettings.mode || "single";
    restored.inputType = remoteSettings.inputType || "text";
    if (remoteSettings.autoBackup !== undefined) restored.autoBackup = !!remoteSettings.autoBackup;

    restored.updatedAt = remoteData.updatedAt || new Date().toISOString();
    return restored;
  }

  /* Controlador UI */

  class ProfileSync {
    constructor(options) {
      this.onDataReloaded = options?.onDataReloaded;
      const find = id => document.getElementById(id);
      this.description = find("ghStatusDesc");
      this.profile = find("ghProfileBadge");
      this.badge = find("ghStatusBadge");
      this.dates = find("ghDates");
      this.switch = find("ghAutoBackupSwitch");
      this.backupButton = find("ghBtnBackup");
      this.checkButton = find("ghBtnCheck");
      this.mergeButton = find("ghBtnMerge");
      this.restoreButton = find("ghBtnRestore");
      this.remote = undefined;
      this.uploading = false;

      if (this.switch) this.switch.checked = Boolean(loadSettings().autoBackup);
      this.switch?.addEventListener("change", () => {
        const settings = loadSettings();
        settings.autoBackup = this.switch.checked;
        settings.updatedAt = new Date().toISOString();
        localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
        this.schedule();
      });
      this.backupButton?.addEventListener("click", () => this.backup(false));
      this.checkButton?.addEventListener("click", () => this.check(true));
      this.mergeButton?.addEventListener("click", () => this.restore(false));
      this.restoreButton?.addEventListener("click", () => this.restore(true));

      document.addEventListener("classifier-session-change", () => this.sessionChanged());
      window.addEventListener("beforeunload", event => {
        if (this.uploading) {
          event.preventDefault();
          event.returnValue = "";
        }
      });
      this.sessionChanged();
    }

    sessionChanged() {
      const authorized = AppSession.authenticated;
      if (this.checkButton) this.checkButton.disabled = !authorized;
      if (this.backupButton) this.backupButton.disabled = !authorized || this.uploading;
      if (!authorized) {
        this.remote = undefined;
        this.backupPending = false;
        this.stopCountdown();
        if (this.profile) this.profile.hidden = true;
        this.setStatus("Inicia sesión para consultar el respaldo en GitHub.", "", "idle");
        this.showRemoteActions(false, false);
        this.dates?.replaceChildren();
      } else if (this.profile) {
        this.loadProfile();
        this.check(false);
      }
    }

    async loadProfile() {
      try {
        const user = await request("get_user");
        if (!AppSession.authenticated) return;
        document.getElementById("ghAvatar").src = user.avatar_url;
        document.getElementById("ghName").textContent = user.name || user.login;
        const link = document.getElementById("ghLogin");
        link.textContent = "@" + user.login;
        link.href = user.html_url;
        const repo = document.getElementById("ghRepoInfo");
        if (repo) repo.textContent = [user.repo, user.branch].filter(Boolean).join(" · ");
        this.profile.hidden = false;
      } catch {
        this.profile.hidden = true;
      }
    }

    setStatus(description, label, type) {
      if (this.description) this.description.textContent = description;
      if (this.badge) {
        this.badge.textContent = label;
        this.badge.className = "sync-badge-status " + type;
      }
    }

    showRemoteActions(merge, restore) {
      if (this.mergeButton) this.mergeButton.hidden = !merge;
      if (this.restoreButton) this.restoreButton.hidden = !restore;
    }

    renderRemote() {
      const remote = this.remote?.content;
      const localTime = loadSettings().updatedAt;
      const remoteTime = remote?.updatedAt;
      if (this.dates) {
        this.dates.replaceChildren();
        for (const [label, date] of [["Local", localTime], ["Nube", remoteTime]]) {
          if (!date) continue;
          const item = document.createElement("span");
          item.textContent = label + " · " + new Date(date).toLocaleString();
          this.dates.appendChild(item);
        }
      }
      const newerRemote = Boolean(remoteTime && (!localTime || Date.parse(remoteTime) > Date.parse(localTime)));
      this.showRemoteActions(newerRemote, Boolean(remote));
      if (!remote) this.setStatus("Todavía no hay un respaldo en GitHub.", "Sin respaldo remoto", "idle");
      else if (newerRemote) this.setStatus("GitHub tiene una copia más reciente. Puedes fusionar o restaurar sus datos.", "Cambios en la nube", "warn");
      else if (localTime && (!remoteTime || Date.parse(localTime) > Date.parse(remoteTime))) {
        this.setStatus("Los cambios locales están pendientes de respaldo.", "Cambios locales", "idle");
      } else this.setStatus("El respaldo en GitHub está al día.", "Sincronizado", "ok");
    }

    async readRemote() {
      const result = await request("get_file");
      if (!AppSession.authenticated) throw new Error("Inicia sesión para continuar.");
      this.remote = result.found ? { sha: result.sha, content: result.content } : null;
      this.renderRemote();
    }

    async check(verbose) {
      if (!AppSession.authenticated || this.uploading) return;
      if (this.checkButton) this.checkButton.disabled = true;
      try {
        await this.readRemote();
        if (verbose) global.showToast("Respaldo consultado", this.description?.textContent, "ok");
      } catch (error) {
        this.setStatus(error.message, "Error de conexión", "warn");
        if (verbose) global.showToast("No se pudo consultar GitHub", error.message);
      } finally {
        if (this.checkButton) this.checkButton.disabled = !AppSession.authenticated;
      }
    }

    stopCountdown() {
      clearTimeout(this.timer);
      clearInterval(this.interval);
      clearTimeout(this.hidePill);
      this.pill?.classList.add("hidden");
    }

    schedule() {
      this.stopCountdown();
      this.backupPending = Boolean(loadSettings().autoBackup && AppSession.authenticated);
      if (!this.backupPending || this.uploading) return;

      this.pill = ensurePill();
      this.pill.className = "sync-countdown-pill";
      const label = this.pill.querySelector(".pill-text");
      const end = Date.now() + BACKUP_DELAY;
      const update = () => { label.textContent = "Respaldo automático en " + Math.max(1, Math.ceil((end - Date.now()) / 1000)) + " s"; };
      update();
      this.interval = setInterval(update, 250);
      this.timer = setTimeout(() => this.backup(true), BACKUP_DELAY);
    }

    async backup(automatic) {
      if (this.uploading || !AppSession.authenticated) return;
      this.stopCountdown();
      this.backupPending = false;
      this.uploading = true;
      if (this.backupButton) this.backupButton.disabled = true;
      try {
        if (this.remote === undefined) await this.readRemote();
        const payload = buildPayload();
        const remoteTime = this.remote?.content.updatedAt;
        if (automatic && remoteTime && Date.parse(remoteTime) >= Date.parse(payload.updatedAt)) return;
        const result = await request("put_file", { payload, sha: this.remote?.sha, automatic });
        if (!AppSession.authenticated) return;
        this.remote = { sha: result.sha, content: payload };
        const local = loadSettings();
        if (!local.updatedAt) {
          local.updatedAt = payload.updatedAt;
          localStorage.setItem(SETTINGS_KEY, JSON.stringify(local));
        }
        this.renderRemote();
        global.showToast("Respaldo completado", "Categorías y preferencias guardadas en GitHub.", "ok");
      } catch (error) {
        if (error.status === 409 && AppSession.authenticated) {
          try { await this.readRemote(); } catch { this.remote = undefined; }
        }
        global.showToast("Error al respaldar", error.message);
      } finally {
        this.uploading = false;
        if (this.backupButton) this.backupButton.disabled = !AppSession.authenticated;
        if (this.backupPending) this.schedule();
      }
    }

    restore(replace) {
      if (this.uploading || !AppSession.authenticated || !this.remote) return;
      if (replace && !global.confirm("¿Reemplazar las categorías y preferencias locales por el respaldo de GitHub?")) return;
      this.stopCountdown();
      this.backupPending = false;
      const rebuild = replace ? forceRestore : smartMerge;
      const settings = rebuild(loadSettings(), this.remote.content);
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
      if (this.switch) this.switch.checked = Boolean(settings.autoBackup);
      this.onDataReloaded?.();
      this.renderRemote();
      global.showToast(replace ? "Respaldo restaurado" : "Cambios fusionados", "Se actualizaron los datos de este navegador.", "ok");
    }
  }

  let instance;
  global.PerfilSync = {
    init(options) { instance ||= new ProfileSync(options); return instance; },
    scheduleAutoBackup() { instance?.schedule(); }
  };
})(window);
