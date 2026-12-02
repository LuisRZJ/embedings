"use strict";

const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { limitRequests, requireSession } = require("./_access");

const PROVIDERS = {
  openrouter: { name: "OpenRouter", key: "OPENROUTER_API_KEY" },
  google: { name: "Google Gemini", key: "GEMINI_API_KEY" }
};
const INPUT_LIMIT = 16;
const TEXT_LIMIT = 150000;
const IMAGE_LIMIT = 3500000;
const TIMEOUT_MS = 60000;

function validText(value) {
  return typeof value === "string" && value.length > 0 && value.length <= TEXT_LIMIT;
}

function embeddingPart(part, google) {
  if (part?.type === "text" && validText(part.text)) {
    return google ? { text: part.text } : { type: "text", text: part.text };
  }
  const url = part?.image_url?.url;
  if (part?.type === "image_url" && typeof url === "string" && url.length <= IMAGE_LIMIT) {
    const image = /^data:(image\/(?:jpeg|png|webp));base64,([a-z0-9+/]+={0,2})$/i.exec(url);
    if (image) {
      return google
        ? { inlineData: { mimeType: image[1], data: image[2] } }
        : { type: "image_url", image_url: { url } };
    }
  }
  throw new Error("Cada entrada debe contener texto o una imagen JPEG, PNG o WebP.");
}

function embeddingInput(input, google) {
  if (validText(input)) return google ? { parts: [{ text: input }] } : input;
  if (!Array.isArray(input?.content) || !input.content.length || input.content.length > 4) {
    throw new Error("Entrada de embeddings no válida.");
  }
  const parts = input.content.map(part => embeddingPart(part, google));
  return google ? { parts } : { content: parts };
}

function providerRequest(payload, google, model) {
  if (payload.operation === "embeddings") {
    if (!Array.isArray(payload.inputs) || !payload.inputs.length || payload.inputs.length > INPUT_LIMIT) {
      throw new Error("El lote debe tener entre 1 y " + INPUT_LIMIT + " entradas.");
    }
    const dimensions = payload.dimensions;
    if (dimensions != null && (!Number.isInteger(dimensions) || dimensions < 1 || dimensions > 8192)) {
      throw new Error("Las dimensiones deben estar entre 1 y 8192.");
    }
    const inputs = payload.inputs.map(input => embeddingInput(input, google));
    return google
      ? { requests: inputs.map(content => ({
          model: "models/" + model, content, ...(dimensions ? { outputDimensionality: dimensions } : {})
        })) }
      : { model, input: inputs, ...(dimensions ? { dimensions } : {}) };
  }

  if (!Array.isArray(payload.messages) || !payload.messages.length || payload.messages.length > 20
      || !payload.messages.every(message => ["system", "user", "assistant"].includes(message?.role)
        && validText(message.content))) {
    throw new Error("Los mensajes de generación no son válidos.");
  }
  const messages = payload.messages.map(({ role, content }) => ({ role, content }));
  const maxTokens = payload.maxTokens ?? 4000;
  if (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 6000) {
    throw new Error("El límite de tokens no es válido.");
  }
  if (google) {
    const system = messages.filter(message => message.role === "system").map(message => message.content);
    const contents = messages.filter(message => message.role !== "system").map(({ role, content }) => ({
      role: role === "assistant" ? "model" : "user", parts: [{ text: content }]
    }));
    if (!contents.length) throw new Error("Falta el mensaje de usuario.");
    return {
      contents,
      generationConfig: { temperature: 0.5, maxOutputTokens: maxTokens },
      ...(system.length ? { systemInstruction: { parts: [{ text: system.join("\n") }] } } : {})
    };
  }
  const body = {
    model, messages, temperature: 0.5, max_tokens: maxTokens, stream: true,
    stream_options: { include_usage: true }
  };
  if (typeof payload.reasoning === "boolean") {
    body.reasoning = payload.reasoning ? { effort: "medium" } : { effort: "low", exclude: true };
    body.max_tokens = Math.min(6000, maxTokens + 2000);
  }
  return body;
}

function tokenUsage(usage) {
  if (!usage) return null;
  const result = {};
  for (const field of ["prompt_tokens", "completion_tokens", "total_tokens"]) {
    if (Number.isFinite(usage[field])) result[field] = usage[field];
  }
  return Object.keys(result).length ? result : null;
}

function streamChat(source) {
  let pending = "";
  function writeEvent(line, controller) {
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (data === "[DONE]") {
      controller.enqueue("data: [DONE]\n\n");
      return;
    }
    try {
      const event = JSON.parse(data);
      const choice = event.choices?.[0];
      const delta = choice?.delta;
      const safeDelta = {};
      for (const field of ["content", "reasoning", "reasoning_content"]) {
        if (typeof delta?.[field] === "string") safeDelta[field] = delta[field];
      }
      const finish = choice?.finish_reason;
      const usage = tokenUsage(event.usage);
      if (Object.keys(safeDelta).length || typeof finish === "string" || usage) {
        controller.enqueue("data: " + JSON.stringify({
          choices: [{ delta: safeDelta, finish_reason: typeof finish === "string" ? finish : null }], usage
        }) + "\n\n");
      }
    } catch {
      // An incomplete or invalid event is ignored.
    }
  }
  return source.pipeThrough(new TextDecoderStream()).pipeThrough(new TransformStream({
    transform(chunk, controller) {
      const lines = (pending + chunk).split(/\r?\n/);
      pending = lines.pop();
      if (pending.length > 262144) throw new Error("Evento de IA demasiado grande.");
      for (const line of lines) writeEvent(line, controller);
    },
    flush(controller) { writeEvent(pending, controller); }
  })).pipeThrough(new TextEncoderStream());
}

function providerError(res, status, provider) {
  if (status === 401 || status === 403) {
    return res.status(502).json({ error: "Revisa el acceso o la clave de " + provider + " en Vercel." });
  }
  if (status === 404) return res.status(404).json({ error: "El modelo no se encontró en " + provider + "." });
  if (status === 402 || status === 429) {
    return res.status(429).json({ error: provider + " indicó un límite de cuota o velocidad." });
  }
  if (status === 400 || status === 422) {
    return res.status(400).json({ error: provider + " rechazó la solicitud. Revisa el modelo, las dimensiones y el tipo de entrada." });
  }
  return res.status(502).json({ error: "No se pudo completar la solicitud con " + provider + "." });
}

module.exports = async function handler(req, res) {
  const session = requireSession(req, res);
  if (!session) return;
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Método no permitido." });
  }
  if (!limitRequests(res, "ai:" + session, 60, 60)) return;

  const payload = req.body || {};
  const provider = Object.hasOwn(PROVIDERS, payload.provider) && PROVIDERS[payload.provider];
  const embeddings = payload.operation === "embeddings";
  if (!provider || (!embeddings && payload.operation !== "chat")) {
    return res.status(400).json({ error: "Proveedor u operación de IA no válidos." });
  }
  const google = payload.provider === "google";
  const model = typeof payload.model === "string" && (google ? payload.model.replace(/^models\//, "") : payload.model);
  if (!model || !/^[a-z0-9][a-z0-9._:/@+-]{0,159}$/i.test(model)) {
    return res.status(400).json({ error: "ID de modelo no válido." });
  }
  const key = process.env[provider.key];
  if (!key) return res.status(503).json({ error: provider.name + " aún no está configurado en Vercel." });

  let body;
  try {
    body = providerRequest(payload, google, model);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
  const url = google
    ? "https://generativelanguage.googleapis.com/v1beta/models/" + encodeURIComponent(model)
      + (embeddings ? ":batchEmbedContents" : ":generateContent")
    : "https://openrouter.ai/api/v1/" + (embeddings ? "embeddings" : "chat/completions");
  const headers = google ? { "x-goog-api-key": key } : {
    Authorization: "Bearer " + key, "X-Title": "Clasificador Embeddings"
  };
  const disconnect = new AbortController();
  const onClose = () => disconnect.abort();
  res.once("close", onClose);
  const signal = AbortSignal.any([disconnect.signal, AbortSignal.timeout(TIMEOUT_MS)]);
  try {
    const upstream = await fetch(url, {
      method: "POST", headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(body), redirect: "error", signal
    });
    if (!upstream.ok) {
      await upstream.body?.cancel();
      return providerError(res, upstream.status, provider.name);
    }
    if (!google && !embeddings && upstream.body) {
      res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
      await pipeline(Readable.fromWeb(streamChat(upstream.body)), res);
      return;
    }
    const json = await upstream.json();
    if (embeddings) {
      const count = payload.inputs.length;
      const sorted = google ? json.embeddings : json.data?.slice().sort((a, b) => a.index - b.index);
      const vectors = Array.isArray(sorted) && sorted.map(item => google ? item.values : item.embedding);
      const dimensions = vectors?.[0]?.length;
      if (!vectors || vectors.length !== count || !dimensions
          || !vectors.every(vector => Array.isArray(vector) && vector.length === dimensions && vector.every(Number.isFinite))) {
        return res.status(502).json({ error: provider.name + " devolvió embeddings incompletos." });
      }
      return res.status(200).json({ embeddings: vectors, model, usage: tokenUsage(json.usage) });
    }
    const parts = json.candidates?.[0]?.content?.parts;
    const content = Array.isArray(parts) ? parts.map(part => typeof part.text === "string" ? part.text : "").join("") : "";
    if (!content) return res.status(502).json({ error: "El modelo no devolvió contenido." });
    return res.status(200).json({ content, usage: tokenUsage({
      total_tokens: json.usageMetadata?.totalTokenCount,
      completion_tokens: json.usageMetadata?.candidatesTokenCount
    }) });
  } catch (error) {
    if (!res.headersSent && !res.destroyed) {
      const timedOut = error.name === "TimeoutError";
      return res.status(timedOut ? 504 : 502).json({
        error: timedOut ? "La solicitud de IA excedió el tiempo de espera." : "No se pudo conectar con " + provider.name + "."
      });
    }
  } finally {
    res.removeListener("close", onClose);
  }
};
