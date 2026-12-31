/* easydsh | MITNC-1.1 */

// src/admin.js
import { randomUUID } from "node:crypto";
import { existsSync as existsSync3 } from "node:fs";

// src/errors.js
function errorMessage(error) {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

// src/jwt.js
var MAX_TOKEN_LENGTH = 8 * 1024;
var MAX_JWKS_BYTES = 64 * 1024;
var EMAIL_ENTRY = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
var DOMAIN_ENTRY = /^@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;
var SUB_ENTRY = /^sub:\S+$/;
function normalizeIssuer(raw) {
  let value = String(raw ?? "").trim();
  if (value === "") throw new Error("teamDomain \u5FC5\u586B\uFF0C\u4F8B\u5982 https://your-team.cloudflareaccess.com");
  if (!value.includes("://") && value.includes(":") && (value.match(/:/g)?.length ?? 0) >= 2) {
    throw new Error("teamDomain \u5FC5\u987B\u662F DNS \u57DF\u540D\uFF0C\u4E0D\u80FD\u662F IP \u5730\u5740");
  }
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value) && value.toLowerCase() !== "localhost" && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(value)) {
    value = `${value}.cloudflareaccess.com`;
  }
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = `https://${value}`;
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("teamDomain \u5FC5\u987B\u662F\u6709\u6548\u7684 https \u5730\u5740");
  }
  if (url.protocol !== "https:") throw new Error("teamDomain \u5FC5\u987B\u4F7F\u7528 https");
  if (url.username !== "" || url.password !== "") throw new Error("teamDomain \u4E0D\u80FD\u5305\u542B\u7528\u6237\u540D\u6216\u5BC6\u7801");
  if (url.port !== "") throw new Error("teamDomain \u5FC5\u987B\u4F7F\u7528\u6807\u51C6 https \u7AEF\u53E3 443");
  const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
  if (hostname.includes(":") || /^\d+(?:\.\d+){3}$/.test(hostname)) {
    throw new Error("teamDomain \u5FC5\u987B\u662F DNS \u57DF\u540D\uFF0C\u4E0D\u80FD\u662F IP \u5730\u5740");
  }
  if (hostname === "localhost" || hostname.endsWith(".localhost")) {
    throw new Error("teamDomain \u4E0D\u80FD\u662F loopback \u4E3B\u673A\u540D");
  }
  if (!hostname.includes(".")) throw new Error("teamDomain \u5FC5\u987B\u662F\u5B8C\u6574\u57DF\u540D\uFF08\u4F8B\u5982 your-team.cloudflareaccess.com\uFF09");
  return `https://${hostname}`;
}
function isAllowedIdentityEntry(entry) {
  return typeof entry === "string" && (EMAIL_ENTRY.test(entry) || DOMAIN_ENTRY.test(entry) || SUB_ENTRY.test(entry));
}

// src/config.js
var TUNNEL_TOKEN_REF = "CLOUDFLARE_TUNNEL_TOKEN";
var CLOUDFLARE_API_TOKEN_REF = "CLOUDFLARE_API_TOKEN";
var MAX_CLOCK_SKEW_SECONDS = 120;
function isLoopbackHostname(hostname) {
  const value = (typeof hostname === "string" ? hostname.toLowerCase() : "").replace(/\.$/, "");
  return value === "localhost" || value.endsWith(".localhost") || value === "[::1]" || value === "::1" || /^127(?:\.\d{1,3}){3}$/.test(value);
}
function normalizePublicHostname(raw) {
  let value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (value === "") throw new Error("publicHostname \u5FC5\u586B\uFF08\u4F8B\u5982 app.example.com\uFF09");
  if (value.includes("\\")) throw new Error("publicHostname \u4E0D\u80FD\u5305\u542B\u53CD\u659C\u6760");
  if (value.includes("://")) {
    let parsed;
    try {
      parsed = new URL(value);
    } catch {
      throw new Error("publicHostname \u4E0D\u662F\u6709\u6548\u7684\u4E3B\u673A\u540D");
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error("publicHostname \u5FC5\u987B\u662F\u4E3B\u673A\u540D\u6216 http(s) \u7F51\u5740");
    }
    if (parsed.username !== "" || parsed.password !== "" || parsed.search !== "" || parsed.hash !== "") {
      throw new Error("publicHostname \u53EA\u80FD\u5305\u542B\u4E3B\u673A\u540D\uFF0C\u4F8B\u5982 https://app.example.com");
    }
    if (parsed.pathname !== "/" && parsed.pathname !== "") {
      throw new Error("publicHostname \u5FC5\u987B\u4E0D\u5E26\u8DEF\u5F84\uFF0C\u4F8B\u5982 https://app.example.com");
    }
    let alternate;
    try {
      alternate = new URL(value.replace(/^[a-z][a-z0-9+.-]*:/i, parsed.protocol === "https:" ? "http:" : "https:"));
    } catch {
      throw new Error("publicHostname \u4E0D\u662F\u6709\u6548\u7684\u4E3B\u673A\u540D");
    }
    if (parsed.port !== "" || alternate.port !== "") {
      throw new Error("publicHostname \u5FC5\u987B\u662F\u4E0D\u5E26\u7AEF\u53E3\u3001\u8DEF\u5F84\u7684\u88F8\u4E3B\u673A\u540D");
    }
    value = parsed.hostname;
  }
  if (value.startsWith("[") || value.includes(":") && (value.match(/:/g)?.length ?? 0) >= 2) {
    throw new Error("publicHostname \u5FC5\u987B\u662F DNS \u57DF\u540D\uFF0C\u4E0D\u80FD\u662F IP \u5730\u5740");
  }
  if (value.includes("://") || /[\s/?#@*:\\]/.test(value)) {
    throw new Error("publicHostname \u5FC5\u987B\u662F\u4E0D\u5E26\u534F\u8BAE\u3001\u7AEF\u53E3\u3001\u8DEF\u5F84\u7684\u88F8\u4E3B\u673A\u540D");
  }
  let url;
  try {
    url = new URL(`http://${value}`);
  } catch {
    throw new Error("publicHostname \u4E0D\u662F\u6709\u6548\u7684\u4E3B\u673A\u540D");
  }
  if (url.port !== "" || url.pathname !== "/" || url.search !== "" || url.hash !== "" || url.username !== "" || url.password !== "") {
    throw new Error("publicHostname \u5FC5\u987B\u662F\u4E0D\u5E26\u7AEF\u53E3\u3001\u8DEF\u5F84\u7684\u88F8\u4E3B\u673A\u540D");
  }
  const hostname = url.hostname;
  if (/^\d+(?:\.\d+){3}$/.test(hostname)) {
    throw new Error("publicHostname \u5FC5\u987B\u662F DNS \u57DF\u540D\uFF0C\u4E0D\u80FD\u662F IP \u5730\u5740");
  }
  if (isLoopbackHostname(hostname)) throw new Error("publicHostname \u4E0D\u80FD\u662F loopback \u4E3B\u673A\u540D");
  if (!hostname.includes(".") || hostname.endsWith(".")) {
    throw new Error("publicHostname \u5FC5\u987B\u662F\u5E26\u70B9\u7684\u5B8C\u6574\u57DF\u540D\uFF08\u4F8B\u5982 app.example.com\uFF09");
  }
  if (hostname.length > 253) throw new Error("publicHostname \u8FC7\u957F\uFF08\u57DF\u540D\u4E0A\u9650 253 \u4E2A\u5B57\u7B26\uFF09");
  const labels = hostname.split(".");
  if (labels.some((label) => label.length === 0 || label.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))) {
    throw new Error("publicHostname \u5305\u542B\u65E0\u6548\u7684 DNS \u6807\u7B7E\uFF08\u4E0D\u5141\u8BB8\u524D\u5BFC\u70B9\u3001\u8FDE\u7EED\u70B9\u3001\u7A7A\u6807\u7B7E\u6216\u8D85\u957F\u6807\u7B7E\uFF09");
  }
  return hostname;
}
function requireAudience(raw) {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (value === "") throw new Error("audience \u5FC5\u586B\uFF1ACloudflare Access \u5E94\u7528\u7684 Application Audience (AUD) Tag");
  if (/\s/.test(value)) throw new Error("audience \u4E0D\u80FD\u5305\u542B\u7A7A\u767D\u5B57\u7B26");
  return value;
}
function requireAllowedIdentities(raw) {
  if (!Array.isArray(raw)) throw new Error("allowedIdentities \u5FC5\u987B\u662F\u5B57\u7B26\u4E32\u6570\u7EC4");
  const identities = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      throw new Error("allowedIdentities \u5FC5\u987B\u662F\u5B57\u7B26\u4E32\u6570\u7EC4\uFF08\u4E0D\u652F\u6301\u975E\u5B57\u7B26\u4E32\u9879\uFF09");
    }
    const value = item.trim();
    if (value === "") continue;
    if (!isAllowedIdentityEntry(value)) {
      throw new Error(`allowedIdentities \u9879 ${JSON.stringify(value)} \u65E0\u6548\uFF1A\u5E94\u4E3A\u5B8C\u6574\u90AE\u7BB1\u3001@\u57DF\u540D \u6216 sub:<subject>`);
    }
    if (!identities.includes(value)) identities.push(value);
  }
  return identities;
}
function requireClockSkew(raw) {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || raw > MAX_CLOCK_SKEW_SECONDS) {
    throw new Error("clockSkewSeconds \u5FC5\u987B\u662F 0\u2013120 \u4E4B\u95F4\u7684\u6570\u5B57");
  }
  return raw;
}
function normalizeConfig(raw) {
  const config = raw !== null && typeof raw === "object" ? raw : {};
  if (config.enabled !== true) return void 0;
  const publicHostname = normalizePublicHostname(config.publicHostname);
  const issuer = normalizeIssuer(config.teamDomain);
  const audience = requireAudience(config.audience);
  const allowedIdentities = requireAllowedIdentities(config.allowedIdentities);
  const clockSkewSeconds = requireClockSkew(config.clockSkewSeconds);
  return { publicHostname, issuer, audience, allowedIdentities, clockSkewSeconds };
}

// src/cloudflare.js
var DEFAULT_CLOUDFLARE_API_BASE = "https://api.cloudflare.com/client/v4";
var DEFAULT_TIMEOUT_MS = 15e3;
var PROVISION_TIMEOUT_MS = 3e5;
var CLEANUP_TIMEOUT_MS = 18e4;
var SHARED_TUNNEL_NAME = "easydsh";
var PAGE_SIZE = 100;
var MAX_PAGES = 20;
var ACCESS_SESSION_DURATION = "720h";
var PWA_PUBLIC_OVERRIDE_PATHS = Object.freeze([
  "/manifest.webmanifest",
  "/icon-192.png",
  "/icon-512.png",
  "/icon-maskable-512.png",
  "/apple-touch-icon.png",
  "/favicon.svg",
  "/favicon-dark.svg"
]);
var ACCESS_OVERRIDES_API_VERSION = "2026-12-01.rolling";
function createBudget(totalMs, externalSignal) {
  const effectiveSignal = externalSignal === void 0 ? AbortSignal.timeout(totalMs) : AbortSignal.any([externalSignal, AbortSignal.timeout(totalMs)]);
  return { externalSignal, effectiveSignal };
}
var writeQueue = Promise.resolve();
function withCloudflareQueue(task) {
  const run = writeQueue.then(task, task);
  writeQueue = run.then(() => void 0, () => void 0);
  return run;
}
var PutFailure = class extends Error {
  constructor(cause) {
    super(cause instanceof Error ? cause.message : "Cloudflare ingress \u5199\u5165\u5931\u8D25");
    this.cause = cause;
  }
};
async function updateTunnelConfiguration({ api, accountId, tunnelId, buildNext, budget, onBeforeWrite }) {
  const attempt = async () => {
    const current = await api.getTunnelConfiguration(accountId, tunnelId);
    const next = buildNext(current);
    if (next === void 0) return "unchanged";
    if (budget.externalSignal?.aborted === true) {
      throw new CloudflareApiError(`Cloudflare API \u8BF7\u6C42\u5DF2\u53D6\u6D88\uFF08PUT configurations ${tunnelId}\uFF09\u3002`, { code: "aborted" });
    }
    if (typeof onBeforeWrite === "function") onBeforeWrite();
    try {
      await api.putTunnelConfiguration(accountId, tunnelId, next);
    } catch (error) {
      throw new PutFailure(error);
    }
    return "updated";
  };
  for (let attemptIndex = 0; ; attemptIndex += 1) {
    try {
      return await attempt();
    } catch (error) {
      if (!(error instanceof PutFailure)) throw error;
      const cause = error.cause;
      if (!(cause instanceof CloudflareApiError) || cause.code === "permission" || cause.code === "aborted") {
        throw cause;
      }
      if (cause.code === "timeout" && (budget.externalSignal?.aborted === true || budget.effectiveSignal?.aborted === true)) throw cause;
      if (attemptIndex >= 1) throw cause;
    }
  }
}
function isNotFound(error) {
  return error instanceof CloudflareApiError && error.status === 404;
}
function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}
function hasNextPage(payload, itemCount, page) {
  const total = payload?.result_info?.total_pages;
  if (typeof total === "number" && Number.isFinite(total)) {
    if (page >= total) return false;
  } else if (itemCount < PAGE_SIZE) {
    return false;
  }
  if (page >= MAX_PAGES) {
    throw new CloudflareApiError(`Cloudflare \u5206\u9875\u7ED3\u679C\u8D85\u8FC7 ${MAX_PAGES} \u9875\u4E0A\u9650\uFF0C\u65E0\u6CD5\u786E\u8BA4\u5B8C\u6574\u96C6\u5408\u3002`, { code: "pagination-truncated" });
  }
  return true;
}
var CloudflareApiError = class extends Error {
  constructor(message, { code = "cloudflare-api-error", status } = {}) {
    super(message);
    this.name = "CloudflareApiError";
    this.code = code;
    this.status = status;
  }
};
var INVISIBLE_TOKEN_CHARS = /[\p{Cf}\u034F\u180E]/gu;
var SAFE_TOKEN_CHARS = /^[A-Za-z0-9_-]+$/;
function normalizeCloudflareApiToken(raw) {
  if (typeof raw !== "string") {
    throw new CloudflareApiError("\u8BF7\u586B\u5199 Cloudflare API Token\u3002", { code: "missing-token" });
  }
  const trimmed = raw.trim();
  if (trimmed === "") {
    throw new CloudflareApiError("\u8BF7\u586B\u5199 Cloudflare API Token\u3002", { code: "missing-token" });
  }
  const value = trimmed.replace(INVISIBLE_TOKEN_CHARS, "").trim();
  if (value === "") {
    throw new CloudflareApiError(
      "Cloudflare API Token \u4E0D\u80FD\u53EA\u5305\u542B\u4E0D\u53EF\u89C1\u5B57\u7B26\u3002\u8BF7\u4ECE Cloudflare \u63A7\u5236\u53F0\u91CD\u65B0\u590D\u5236\u5B8C\u6574 Token\u3002",
      { code: "invalid-token-format" }
    );
  }
  if (!SAFE_TOKEN_CHARS.test(value)) {
    throw new CloudflareApiError(
      "Cloudflare API Token \u683C\u5F0F\u4E0D\u6B63\u786E\uFF1A\u53EA\u80FD\u5305\u542B\u5B57\u6BCD\u3001\u6570\u5B57\u3001\u4E0B\u5212\u7EBF\u548C\u8FDE\u5B57\u7B26\uFF0C\u4E0D\u80FD\u5E26\u7A7A\u683C\u3001\u5F15\u53F7\u3001Bearer \u524D\u7F00\u6216\u5176\u4ED6\u7B26\u53F7\u3002\u8BF7\u4ECE Cloudflare \u63A7\u5236\u53F0\u91CD\u65B0\u5B8C\u6574\u590D\u5236 Token\u3002",
      { code: "invalid-token-format" }
    );
  }
  const lower = value.toLowerCase();
  if (lower.startsWith("cfat_")) {
    throw new CloudflareApiError(
      "\u68C0\u6D4B\u5230 Account API Token\uFF08cfat_\uFF09\uFF1BEasyDSH \u9700\u8981\u4F7F\u7528 User API Token\u3002\u8BF7\u5230 Cloudflare \u7684 My Profile \u2192 API Tokens \u521B\u5EFA\uFF0C\u6216\u6539\u7528 cfut_ \u5F00\u5934\u7684\u7528\u6237 Token\u3002",
      { code: "unsupported-token-type" }
    );
  }
  if (lower.startsWith("cfoat_")) {
    throw new CloudflareApiError(
      "\u68C0\u6D4B\u5230 Wrangler OAuth Token\uFF08cfoat_\uFF09\uFF0C\u5B83\u4E0D\u662F Cloudflare API Token\u3002\u8BF7\u5230 Cloudflare \u7684 My Profile \u2192 API Tokens \u521B\u5EFA User API Token\u3002",
      { code: "unsupported-token-type" }
    );
  }
  if (lower.startsWith("cfk_")) {
    throw new CloudflareApiError(
      "\u68C0\u6D4B\u5230 Global API Key\uFF08cfk_\uFF09\uFF0C\u8BF7\u4E0D\u8981\u7528\u5B83\u4EE3\u66FF API Token\u3002\u8BF7\u5230 Cloudflare \u7684 My Profile \u2192 API Tokens \u521B\u5EFA\u6240\u9700\u6743\u9650\u7684 User API Token\u3002",
      { code: "unsupported-token-type" }
    );
  }
  return value;
}
function createCloudflareClient({
  token,
  fetchImpl = globalThis.fetch,
  apiBase = DEFAULT_CLOUDFLARE_API_BASE,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal,
  displayName = "EasyDSH"
}) {
  const bearer = normalizeCloudflareApiToken(token);
  const base = apiBase.replace(/\/+$/, "");
  async function request(method, path, body, { headers: extraHeaders } = {}) {
    const retryable = method === "GET" || method === "HEAD";
    const maxAttempts = retryable ? 3 : 1;
    const retryableStatus = (status) => status === 429 || status === 502 || status === 503 || status === 504;
    const abortedError = () => {
      if (signal?.aborted === true && signal.reason?.name !== "TimeoutError") {
        return new CloudflareApiError(`Cloudflare API \u8BF7\u6C42\u5DF2\u53D6\u6D88\uFF08${method} ${path}\uFF09\u3002`, { code: "aborted" });
      }
      return new CloudflareApiError(`Cloudflare API \u8BF7\u6C42\u8D85\u65F6\uFF08${method} ${path}\uFF09\u3002`, { code: "timeout" });
    };
    for (let attempt = 1; ; attempt += 1) {
      if (signal?.aborted === true) throw abortedError();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const requestSignal = signal === void 0 ? controller.signal : AbortSignal.any([controller.signal, signal]);
      let response;
      let payload;
      try {
        response = await fetchImpl(`${base}${path}`, {
          method,
          redirect: "error",
          headers: {
            ...extraHeaders,
            authorization: `Bearer ${bearer}`,
            accept: "application/json",
            ...body === void 0 ? {} : { "content-type": "application/json" }
          },
          ...body === void 0 ? {} : { body: JSON.stringify(body) },
          signal: requestSignal
        });
        try {
          payload = await response.json();
        } catch {
          if (controller.signal.aborted || signal?.aborted === true) throw abortedError();
          payload = void 0;
        }
      } catch (error) {
        if (error instanceof CloudflareApiError) throw error;
        if (controller.signal.aborted || signal?.aborted === true) throw abortedError();
        const reason = error instanceof Error ? error.message : String(error);
        throw new CloudflareApiError(`\u65E0\u6CD5\u8FDE\u63A5 Cloudflare API\uFF1A${reason}`, { code: "network" });
      } finally {
        clearTimeout(timer);
      }
      if (!response.ok || payload?.success !== true) {
        if (attempt < maxAttempts && retryableStatus(response.status)) {
          const rawRetryAfter = response.headers?.get?.("retry-after")?.trim() ?? "";
          const retryAfter = rawRetryAfter === "" ? Number.NaN : Number(rawRetryAfter);
          const waitMs = Number.isFinite(retryAfter) && retryAfter >= 0 ? Math.min(retryAfter * 1e3, 5e3) : 150 * 2 ** (attempt - 1);
          try {
            await waitForRetry(waitMs, signal);
          } catch {
            throw abortedError();
          }
          continue;
        }
        const details = Array.isArray(payload?.errors) ? payload.errors.map((item) => {
          if (item === null || typeof item !== "object") return "";
          const message = typeof item.message === "string" ? item.message : "";
          return message === "" ? "" : item.code === void 0 ? message : `${message}\uFF08${item.code}\uFF09`;
        }).filter(Boolean).join("\uFF1B") : "";
        const hint = response.status === 401 || response.status === 403 ? " \u8BF7\u786E\u8BA4 API Token \u5B8C\u6574\u6709\u6548\uFF0C\u4E14\u5177\u6709\u6240\u9700\u6743\u9650\u4E0E\u8D26\u6237/\u57DF\u540D\u8303\u56F4\u3002" : "";
        throw new CloudflareApiError(
          `Cloudflare API \u8BF7\u6C42\u5931\u8D25\uFF08${method} ${path}\uFF0CHTTP ${response.status}\uFF09${details === "" ? "" : `\uFF1A${details}`}${hint}`,
          { code: response.status === 401 || response.status === 403 ? "permission" : "api-error", status: response.status }
        );
      }
      return payload;
    }
  }
  async function verifyToken() {
    const payload = await request("GET", "/user/tokens/verify");
    if (payload.result?.status !== "active") {
      throw new CloudflareApiError("Cloudflare API Token \u672A\u5904\u4E8E active \u72B6\u6001\u3002", { code: "token-inactive" });
    }
    return payload.result;
  }
  async function currentUserEmail() {
    const payload = await request("GET", "/user");
    const email = typeof payload.result?.email === "string" ? payload.result.email.trim() : "";
    if (email === "" || !email.includes("@")) {
      throw new CloudflareApiError(
        "\u65E0\u6CD5\u8BFB\u53D6\u5F53\u524D\u8D26\u53F7\u90AE\u7BB1\uFF08\u9700\u8981 User Details Read \u6743\u9650\uFF09\u3002\u8BF7\u7ED9 Cloudflare API Token \u589E\u52A0\u8BE5\u6743\u9650\u540E\u91CD\u8BD5\u3002",
        { code: "email-unavailable" }
      );
    }
    return email;
  }
  async function resolveZone(hostname) {
    const labels = hostname.split(".");
    for (let index = 0; index < labels.length - 1; index += 1) {
      const candidate = labels.slice(index).join(".");
      const zones = [];
      for (let page = 1; page <= MAX_PAGES; page += 1) {
        const payload = await request("GET", `/zones?name=${encodeURIComponent(candidate)}&per_page=${PAGE_SIZE}&page=${page}`);
        const items = Array.isArray(payload.result) ? payload.result : [];
        zones.push(...items);
        if (!hasNextPage(payload, items.length, page)) break;
      }
      const matches = zones.filter((item) => typeof item?.name === "string" && item.name.toLowerCase().replace(/\.$/, "") === candidate);
      if (matches.length === 0) continue;
      const active = matches.filter((item) => item.status === void 0 || item.status === "active");
      if (active.length === 0) {
        throw new CloudflareApiError(
          `\u57DF\u540D ${matches[0].name ?? candidate} \u5C1A\u672A\u5728 Cloudflare \u6FC0\u6D3B\uFF08\u5F53\u524D\u72B6\u6001\uFF1A${matches[0].status}\uFF09\u3002\u8BF7\u5148\u6309\u300A\u524D\u7F6E\u51C6\u5907\u624B\u518C\u300B\u5B8C\u6210 DNS \u63A5\u5165\u5E76\u7B49\u5F85 Active\u3002`,
          { code: "zone-inactive" }
        );
      }
      const unique = [...new Map(active.map((item) => [item.id, item])).values()];
      if (unique.length > 1) {
        throw new CloudflareApiError(
          `\u57DF\u540D ${candidate} \u5339\u914D\u5230\u591A\u4E2A Cloudflare Zone\uFF08${unique.map((item) => `${item.name ?? item.id}@${item.account?.id ?? "?"}`).join("\u3001")}\uFF09\u3002\u8BF7\u4F7F\u7528\u53EA\u5305\u542B\u76EE\u6807\u8D26\u53F7\u7684 API Token\u3002`,
          { code: "zone-ambiguous" }
        );
      }
      const zone = unique[0];
      if (typeof zone.id !== "string" || typeof zone.account?.id !== "string") {
        throw new CloudflareApiError("Cloudflare Zone \u54CD\u5E94\u7F3A\u5C11 zone.id \u6216 zone.account.id\u3002", { code: "invalid-response" });
      }
      return { zoneId: zone.id, zoneName: zone.name ?? candidate, accountId: zone.account.id };
    }
    throw new CloudflareApiError(
      `\u6CA1\u6709\u627E\u5230 ${hostname} \u6240\u5728\u7684 Cloudflare Zone\u3002\u8BF7\u786E\u8BA4\u57DF\u540D\u5DF2\u6258\u7BA1\u5728 Cloudflare\uFF0C\u4E14 Token \u5177\u6709 Zone Read \u6743\u9650\u3002`,
      { code: "zone-not-found" }
    );
  }
  async function listZones() {
    const zones = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const payload = await request("GET", `/zones?status=active&per_page=${PAGE_SIZE}&page=${page}`);
      const items = Array.isArray(payload.result) ? payload.result : [];
      for (const zone of items) {
        if (typeof zone?.name === "string" && zone.name !== "") zones.push(zone);
      }
      if (!hasNextPage(payload, items.length, page)) break;
    }
    return zones;
  }
  async function getOrganization(accountId) {
    const payload = await request("GET", `/accounts/${encodeURIComponent(accountId)}/access/organizations`);
    const authDomain = typeof payload.result?.auth_domain === "string" ? payload.result.auth_domain.trim() : "";
    if (authDomain === "") {
      throw new CloudflareApiError(
        "Cloudflare \u8D26\u53F7\u8FD8\u6CA1\u6709\u8FD4\u56DE\u56E2\u961F\u57DF auth_domain\u3002\u8BF7\u5148\u5728 Zero Trust \u4E2D\u5B8C\u6210\u521D\u59CB\u5316\uFF0C\u5E76\u786E\u8BA4 Token \u5177\u6709 Access: Organizations, Identity Providers, and Groups Read \u6743\u9650\u3002",
        { code: "team-domain-unavailable" }
      );
    }
    return normalizeIssuer(authDomain);
  }
  async function findAccessApplication(accountId, hostname) {
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const payload = await request(
        "GET",
        `/accounts/${encodeURIComponent(accountId)}/access/apps?domain=${encodeURIComponent(hostname)}&per_page=${PAGE_SIZE}&page=${page}`
      );
      const apps = Array.isArray(payload.result) ? payload.result : [];
      const found = apps.find((app) => coversHostname(app, hostname));
      if (found !== void 0) {
        if (found.type !== "self_hosted") {
          throw new CloudflareApiError(
            `\u5DF2\u627E\u5230 Access \u5E94\u7528 ${hostname}\uFF0C\u4F46\u5176\u7C7B\u578B\u4E3A ${String(found.type ?? "\u672A\u77E5")}\uFF0C\u4E0D\u662F self_hosted\u3002\u8BF7\u5728 Cloudflare \u63A7\u5236\u53F0\u79FB\u9664\u6216\u6539\u540D\u8BE5\u5E94\u7528\u540E\u91CD\u8BD5\u3002`,
            { code: "access-app-type-mismatch" }
          );
        }
        return found;
      }
      if (!hasNextPage(payload, apps.length, page)) return void 0;
    }
    return void 0;
  }
  async function listAccessApplications(accountId, hostname) {
    const found = [];
    const seen = /* @__PURE__ */ new Set();
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const payload = await request(
        "GET",
        `/accounts/${encodeURIComponent(accountId)}/access/apps?domain=${encodeURIComponent(hostname)}&per_page=${PAGE_SIZE}&page=${page}`
      );
      const apps = Array.isArray(payload.result) ? payload.result : [];
      for (const app of apps) {
        if (!targetsHostname(app, hostname)) continue;
        const key = typeof app?.id === "string" ? `id:${app.id}` : void 0;
        if (key !== void 0) {
          if (seen.has(key)) continue;
          seen.add(key);
        }
        found.push(app);
      }
      if (!hasNextPage(payload, apps.length, page)) break;
    }
    return found;
  }
  async function getAccessApplication(accountId, appId) {
    const payload = await request(
      "GET",
      `/accounts/${encodeURIComponent(accountId)}/access/apps/${encodeURIComponent(appId)}`,
      void 0,
      { headers: { "api-version": ACCESS_OVERRIDES_API_VERSION } }
    );
    return payload.result;
  }
  async function createAccessApplication(accountId, hostname, include, { publicOverrides = true } = {}) {
    const payload = await request(
      "POST",
      `/accounts/${encodeURIComponent(accountId)}/access/apps`,
      {
        name: `${displayName} ${hostname}`,
        domain: hostname,
        type: "self_hosted",
        session_duration: ACCESS_SESSION_DURATION,
        app_launcher_visible: false,
        http_only_cookie_attribute: true,
        ...publicOverrides ? { destinations: [{ type: "public", uri: hostname, overrides: buildPwaPublicOverrides() }] } : {},
        policies: [{
          name: `${displayName} allow`,
          decision: "allow",
          precedence: 1,
          include
        }]
      },
      publicOverrides ? { headers: { "api-version": ACCESS_OVERRIDES_API_VERSION } } : {}
    );
    const app = payload.result;
    if (typeof app?.aud !== "string" || app.aud === "") {
      throw new CloudflareApiError("Cloudflare \u521B\u5EFA Access \u5E94\u7528\u540E\u6CA1\u6709\u8FD4\u56DE AUD\u3002", { code: "invalid-response" });
    }
    return app;
  }
  async function updateAccessApplication(accountId, appId, body) {
    const payload = await request(
      "PUT",
      `/accounts/${encodeURIComponent(accountId)}/access/apps/${encodeURIComponent(appId)}`,
      body,
      { headers: { "api-version": ACCESS_OVERRIDES_API_VERSION } }
    );
    return payload.result;
  }
  async function deleteAccessApplication(accountId, appId) {
    return request("DELETE", `/accounts/${encodeURIComponent(accountId)}/access/apps/${encodeURIComponent(appId)}`);
  }
  async function createAccessPolicy(accountId, appId, body) {
    const payload = await request(
      "POST",
      `/accounts/${encodeURIComponent(accountId)}/access/apps/${encodeURIComponent(appId)}/policies`,
      body
    );
    return payload.result;
  }
  async function listAccessPolicies(accountId, appId) {
    const policies = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const payload = await request(
        "GET",
        `/accounts/${encodeURIComponent(accountId)}/access/apps/${encodeURIComponent(appId)}/policies?per_page=${PAGE_SIZE}&page=${page}`
      );
      const items = Array.isArray(payload.result) ? payload.result : [];
      policies.push(...items);
      if (!hasNextPage(payload, items.length, page)) break;
    }
    return policies;
  }
  async function updateAccessPolicy(accountId, appId, policyId, body) {
    const payload = await request(
      "PUT",
      `/accounts/${encodeURIComponent(accountId)}/access/apps/${encodeURIComponent(appId)}/policies/${encodeURIComponent(policyId)}`,
      body
    );
    return payload.result;
  }
  async function findTunnel(accountId, tunnelName) {
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const payload = await request(
        "GET",
        `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel?name=${encodeURIComponent(tunnelName)}&is_deleted=false&per_page=${PAGE_SIZE}&page=${page}`
      );
      const tunnels = Array.isArray(payload.result) ? payload.result : [];
      const found = tunnels.find((tunnel) => tunnel?.name === tunnelName);
      if (found !== void 0) {
        if (found.config_src !== "cloudflare") {
          throw new CloudflareApiError(
            `\u5DF2\u627E\u5230 Tunnel ${tunnelName}\uFF0C\u4F46\u5B83\u7531\u672C\u5730\u914D\u7F6E\u6587\u4EF6\u7BA1\u7406\uFF08config_src=${String(found.config_src ?? "\u672A\u77E5")}\uFF09\uFF0C\u65E0\u6CD5\u901A\u8FC7 API \u5199\u5165 ingress\u3002\u8BF7\u6539\u7528\u5176\u4ED6\u4E3B\u673A\u540D\u6216\u5148\u5728 Cloudflare \u8F6C\u6362\u8BE5 Tunnel\u3002`,
            { code: "tunnel-config-source-mismatch" }
          );
        }
        if (typeof found.id !== "string" || found.id.trim() === "") {
          throw new CloudflareApiError("Cloudflare \u8FD4\u56DE\u4E86\u7F3A\u5931\u6216\u65E0\u6548\u7684 Tunnel ID\u3002", { code: "invalid-response" });
        }
        return found;
      }
      if (!hasNextPage(payload, tunnels.length, page)) return void 0;
    }
    return void 0;
  }
  async function createTunnel(accountId, tunnelName) {
    const payload = await request("POST", `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel`, {
      name: tunnelName,
      config_src: "cloudflare"
    });
    const tunnel = payload.result;
    if (typeof tunnel?.id !== "string" || tunnel.id === "") {
      throw new CloudflareApiError("Cloudflare \u521B\u5EFA Tunnel \u540E\u6CA1\u6709\u8FD4\u56DE id\u3002", { code: "invalid-response" });
    }
    return tunnel;
  }
  async function getTunnelToken(accountId, tunnelId) {
    const payload = await request(
      "GET",
      `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel/${encodeURIComponent(tunnelId)}/token`
    );
    const value = typeof payload.result === "string" ? payload.result.trim() : "";
    if (value === "") {
      throw new CloudflareApiError("Cloudflare \u6CA1\u6709\u8FD4\u56DE Tunnel Token\u3002", { code: "invalid-response" });
    }
    return value;
  }
  async function getTunnelConfiguration(accountId, tunnelId) {
    const payload = await request(
      "GET",
      `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel/${encodeURIComponent(tunnelId)}/configurations`
    );
    const config = payload.result?.config;
    return config !== null && typeof config === "object" && !Array.isArray(config) ? config : void 0;
  }
  async function putTunnelConfiguration(accountId, tunnelId, config) {
    return request(
      "PUT",
      `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel/${encodeURIComponent(tunnelId)}/configurations`,
      { config }
    );
  }
  async function listDnsRecords(zoneId, hostname) {
    const records = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const payload = await request(
        "GET",
        `/zones/${encodeURIComponent(zoneId)}/dns_records?name=${encodeURIComponent(hostname)}&per_page=${PAGE_SIZE}&page=${page}`
      );
      const items = Array.isArray(payload.result) ? payload.result : [];
      records.push(...items);
      if (!hasNextPage(payload, items.length, page)) break;
    }
    return records;
  }
  async function createDnsRecord(zoneId, hostname, target) {
    const payload = await request("POST", `/zones/${encodeURIComponent(zoneId)}/dns_records`, {
      type: "CNAME",
      name: hostname,
      content: target,
      proxied: true,
      ttl: 1
    });
    return payload.result;
  }
  async function patchDnsRecord(zoneId, recordId, patch) {
    const payload = await request(
      "PATCH",
      `/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(recordId)}`,
      patch
    );
    return payload.result;
  }
  async function deleteDnsRecord(zoneId, recordId) {
    return request(
      "DELETE",
      `/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(recordId)}`
    );
  }
  return {
    request,
    verifyToken,
    currentUserEmail,
    resolveZone,
    listZones,
    getOrganization,
    findAccessApplication,
    listAccessApplications,
    getAccessApplication,
    createAccessApplication,
    updateAccessApplication,
    deleteAccessApplication,
    listAccessPolicies,
    createAccessPolicy,
    updateAccessPolicy,
    findTunnel,
    createTunnel,
    getTunnelToken,
    getTunnelConfiguration,
    putTunnelConfiguration,
    listDnsRecords,
    createDnsRecord,
    patchDnsRecord,
    deleteDnsRecord
  };
}
function waitForRetry(ms, signal) {
  if (signal === void 0) return new Promise((resolve) => setTimeout(resolve, ms));
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
function normalizeHostnameCandidate(value) {
  const trimmed = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (trimmed === "" || trimmed.includes("\\")) return "";
  if (trimmed.includes("://")) {
    try {
      const url = new URL(trimmed);
      if (url.protocol !== "http:" && url.protocol !== "https:") return "";
      if (url.port !== "" || url.search !== "" || url.hash !== "" || url.username !== "" || url.password !== "") return "";
      const alternate = new URL(trimmed.replace(/^[a-z][a-z0-9+.-]*:/i, url.protocol === "https:" ? "http:" : "https:"));
      if (alternate.port !== "") return "";
      if (url.pathname !== "/" && url.pathname !== "") return "";
      return url.hostname.toLowerCase().replace(/\.$/, "");
    } catch {
      return "";
    }
  }
  if (/[:?#]/.test(trimmed)) return "";
  return trimmed.replace(/\/+$/, "").replace(/\.$/, "");
}
function coversHostname(app, hostname) {
  const candidates = [];
  if (typeof app?.domain === "string") candidates.push(app.domain);
  if (Array.isArray(app?.destinations)) {
    for (const destination of app.destinations) {
      if (destination?.type === "public" && typeof destination.uri === "string") candidates.push(destination.uri);
    }
  }
  return candidates.some((value) => normalizeHostnameCandidate(value) === hostname);
}
function targetsHostname(app, hostname) {
  if (coversHostname(app, hostname)) return true;
  if (Array.isArray(app?.destinations)) {
    for (const destination of app.destinations) {
      if (destination?.type !== "public" || typeof destination.uri !== "string") continue;
      const parsed = parsePublicDestination(destination.uri);
      if (parsed !== void 0 && parsed.hostname === hostname) return true;
    }
  }
  if (typeof app?.domain === "string") {
    const parsed = parsePublicDestination(app.domain);
    if (parsed !== void 0 && parsed.hostname === hostname) return true;
  }
  return false;
}
function parsePublicDestination(uri) {
  if (typeof uri !== "string") return void 0;
  const trimmed = uri.trim().toLowerCase();
  if (trimmed === "" || trimmed.includes("\\")) return void 0;
  if (trimmed.includes("://")) {
    try {
      const url = new URL(trimmed);
      if (url.protocol !== "http:" && url.protocol !== "https:") return void 0;
      if (url.port !== "" || url.search !== "" || url.hash !== "" || url.username !== "" || url.password !== "") return void 0;
      const alternate = new URL(trimmed.replace(/^[a-z][a-z0-9+.-]*:/i, url.protocol === "https:" ? "http:" : "https:"));
      if (alternate.port !== "") return void 0;
      const hostname2 = url.hostname.toLowerCase().replace(/\.$/, "");
      if (hostname2 === "") return void 0;
      return { hostname: hostname2, path: url.pathname };
    } catch {
      return void 0;
    }
  }
  if (/[:?#]/.test(trimmed)) return void 0;
  const slash = trimmed.indexOf("/");
  const rawHostname = slash === -1 ? trimmed : trimmed.slice(0, slash);
  const path = slash === -1 ? "/" : `/${trimmed.slice(slash + 1)}`;
  if (rawHostname === "" || /\s/.test(rawHostname) || rawHostname.includes("@")) return void 0;
  if (rawHostname.startsWith(".") || rawHostname.includes("..") || /[^a-z0-9.-]/.test(rawHostname)) return void 0;
  const hostname = rawHostname.replace(/\.+$/, "");
  if (hostname === "") return void 0;
  return { hostname, path };
}
function checkSingleHostDestination(app, hostname) {
  const rawDomain = app?.domain;
  let domainHost;
  if (rawDomain !== void 0 && rawDomain !== null) {
    if (typeof rawDomain !== "string") return "ambiguous-destinations";
    domainHost = normalizeHostnameCandidate(rawDomain);
    if (domainHost === "") return "ambiguous-destinations";
  }
  if (app?.destinations !== void 0 && app?.destinations !== null) {
    if (!Array.isArray(app.destinations)) return "ambiguous-destinations";
    if (app.destinations.length > 1) return "multi-destination";
    if (app.destinations.length === 1) {
      const destination = app.destinations[0];
      if (destination === null || typeof destination !== "object" || Array.isArray(destination)) return "ambiguous-destinations";
      if (destination.type !== "public") return "ambiguous-destinations";
      const parsed = parsePublicDestination(destination.uri);
      if (parsed === void 0) return "ambiguous-destinations";
      if (domainHost !== void 0 && domainHost !== parsed.hostname) return "ambiguous-destinations";
      if (parsed.hostname !== hostname) return "multi-destination";
      if (parsed.path !== "" && parsed.path !== "/") return "multi-destination";
      return "ok";
    }
  }
  if (domainHost === void 0) return "ambiguous-destinations";
  if (domainHost !== hostname) return "multi-destination";
  return "ok";
}
var MANAGED_APP_PREFIX_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
function managedAccessAppPrefix(app, hostname) {
  if (app?.type !== "self_hosted" || typeof app?.name !== "string") return void 0;
  const suffix = ` ${hostname}`;
  if (!app.name.endsWith(suffix)) return void 0;
  const prefix = app.name.slice(0, -suffix.length);
  return MANAGED_APP_PREFIX_PATTERN.test(prefix) ? prefix : void 0;
}
function managedAccessPolicyPrefix(policy) {
  if (!isPlainObject(policy) || typeof policy.name !== "string" || !policy.name.endsWith(" allow")) return void 0;
  const prefix = policy.name.slice(0, -" allow".length);
  return MANAGED_APP_PREFIX_PATTERN.test(prefix) ? prefix : void 0;
}
function resolveManagedAccessPrefix(app, hostname, policies, recordedAccessAppId) {
  const policyPrefix = policies.length === 1 ? managedAccessPolicyPrefix(policies[0]) : void 0;
  if (recordedAccessAppId !== "") {
    return app?.id === recordedAccessAppId ? policyPrefix : void 0;
  }
  const appPrefix = managedAccessAppPrefix(app, hostname);
  if (appPrefix === void 0 || policyPrefix === void 0 || appPrefix !== policyPrefix) return void 0;
  return appPrefix;
}
function isManagedAccessAppSignature(app, hostname) {
  return managedAccessAppPrefix(app, hostname) !== void 0 && checkSingleHostDestination(app, hostname) === "ok";
}
function accessIncludeRules(identities) {
  const rules = [];
  for (const raw of identities ?? []) {
    const value = typeof raw === "string" ? raw.trim() : "";
    if (value === "") continue;
    if (/^sub:/i.test(value)) {
      throw new CloudflareApiError(
        "\u81EA\u52A8\u521B\u5EFA\u7684 Access \u7B56\u7565\u4EC5\u652F\u6301\u5B8C\u6574\u90AE\u7BB1\u548C @\u57DF\u540D\uFF0C\u5F53\u524D\u914D\u7F6E\u5305\u542B sub: \u9879\u3002",
        { code: "unsupported-identity" }
      );
    }
    if (value.startsWith("@")) rules.push({ email_domain: { domain: value.slice(1) } });
    else rules.push({ email: { email: value } });
  }
  return rules;
}
function accessRuleKey(rule) {
  if (rule?.email && typeof rule.email.email === "string") {
    return `email:${rule.email.email.trim().toLowerCase()}`;
  }
  if (rule?.email_domain && typeof rule.email_domain.domain === "string") {
    return `email_domain:${rule.email_domain.domain.trim().toLowerCase()}`;
  }
  return void 0;
}
function accessRulesEqual(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right)) return false;
  const leftKeys = left.map(accessRuleKey);
  const rightKeys = right.map(accessRuleKey);
  if (leftKeys.some((key) => key === void 0) || rightKeys.some((key) => key === void 0)) return false;
  const uniqueLeft = new Set(leftKeys);
  const uniqueRight = new Set(rightKeys);
  if (uniqueLeft.size !== uniqueRight.size) return false;
  for (const key of uniqueLeft) if (!uniqueRight.has(key)) return false;
  return true;
}
function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
function isRecognizableAccessRule(rule) {
  if (!isPlainObject(rule)) return false;
  const keys = Object.keys(rule);
  if (keys.length !== 1) return false;
  if (keys[0] === "email") {
    return isPlainObject(rule.email) && Object.keys(rule.email).length === 1 && typeof rule.email.email === "string" && rule.email.email.trim() !== "";
  }
  if (keys[0] === "email_domain") {
    return isPlainObject(rule.email_domain) && Object.keys(rule.email_domain).length === 1 && typeof rule.email_domain.domain === "string" && rule.email_domain.domain.trim() !== "";
  }
  return false;
}
var MANAGED_ACCESS_POLICY_KEYS = /* @__PURE__ */ new Set([
  "id",
  "name",
  "decision",
  "precedence",
  "include",
  "exclude",
  "require",
  "reusable",
  "created_at",
  "updated_at",
  // Neutral read-only metadata Cloudflare echoes back on policy GET responses.
  "uid",
  "approval_required",
  "isolation_required",
  "purpose_justification_required",
  "approval_groups",
  "session_duration"
]);
function isEmptyOrAbsentList(value) {
  return value === void 0 || value === null || Array.isArray(value) && value.length === 0;
}
function isManagedAccessPolicy(policy, appPrefix) {
  if (!isPlainObject(policy)) return false;
  for (const key of Reflect.ownKeys(policy)) {
    if (typeof key !== "string" || !MANAGED_ACCESS_POLICY_KEYS.has(key)) return false;
  }
  if (policy.uid !== void 0 && (typeof policy.uid !== "string" || policy.uid === "")) return false;
  for (const flag of ["approval_required", "isolation_required", "purpose_justification_required"]) {
    if (policy[flag] !== void 0 && policy[flag] !== false) return false;
  }
  if (policy.approval_groups !== void 0 && policy.approval_groups !== null && !(Array.isArray(policy.approval_groups) && policy.approval_groups.length === 0)) return false;
  if (policy.session_duration !== void 0 && policy.session_duration !== null && policy.session_duration !== "") return false;
  if (policy.decision !== "allow") return false;
  if (policy.reusable !== void 0 && policy.reusable !== false) return false;
  if (policy.name !== `${appPrefix} allow`) return false;
  if (!isEmptyOrAbsentList(policy.require) || !isEmptyOrAbsentList(policy.exclude)) return false;
  if (!Array.isArray(policy.include) || policy.include.length === 0) return false;
  return policy.include.every(isRecognizableAccessRule);
}
var ACCESS_APP_WRITABLE_FIELDS = [
  "name",
  "domain",
  "type",
  "session_duration",
  "app_launcher_visible",
  "http_only_cookie_attribute",
  "same_site_cookie_attribute",
  "auto_redirect_to_identity",
  "allowed_idps",
  "cors_headers",
  "custom_deny_message",
  "custom_deny_url",
  "custom_non_identity_deny_url",
  "custom_pages",
  "enable_binding_cookie",
  "eager_redirect_cookie_setting",
  "logo_url",
  "options_preflight_bypass",
  "path_cookie_attribute",
  "service_auth_401_redirect",
  "skip_interstitial",
  "tags",
  "allow_authenticate_via_warp",
  "allow_iframe",
  "app_launcher_logo_url",
  "bg_color",
  "footer_links",
  "header_bg_color",
  "landing_page_design",
  "read_service_tokens_from_header",
  "skip_app_launcher_login_page"
];
var PWA_OVERRIDES_READBACK_MISSING = "\u8BFB\u56DE\u6821\u9A8C\u672A\u53D1\u73B0\u5168\u90E8 PWA \u516C\u5F00\u8DEF\u5F84\u8986\u76D6";
var ACCESS_POLICY_VERIFICATION_FAILED = "\u65E0\u6CD5\u5728\u66F4\u65B0 Access \u5E94\u7528\u540E\u6821\u9A8C Allow \u7B56\u7565\uFF0C\u8BF7\u7ACB\u5373\u5728 Cloudflare Zero Trust \u63A7\u5236\u53F0\u6838\u5BF9\u8BE5\u5E94\u7528\u7684\u8BBF\u95EE\u7B56\u7565\u3002";
function buildPwaPublicOverrides() {
  return PWA_PUBLIC_OVERRIDE_PATHS.map((path_pattern) => ({ behavior: "public", path_pattern }));
}
function mergePublicOverrides(existingOverrides) {
  const present = /* @__PURE__ */ new Set();
  for (const entry of existingOverrides) {
    if (entry?.behavior === "public" && typeof entry?.path_pattern === "string") present.add(entry.path_pattern);
  }
  const missing = PWA_PUBLIC_OVERRIDE_PATHS.filter((path) => !present.has(path)).map((path_pattern) => ({ behavior: "public", path_pattern }));
  return [...existingOverrides, ...missing];
}
function hasAllPwaPublicOverrides(app, hostname) {
  if (checkSingleHostDestination(app, hostname) !== "ok") return false;
  if (!Array.isArray(app.destinations) || app.destinations.length !== 1) return false;
  const overrides = app.destinations[0]?.overrides;
  if (!Array.isArray(overrides)) return false;
  const present = /* @__PURE__ */ new Set();
  for (const entry of overrides) {
    if (entry?.behavior === "public" && typeof entry?.path_pattern === "string") present.add(entry.path_pattern);
  }
  return PWA_PUBLIC_OVERRIDE_PATHS.every((path) => present.has(path));
}
function buildAccessAppPutBody(currentApp, host, displayName, expectedPolicy) {
  const body = {};
  for (const field of ACCESS_APP_WRITABLE_FIELDS) {
    if (Object.hasOwn(currentApp, field) && currentApp[field] !== void 0 && currentApp[field] !== null) {
      body[field] = currentApp[field];
    }
  }
  if (typeof body.name !== "string" || body.name.trim() === "") body.name = `${displayName} ${host}`;
  body.domain = host;
  body.type = "self_hosted";
  if (typeof body.session_duration !== "string" || body.session_duration.trim() === "") {
    body.session_duration = ACCESS_SESSION_DURATION;
  }
  const existingOverrides = Array.isArray(currentApp.destinations) && currentApp.destinations.length === 1 && Array.isArray(currentApp.destinations[0]?.overrides) ? currentApp.destinations[0].overrides : [];
  body.destinations = [{ type: "public", uri: host, overrides: mergePublicOverrides(existingOverrides) }];
  body.policies = [expectedPolicy];
  return body;
}
function verifyExpectedAllowPolicy(policiesAfter, rules, appPrefix) {
  return Array.isArray(policiesAfter) && policiesAfter.length === 1 && isManagedAccessPolicy(policiesAfter[0], appPrefix) && accessRulesEqual(policiesAfter[0].include, rules);
}
async function verifyAndRecoverAllowPolicy(api, accountId, appId, expectedPolicy, rules, appPrefix) {
  const fatal = () => new CloudflareApiError(ACCESS_POLICY_VERIFICATION_FAILED, { code: "access-policy-verification-failed" });
  const listPolicies = async () => {
    try {
      return await api.listAccessPolicies(accountId, appId);
    } catch (error) {
      if (error instanceof CloudflareApiError && error.code === "aborted") throw error;
      throw fatal();
    }
  };
  let policiesAfter = await listPolicies();
  if (verifyExpectedAllowPolicy(policiesAfter, rules, appPrefix)) return;
  const recover = async (task) => {
    try {
      await task();
    } catch (error) {
      if (error instanceof CloudflareApiError && error.code === "aborted") throw error;
      throw fatal();
    }
  };
  if (policiesAfter.length === 0) {
    await recover(() => api.createAccessPolicy(accountId, appId, expectedPolicy));
  } else if (policiesAfter.length === 1 && typeof policiesAfter[0]?.id === "string" && policiesAfter[0].id !== "") {
    await recover(() => api.updateAccessPolicy(accountId, appId, policiesAfter[0].id, expectedPolicy));
  } else {
    throw fatal();
  }
  policiesAfter = await listPolicies();
  if (!verifyExpectedAllowPolicy(policiesAfter, rules, appPrefix)) throw fatal();
}
async function readBackPublicOverrides(api, accountId, appId, host) {
  try {
    const appAfter = await api.getAccessApplication(accountId, appId);
    if (hasAllPwaPublicOverrides(appAfter, host)) return { status: "updated" };
    return { status: "failed", error: PWA_OVERRIDES_READBACK_MISSING };
  } catch (error) {
    if (error instanceof CloudflareApiError && error.code === "aborted") throw error;
    return { status: "failed", error: errorText(error) };
  }
}
function tunnelNameFor() {
  return SHARED_TUNNEL_NAME;
}
async function resolveSharedTunnel(api, accountId) {
  const tunnel = await api.findTunnel(accountId, SHARED_TUNNEL_NAME);
  return tunnel === void 0 ? void 0 : { name: SHARED_TUNNEL_NAME, tunnel };
}
function withPublishedApplication(current, hostname, service) {
  const config = current !== null && typeof current === "object" && !Array.isArray(current) ? current : {};
  const ingress = Array.isArray(config.ingress) ? config.ingress : [];
  const target = hostname.trim().toLowerCase().replace(/\.$/, "");
  const ruleHostname = (rule2) => typeof rule2?.hostname === "string" ? rule2.hostname.trim().toLowerCase().replace(/\.$/, "") : "";
  const hasPath = (rule2) => typeof rule2?.path === "string" && rule2.path !== "";
  const isTargetRule = (rule2) => ruleHostname(rule2) === target && !hasPath(rule2);
  const isCatchAll = (rule2) => (rule2?.hostname === void 0 || rule2?.hostname === null || rule2?.hostname === "") && !hasPath(rule2);
  const previous = ingress.find(isTargetRule);
  const rest = ingress.filter((rule2) => !isTargetRule(rule2) && !isCatchAll(rule2));
  const catchAlls = ingress.filter(isCatchAll);
  const catchAll = catchAlls.length > 0 ? catchAlls[catchAlls.length - 1] : { service: "http_status:404" };
  const rule = {
    ...previous !== null && typeof previous === "object" ? previous : {},
    hostname: target,
    service,
    originRequest: previous?.originRequest !== null && typeof previous?.originRequest === "object" && !Array.isArray(previous?.originRequest) ? previous.originRequest : {}
  };
  const wildcardIndex = rest.findIndex((item) => typeof item?.hostname === "string" && item.hostname.includes("*"));
  const ordered = wildcardIndex === -1 ? [...rest, rule] : [...rest.slice(0, wildcardIndex), rule, ...rest.slice(wildcardIndex)];
  return { ...config, ingress: [...ordered, catchAll] };
}
function removePublishedApplication(current, hostname) {
  const config = current !== null && typeof current === "object" && !Array.isArray(current) ? current : {};
  const ingress = Array.isArray(config.ingress) ? config.ingress : [];
  const target = hostname.trim().toLowerCase().replace(/\.$/, "");
  const ruleHostname = (rule) => typeof rule?.hostname === "string" ? rule.hostname.trim().toLowerCase().replace(/\.$/, "") : "";
  const hasPath = (rule) => typeof rule?.path === "string" && rule.path !== "";
  const isTargetRule = (rule) => ruleHostname(rule) === target && !hasPath(rule);
  const isCatchAll = (rule) => (rule?.hostname === void 0 || rule?.hostname === null || rule?.hostname === "") && !hasPath(rule);
  const rest = ingress.filter((rule) => !isTargetRule(rule) && !isCatchAll(rule));
  const catchAlls = ingress.filter(isCatchAll);
  const catchAll = catchAlls.length > 0 ? catchAlls[catchAlls.length - 1] : { service: "http_status:404" };
  return { ...config, ingress: [...rest, catchAll] };
}
async function provisionCloudflare({
  token,
  hostname,
  service,
  identities = [],
  fetchImpl = globalThis.fetch,
  apiBase = DEFAULT_CLOUDFLARE_API_BASE,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  displayName = "EasyDSH",
  managedAccessAppId = "",
  signal
}) {
  const host = normalizePublicHostname(hostname);
  if (typeof service !== "string" || service.trim() === "") {
    throw new CloudflareApiError("\u65E0\u6CD5\u8BFB\u53D6 EasyDSH \u7684\u76D1\u542C\u5730\u5740\u3002", { code: "service-unavailable" });
  }
  const normalizedToken = normalizeCloudflareApiToken(token);
  const recordedAccessAppId = typeof managedAccessAppId === "string" ? managedAccessAppId.trim() : "";
  const initialRules = accessIncludeRules(identities);
  const budget = createBudget(PROVISION_TIMEOUT_MS, signal);
  const api = createCloudflareClient({ token: normalizedToken, fetchImpl, apiBase, timeoutMs, displayName, signal: budget.effectiveSignal });
  return withCloudflareQueue(async () => {
    await api.verifyToken();
    const zone = await api.resolveZone(host);
    const teamDomain = await api.getOrganization(zone.accountId);
    const accessCandidates = await api.listAccessApplications(zone.accountId, host);
    if (accessCandidates.length > 1) {
      throw new CloudflareApiError(
        `\u68C0\u6D4B\u5230\u591A\u4E2A Access \u5E94\u7528\u540C\u65F6\u6307\u5411\u4E3B\u673A\u540D ${host}\uFF08${accessCandidates.map((candidate) => String(candidate?.name ?? candidate?.id ?? "\u672A\u77E5")).join("\u3001")}\uFF09\u3002\u8BF7\u5148\u5728 Cloudflare \u63A7\u5236\u53F0\u786E\u8BA4\u5E76\u79FB\u9664\u591A\u4F59\u5E94\u7528\u540E\u91CD\u8BD5\uFF1B\u672C\u6B21\u672A\u4FEE\u6539\u4EFB\u4F55 Cloudflare \u8D44\u6E90\u3002`,
        { code: "access-policy-mismatch" }
      );
    }
    const existingApp = accessCandidates[0];
    if (existingApp !== void 0 && existingApp.type !== "self_hosted") {
      throw new CloudflareApiError(
        `\u5DF2\u627E\u5230 Access \u5E94\u7528 ${host}\uFF0C\u4F46\u5176\u7C7B\u578B\u4E3A ${String(existingApp.type ?? "\u672A\u77E5")}\uFF0C\u4E0D\u662F self_hosted\u3002\u8BF7\u5728 Cloudflare \u63A7\u5236\u53F0\u79FB\u9664\u6216\u6539\u540D\u8BE5\u5E94\u7528\u540E\u91CD\u8BD5\u3002`,
        { code: "access-app-type-mismatch" }
      );
    }
    const sharedTunnel = await resolveSharedTunnel(api, zone.accountId);
    const existingTunnel = sharedTunnel?.tunnel;
    const tunnelName = sharedTunnel?.name ?? tunnelNameFor();
    const existingTarget = existingTunnel === void 0 ? null : `${existingTunnel.id}.cfargotunnel.com`.toLowerCase();
    const recordsBefore = sameNameRecords(await api.listDnsRecords(zone.zoneId, host), host);
    assertDnsAvailable(host, recordsBefore, existingTarget);
    let ownerEmail = "";
    let app = existingApp;
    let rules = initialRules;
    if (rules.length === 0) {
      ownerEmail = await api.currentUserEmail();
      rules = [{ email: { email: ownerEmail } }];
    }
    let accessPoliciesUnchanged = false;
    let accessPoliciesUpdated = false;
    let accessAppManaged = false;
    let accessPublicOverridesStatus;
    let accessPublicOverridesError;
    const setOverridesStatus = (readback) => {
      accessPublicOverridesStatus = readback.status;
      accessPublicOverridesError = readback.error;
    };
    if (app === void 0) {
      let fallbackError;
      try {
        app = await api.createAccessApplication(zone.accountId, host, rules, { publicOverrides: true });
      } catch (error) {
        if (!(error instanceof CloudflareApiError) || error.status !== 400 && error.status !== 422) throw error;
        fallbackError = error;
        app = await api.createAccessApplication(zone.accountId, host, rules, { publicOverrides: false });
      }
      accessAppManaged = true;
      if (fallbackError === void 0) {
        if (typeof app.id !== "string" || app.id === "") {
          throw new CloudflareApiError(`Cloudflare \u521B\u5EFA Access \u5E94\u7528 ${host} \u540E\u6CA1\u6709\u8FD4\u56DE\u5E94\u7528 ID\u3002`, { code: "invalid-response" });
        }
        const expectedPolicy = { name: `${displayName} allow`, decision: "allow", include: rules, precedence: 1 };
        await verifyAndRecoverAllowPolicy(api, zone.accountId, app.id, expectedPolicy, rules, displayName);
        setOverridesStatus(await readBackPublicOverrides(api, zone.accountId, app.id, host));
      } else {
        accessPublicOverridesStatus = "failed";
        accessPublicOverridesError = errorText(fallbackError);
      }
    } else {
      if (typeof app.id !== "string" || app.id === "") {
        throw new CloudflareApiError(`\u5DF2\u627E\u5230 Access \u5E94\u7528 ${host}\uFF0C\u4F46 Cloudflare \u6CA1\u6709\u8FD4\u56DE\u5E94\u7528 ID\u3002`, { code: "invalid-response" });
      }
      const destinationCheck = checkSingleHostDestination(app, host);
      const policies = await api.listAccessPolicies(zone.accountId, app.id);
      const managedPrefix = resolveManagedAccessPrefix(app, host, policies, recordedAccessAppId);
      const managedPolicy = managedPrefix !== void 0 && policies.length === 1 && isManagedAccessPolicy(policies[0], managedPrefix);
      accessAppManaged = destinationCheck === "ok" && (recordedAccessAppId !== "" ? app.id === recordedAccessAppId : managedPolicy);
      if (policies.length === 1 && policies[0]?.decision === "allow" && isEmptyOrAbsentList(policies[0]?.exclude) && isEmptyOrAbsentList(policies[0]?.require) && accessRulesEqual(policies[0]?.include, rules)) {
        accessPoliciesUnchanged = true;
      } else if (destinationCheck === "ok" && managedPolicy) {
        await api.updateAccessPolicy(zone.accountId, app.id, policies[0].id, {
          name: policies[0].name,
          decision: "allow",
          include: rules,
          ...Number.isInteger(policies[0].precedence) ? { precedence: policies[0].precedence } : {}
        });
        accessPoliciesUpdated = true;
      } else {
        throw new CloudflareApiError(
          `\u5DF2\u627E\u5230 Access \u5E94\u7528 ${host}\uFF0C\u4F46\u5176\u8BBF\u95EE\u7B56\u7565\u4E0E\u5F53\u524D allowedIdentities \u4E0D\u4E00\u81F4\uFF0C\u6216\u4E0D\u662F EasyDSH \u7BA1\u7406\u7684\u7B80\u6613\u5355\u4E3B\u673A Allow \u7B56\u7565${destinationCheck === "ok" ? "" : `\uFF08destination \u6821\u9A8C\uFF1A${destinationCheck}\uFF09`}\u3002\u8BF7\u5728 Cloudflare \u63A7\u5236\u53F0\u5BF9\u9F50\u7B56\u7565\uFF0C\u6216\u6E05\u7A7A\u672C\u5730 allowedIdentities \u540E\u91CD\u8BD5\uFF1B\u672C\u6B21\u672A\u4FEE\u6539 Tunnel/DNS\u3002`,
          { code: "access-policy-mismatch" }
        );
      }
      if (accessAppManaged === true && managedPolicy) {
        const expectedPolicy = {
          name: policies[0].name,
          decision: "allow",
          include: rules,
          precedence: Number.isInteger(policies[0].precedence) ? policies[0].precedence : 1
        };
        let currentApp;
        let readError;
        try {
          currentApp = await api.getAccessApplication(zone.accountId, app.id);
        } catch (error) {
          if (error instanceof CloudflareApiError && error.code === "aborted") throw error;
          readError = error;
        }
        if (readError !== void 0) {
          accessPublicOverridesStatus = "failed";
          accessPublicOverridesError = errorText(readError);
        } else if (checkSingleHostDestination(currentApp, host) !== "ok") {
          accessPublicOverridesStatus = "failed";
          accessPublicOverridesError = PWA_OVERRIDES_READBACK_MISSING;
        } else if (hasAllPwaPublicOverrides(currentApp, host)) {
          accessPublicOverridesStatus = "unchanged";
        } else {
          let putError;
          try {
            await api.updateAccessApplication(zone.accountId, app.id, buildAccessAppPutBody(currentApp, host, displayName, expectedPolicy));
          } catch (error) {
            if (error instanceof CloudflareApiError && error.code === "aborted") throw error;
            putError = error;
          }
          await verifyAndRecoverAllowPolicy(api, zone.accountId, app.id, expectedPolicy, rules, managedPrefix);
          if (putError !== void 0) {
            accessPublicOverridesStatus = "failed";
            accessPublicOverridesError = errorText(putError);
          } else {
            setOverridesStatus(await readBackPublicOverrides(api, zone.accountId, app.id, host));
          }
        }
      } else {
        accessPublicOverridesStatus = "skipped";
      }
    }
    if (typeof app.aud !== "string" || app.aud === "") {
      throw new CloudflareApiError(`\u5DF2\u627E\u5230 Access \u5E94\u7528 ${host}\uFF0C\u4F46 Cloudflare \u6CA1\u6709\u8FD4\u56DE AUD\u3002`, { code: "invalid-response" });
    }
    let tunnel = existingTunnel;
    if (tunnel === void 0) {
      tunnel = await api.createTunnel(zone.accountId, tunnelName);
    }
    const tunnelToken = await api.getTunnelToken(zone.accountId, tunnel.id);
    const target = `${tunnel.id}.cfargotunnel.com`;
    await updateTunnelConfiguration({
      api,
      accountId: zone.accountId,
      tunnelId: tunnel.id,
      budget,
      buildNext: (currentConfig) => withPublishedApplication(currentConfig, host, service)
    });
    const records = sameNameRecords(await api.listDnsRecords(zone.zoneId, host), host);
    assertDnsAvailable(host, records, target.toLowerCase());
    let createdDns = false;
    let updatedDns = false;
    if (records.length === 1) {
      const record = records[0];
      if (record.proxied !== true) {
        await api.patchDnsRecord(zone.zoneId, record.id, { proxied: true });
        updatedDns = true;
      }
    } else {
      await api.createDnsRecord(zone.zoneId, host, target);
      createdDns = true;
    }
    return {
      publicHostname: host,
      teamDomain,
      audience: app.aud,
      accessAppManaged,
      tunnelToken,
      tunnelId: tunnel.id,
      tunnelName,
      accessAppId: app.id,
      dnsTarget: target,
      accessAppCreated: existingApp === void 0,
      accessAppReused: existingApp !== void 0,
      accessPoliciesUnchanged,
      accessPoliciesUpdated,
      accessPublicOverridesStatus,
      accessPublicOverridesError,
      tunnelCreated: existingTunnel === void 0,
      dnsRecordCreated: createdDns,
      dnsRecordUpdated: updatedDns,
      ownerEmail: ownerEmail === "" ? void 0 : ownerEmail
    };
  });
}
async function cleanupCloudflare({
  token,
  hostname,
  managedAccessAppId = "",
  displayName = "EasyDSH",
  fetchImpl = globalThis.fetch,
  apiBase = DEFAULT_CLOUDFLARE_API_BASE,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal
}) {
  const host = normalizePublicHostname(hostname);
  const normalizedToken = normalizeCloudflareApiToken(token);
  const recordedAccessAppId = typeof managedAccessAppId === "string" ? managedAccessAppId.trim() : "";
  const budget = createBudget(CLEANUP_TIMEOUT_MS, signal);
  const api = createCloudflareClient({ token: normalizedToken, fetchImpl, apiBase, timeoutMs, signal: budget.effectiveSignal });
  return withCloudflareQueue(async () => {
    const result = {
      accessAppDeleted: false,
      dnsRecordsDeleted: 0,
      ingressRemoved: false,
      tunnelKept: true,
      errors: [],
      cloudMutationStarted: false
    };
    const rethrowEarlyAbort = (error) => {
      if (error instanceof CloudflareApiError && error.code === "aborted" && !result.cloudMutationStarted) throw error;
    };
    const throwIfPreMutationAborted = () => {
      if (!result.cloudMutationStarted && budget.externalSignal?.aborted === true) {
        throw new CloudflareApiError(`Cloudflare API \u8BF7\u6C42\u5DF2\u53D6\u6D88\uFF08\u6E05\u7406 ${host}\uFF09\u3002`, { code: "aborted" });
      }
    };
    let zone;
    try {
      zone = await api.resolveZone(host);
    } catch (error) {
      if (error instanceof CloudflareApiError && error.code === "aborted") throw error;
      result.errors.push(`\u89E3\u6790 Zone \u5931\u8D25\uFF1A${errorText(error)}`);
      throwIfPreMutationAborted();
      return result;
    }
    let tunnel;
    try {
      tunnel = (await resolveSharedTunnel(api, zone.accountId))?.tunnel;
    } catch (error) {
      if (error instanceof CloudflareApiError && error.code === "aborted") throw error;
      result.errors.push(`\u67E5\u627E\u5171\u4EAB Tunnel \u5931\u8D25\uFF1A${errorText(error)}`);
      throwIfPreMutationAborted();
      return result;
    }
    if (tunnel !== void 0) {
      try {
        const status = await updateTunnelConfiguration({
          api,
          accountId: zone.accountId,
          tunnelId: tunnel.id,
          budget,
          buildNext: (current) => {
            const ingress = Array.isArray(current?.ingress) ? current.ingress : [];
            const hasTarget = ingress.some((rule) => typeof rule?.hostname === "string" && rule.hostname.trim().toLowerCase().replace(/\.$/, "") === host && !(typeof rule?.path === "string" && rule.path !== ""));
            if (!hasTarget) return void 0;
            return removePublishedApplication(current, host);
          },
          onBeforeWrite: () => {
            result.cloudMutationStarted = true;
          }
        });
        result.ingressRemoved = status === "updated";
      } catch (error) {
        rethrowEarlyAbort(error);
        result.errors.push(`\u79FB\u9664 ingress \u89C4\u5219\u5931\u8D25\uFF1A${errorText(error)}`);
      }
      try {
        const target = `${tunnel.id}.cfargotunnel.com`.toLowerCase();
        const records = sameNameRecords(await api.listDnsRecords(zone.zoneId, host), host);
        const matching = records.filter((record) => record?.type === "CNAME" && typeof record?.content === "string" && record.content.toLowerCase().replace(/\.$/, "") === target);
        for (const record of matching) {
          try {
            result.cloudMutationStarted = true;
            await api.deleteDnsRecord(zone.zoneId, record.id);
            result.dnsRecordsDeleted += 1;
          } catch (error) {
            if (isNotFound(error)) result.dnsRecordsDeleted += 1;
            else {
              rethrowEarlyAbort(error);
              result.errors.push(`\u5220\u9664 DNS \u8BB0\u5F55 ${record.name ?? host} \u5931\u8D25\uFF1A${errorText(error)}`);
            }
          }
        }
      } catch (error) {
        rethrowEarlyAbort(error);
        result.errors.push(`\u8BFB\u53D6 DNS \u8BB0\u5F55\u5931\u8D25\uFF1A${errorText(error)}`);
      }
    } else {
      try {
        const records = sameNameRecords(await api.listDnsRecords(zone.zoneId, host), host);
        if (records.length > 0) {
          result.errors.push(`\u5171\u4EAB Tunnel \u4E0D\u5B58\u5728\uFF0C\u4F46 DNS \u8BB0\u5F55 ${host} \u4ECD\u5B58\u5728 ${records.length} \u6761\u540C\u540D\u8BB0\u5F55\uFF0C\u65E0\u6CD5\u786E\u8BA4\u79FB\u9664DNS\uFF1B\u8BF7\u5148\u5728 Cloudflare \u63A7\u5236\u53F0\u6838\u5BF9\u540E\u91CD\u8BD5\u3002`);
        }
      } catch (error) {
        rethrowEarlyAbort(error);
        result.errors.push(`\u5171\u4EAB Tunnel \u4E0D\u5B58\u5728\uFF0C\u8BFB\u53D6\u540C\u540D DNS \u8BB0\u5F55\u5931\u8D25\uFF0C\u65E0\u6CD5\u786E\u8BA4\u79FB\u9664DNS\uFF1A${errorText(error)}`);
      }
    }
    try {
      const apps = await api.listAccessApplications(zone.accountId, host);
      if (apps.length > 1) {
        result.accessAppSkipped = "ambiguous-destinations";
      } else if (apps.length === 1) {
        const app = apps[0];
        if (app?.type !== "self_hosted") {
          result.accessAppSkipped = "not-managed";
        } else {
          const destinationCheck = checkSingleHostDestination(app, host);
          if (destinationCheck !== "ok") {
            result.accessAppSkipped = destinationCheck;
          } else {
            let owned = false;
            let checked = true;
            if (recordedAccessAppId !== "") {
              owned = app.id === recordedAccessAppId;
            } else if (typeof app.id === "string" && app.id !== "" && isManagedAccessAppSignature(app, host)) {
              try {
                const policies = await api.listAccessPolicies(zone.accountId, app.id);
                const managedPrefix = resolveManagedAccessPrefix(app, host, policies, "");
                owned = managedPrefix !== void 0 && policies.length === 1 && isManagedAccessPolicy(policies[0], managedPrefix);
              } catch (error) {
                rethrowEarlyAbort(error);
                checked = false;
                result.errors.push(`\u8BFB\u53D6 Access \u5E94\u7528\u7B56\u7565\u5931\u8D25\uFF1A${errorText(error)}`);
              }
            }
            if (!owned) {
              result.accessAppSkipped = checked ? "not-managed" : "not-managed-or-ambiguous";
            } else {
              try {
                result.cloudMutationStarted = true;
                await api.deleteAccessApplication(zone.accountId, app.id);
                result.accessAppDeleted = true;
              } catch (error) {
                if (isNotFound(error)) result.accessAppDeleted = true;
                else result.errors.push(`\u5220\u9664 Access \u5E94\u7528\u5931\u8D25\uFF1A${errorText(error)}`);
              }
            }
          }
        }
      }
    } catch (error) {
      rethrowEarlyAbort(error);
      result.errors.push(`\u67E5\u627E Access \u5E94\u7528\u5931\u8D25\uFF1A${errorText(error)}`);
    }
    throwIfPreMutationAborted();
    return result;
  });
}
function sameNameRecords(records, hostname) {
  return records.filter((record) => typeof record?.name === "string" && record.name.toLowerCase().replace(/\.$/, "") === hostname);
}
function assertDnsAvailable(hostname, records, target) {
  if (records.length > 1) {
    throw new CloudflareApiError(
      `DNS \u8BB0\u5F55 ${hostname} \u5B58\u5728\u591A\u6761\u540C\u540D\u8BB0\u5F55\uFF1B\u8BF7\u5148\u5728 Cloudflare \u53EA\u4FDD\u7559\u4E00\u6761\u540E\u91CD\u8BD5\u3002`,
      { code: "dns-conflict" }
    );
  }
  if (records.length === 0) return;
  const record = records[0];
  const content = typeof record.content === "string" ? record.content.toLowerCase().replace(/\.$/, "") : "";
  if (target === null || record.type !== "CNAME" || content !== target) {
    throw new CloudflareApiError(
      `DNS \u8BB0\u5F55 ${hostname} \u5DF2\u5B58\u5728\u4E14\u6307\u5411\u5176\u4ED6\u76EE\u6807\uFF08${record.type ?? "?"} ${record.content ?? "?"}\uFF09\u3002\u8BF7\u5148\u5728 Cloudflare \u63A7\u5236\u53F0\u786E\u8BA4\u6216\u79FB\u9664\u8FD9\u6761\u8BB0\u5F55\u540E\u91CD\u8BD5\u3002`,
      { code: "dns-conflict" }
    );
  }
}

// scripts/lifecycle-core.mjs
import { spawn as spawnProcess, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
var PACKAGE_NAME = "easydsh";
var MAX_PACKAGE_NAME_LENGTH = 214;
var PACKAGE_NAME_RE = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/iu;
function isPackageName(value) {
  return typeof value === "string" && value.length <= MAX_PACKAGE_NAME_LENGTH && PACKAGE_NAME_RE.test(value);
}
var PNPM_JS_ENTRY_RE = /^pnpm(?:[-.]?\w+)?\.(?:c?js|mjs)$/iu;
var UPDATE_TIMEOUT_MS = 12e4;
var MAX_OUTPUT_CHARS = 2e3;
var RUNTIME_PNPM_PATHS = [
  join("Resources", "runtime", "primary-runtime", "dependencies", "pnpm", "bin", "pnpm.mjs"),
  join("runtime", "primary-runtime", "dependencies", "pnpm", "bin", "pnpm.mjs")
];
var MAX_ANCESTOR_LEVELS = 8;
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function defaultReadPackage(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}
function truncateText(text, max) {
  const value = typeof text === "string" ? text.trim() : "";
  return value.length > max ? `${value.slice(0, max - 1)}\u2026` : value;
}
function readInstalledPackageVersion(profileDir, name2) {
  try {
    const parsed = JSON.parse(readFileSync(join(profileDir, "node_modules", name2, "package.json"), "utf8"));
    return typeof parsed.version === "string" ? parsed.version : "";
  } catch {
    return "";
  }
}
function looksLikeProfileDir(dir, { exists, readPackage }) {
  const packageFile = join(dir, "package.json");
  if (!exists(packageFile)) return false;
  if (!exists(join(dir, "node_modules"))) return false;
  try {
    const parsed = readPackage(packageFile);
    return isRecord(parsed) && isRecord(parsed.dsh) && Object.hasOwn(parsed.dsh, "profile");
  } catch {
    return false;
  }
}
function profileDirFromModuleFile(moduleFile, {
  exists = existsSync,
  readPackage = defaultReadPackage
} = {}) {
  if (typeof moduleFile !== "string" || moduleFile === "") return null;
  let dir = dirname(moduleFile);
  for (let level = 0; level < 12; level += 1) {
    if (looksLikeProfileDir(dir, { exists, readPackage })) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}
function resolveProfileDir({
  moduleUrl = import.meta.url,
  env = process.env,
  exists = existsSync,
  readPackage = defaultReadPackage,
  home = homedir()
} = {}) {
  let moduleFile = "";
  try {
    moduleFile = fileURLToPath(moduleUrl);
  } catch {
    moduleFile = "";
  }
  const fromModule = profileDirFromModuleFile(moduleFile, { exists, readPackage });
  if (fromModule !== null) return fromModule;
  const dshHome = typeof env?.DSH_HOME === "string" && env.DSH_HOME.trim() !== "" ? env.DSH_HOME.trim() : join(home, ".dsh");
  const fallback = join(dshHome, "profiles", "desktop");
  return exists(join(fallback, "package.json")) ? fallback : null;
}
function resolveBundledPnpm({ env = process.env, execPath = process.execPath, exists = existsSync } = {}) {
  const bases = [];
  const override = typeof env?.DSH_DESKTOP_NODE_EXECUTABLE === "string" ? env.DSH_DESKTOP_NODE_EXECUTABLE.trim() : "";
  if (override !== "") bases.push(override);
  if (typeof execPath === "string" && execPath !== "") bases.push(execPath);
  for (const base of bases) {
    let dir = dirname(base);
    for (let level = 0; level < MAX_ANCESTOR_LEVELS; level += 1) {
      for (const relative of RUNTIME_PNPM_PATHS) {
        const candidate = join(dir, relative);
        if (exists(candidate)) return candidate;
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  const npmExec = typeof env?.npm_execpath === "string" ? env.npm_execpath.trim() : "";
  if (npmExec !== "" && PNPM_JS_ENTRY_RE.test(basename(npmExec)) && exists(npmExec)) return npmExec;
  return null;
}
function sanitizePnpmEnv(ambient, { nodeExec } = {}) {
  const env = { ...ambient ?? {} };
  for (const key of Object.keys(env)) {
    if (/^(?:TUNNEL_|CLOUDFLARE_)/iu.test(key) || /(?:^|_)(?:API_?KEY|TOKEN|SECRET|PASSWORD|PRIVATE_?KEY|AUTH)$/iu.test(key)) {
      delete env[key];
    }
  }
  if (typeof nodeExec === "string" && nodeExec !== "") {
    const nodeDir = dirname(nodeExec);
    const currentPath = typeof env.PATH === "string" ? env.PATH : "";
    const segments = currentPath === "" ? [] : currentPath.split(delimiter);
    if (!segments.includes(nodeDir)) {
      env.PATH = currentPath === "" ? nodeDir : `${nodeDir}${delimiter}${currentPath}`;
    }
  }
  env.ELECTRON_RUN_AS_NODE = "1";
  return env;
}
function isPidAlive(pid, { kill = process.kill } = {}) {
  if (!Number.isSafeInteger(pid) || pid === 0) return false;
  try {
    kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}
function parsePidFromText(text) {
  const match = typeof text === "string" ? text.trim().match(/^(\d+)$/) : null;
  if (match === null) return null;
  const pid = Number(match[1]);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}
function pluginManagerRunFile(profileDir) {
  return join(profileDir, ".plugin-manager", "run.json");
}
function recordPluginManagerRun(profileDir, pid, grouped) {
  if (typeof profileDir !== "string" || profileDir === "") return false;
  if (!Number.isSafeInteger(pid) || pid <= 0 || typeof grouped !== "boolean") return false;
  const runFile = pluginManagerRunFile(profileDir);
  const dir = dirname(runFile);
  const tmpFile = `${runFile}.${process.pid}.${pid}.tmp`;
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(tmpFile, `${JSON.stringify({ pid, grouped })}
`, { mode: 384 });
    renameSync(tmpFile, runFile);
    return true;
  } catch {
    try {
      unlinkSync(tmpFile);
    } catch {
    }
    return false;
  }
}
function clearPluginManagerRunIfExited(profileDir, pid, grouped, { platform = process.platform, kill = process.kill } = {}) {
  if (typeof profileDir !== "string" || profileDir === "") return;
  if (grouped && platform !== "win32" && Number.isSafeInteger(pid) && pid > 0) {
    try {
      kill(-pid, 0);
      return;
    } catch (error) {
      if (error?.code !== "ESRCH") return;
    }
  }
  try {
    unlinkSync(pluginManagerRunFile(profileDir));
  } catch {
  }
}
function hasActivePluginManagerRun(profileDir, { isAlive = isPidAlive, platform = process.platform } = {}) {
  const runFile = pluginManagerRunFile(profileDir);
  if (!existsSync(runFile)) return false;
  try {
    const parsed = JSON.parse(readFileSync(runFile, "utf8"));
    const pid = parsed?.pid;
    const grouped = parsed?.grouped;
    if (!Number.isSafeInteger(pid) || pid <= 0 || typeof grouped !== "boolean") return true;
    const target = grouped && platform !== "win32" ? -pid : pid;
    return isAlive(target);
  } catch {
    return true;
  }
}
async function withProfileLock(profileDir, operation, { isAlive = isPidAlive, platform = process.platform } = {}) {
  const lockPath = join(profileDir, "package.json.lock");
  const makeBusyError = () => Object.assign(new Error("profile package.json.lock is held by another operation"), { code: "profile-locked" });
  let acquired = false;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await writeFile(lockPath, `${process.pid}
`, { mode: 384, flag: "wx" });
      acquired = true;
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      let stale = false;
      try {
        const holderPid = parsePidFromText(readFileSync(lockPath, "utf8"));
        if (holderPid !== null && !isAlive(holderPid)) {
          await unlink(lockPath).catch(() => {
          });
          stale = true;
        }
      } catch {
        stale = false;
      }
      if (!stale || attempt === 1) throw makeBusyError();
    }
  }
  try {
    if (hasActivePluginManagerRun(profileDir, { isAlive, platform })) throw makeBusyError();
    return await operation();
  } finally {
    if (acquired) await unlink(lockPath).catch(() => {
    });
  }
}
function killProcessTree(child, signal, { platform = process.platform, kill = process.kill, spawnSyncFn = spawnSync } = {}) {
  const pid = child?.pid;
  if (platform === "win32") {
    if (signal === "SIGKILL" && Number.isInteger(pid) && pid > 0) {
      try {
        spawnSyncFn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
      } catch {
      }
    }
    try {
      child?.kill?.(signal);
    } catch {
    }
    return;
  }
  let groupKilled = false;
  if (Number.isInteger(pid) && pid > 0) {
    try {
      kill(-pid, signal);
      groupKilled = true;
    } catch {
      groupKilled = false;
    }
  }
  if (!groupKilled) {
    try {
      child?.kill?.(signal);
    } catch {
    }
  }
}
function runPnpmUpdateAsync({
  cwd,
  env = process.env,
  execPath = process.execPath,
  pnpmPath,
  packageName = PACKAGE_NAME,
  timeoutMs = UPDATE_TIMEOUT_MS,
  killGraceMs = 3e3,
  killSettleMs = 5e3,
  platform = process.platform,
  kill = process.kill,
  spawn = spawnProcess,
  readVersion
} = {}) {
  const override = typeof env?.DSH_DESKTOP_NODE_EXECUTABLE === "string" ? env.DSH_DESKTOP_NODE_EXECUTABLE.trim() : "";
  const nodeExec = override !== "" ? override : execPath;
  const readInstalled = typeof readVersion === "function" ? (dir) => readVersion(dir, packageName) : (dir) => readInstalledPackageVersion(dir, packageName);
  const before = readInstalled(cwd);
  return new Promise((resolvePromise) => {
    let settled = false;
    let timedOut = false;
    let stdoutText = "";
    let stderrText = "";
    let timer = null;
    let killTimer = null;
    let settleTimer = null;
    const timeoutResult = () => ({
      ok: false,
      code: "update-timeout",
      detail: `\u66F4\u65B0\u8D85\u65F6\uFF08${Math.round(timeoutMs / 1e3)} \u79D2\uFF09`
    });
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      if (killTimer !== null) clearTimeout(killTimer);
      if (settleTimer !== null) clearTimeout(settleTimer);
      resolvePromise(result);
    };
    let child;
    try {
      child = spawn(nodeExec, [pnpmPath, "update", packageName], {
        cwd,
        env: sanitizePnpmEnv(env, { nodeExec }),
        detached: platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"]
      });
    } catch (error) {
      finish({ ok: false, code: "update-failed", detail: error instanceof Error ? error.message : String(error) });
      return;
    }
    if (child === null || typeof child !== "object") {
      finish({ ok: false, code: "update-failed", detail: "spawn returned no child process" });
      return;
    }
    const grouped = platform !== "win32";
    const recordedRun = Number.isSafeInteger(child.pid) && child.pid > 0 ? recordPluginManagerRun(cwd, child.pid, grouped) : false;
    const escalateToKill = () => {
      killProcessTree(child, "SIGKILL", { platform, kill });
      if (killSettleMs > 0) {
        settleTimer = setTimeout(() => {
          finish(timeoutResult());
        }, killSettleMs);
      } else {
        finish(timeoutResult());
      }
    };
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child, "SIGTERM", { platform, kill });
        if (killGraceMs > 0) {
          killTimer = setTimeout(escalateToKill, killGraceMs);
        } else {
          escalateToKill();
        }
      }, timeoutMs);
    }
    child.stdout?.on?.("data", (chunk) => {
      if (stdoutText.length < MAX_OUTPUT_CHARS * 2) stdoutText += String(chunk);
    });
    child.stderr?.on?.("data", (chunk) => {
      if (stderrText.length < MAX_OUTPUT_CHARS * 2) stderrText += String(chunk);
    });
    child.on?.("error", (error) => {
      if (timedOut) {
        finish(timeoutResult());
        return;
      }
      if (recordedRun) clearPluginManagerRunIfExited(cwd, child.pid, grouped, { platform, kill });
      finish({ ok: false, code: "update-failed", detail: error instanceof Error ? error.message : String(error) });
    });
    child.on?.("close", (status) => {
      if (recordedRun) clearPluginManagerRunIfExited(cwd, child.pid, grouped, { platform, kill });
      if (timedOut) {
        finish(timeoutResult());
        return;
      }
      if (status !== 0) {
        const err = truncateText(stderrText, MAX_OUTPUT_CHARS);
        const out = truncateText(stdoutText, MAX_OUTPUT_CHARS);
        const detail = err !== "" ? err : out;
        finish({
          ok: false,
          code: "update-failed",
          detail: detail === "" ? `\u9000\u51FA\u7801 ${status ?? "null"}` : `\u9000\u51FA\u7801 ${status ?? "null"}\uFF1A${detail}`
        });
        return;
      }
      const after = readInstalled(cwd);
      finish({ ok: true, before, after });
    });
  });
}

// src/owned-plugins.js
import { existsSync as existsSync2, readFileSync as readFileSync2 } from "node:fs";
import { join as join2 } from "node:path";
var OWNED_SPEC_RE = /^github:chenpey\//iu;
var SELF_MANAGED_PACKAGES = /* @__PURE__ */ new Set(["@local/easydev"]);
function isRecord2(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function listOwnedPackages(profileDir, { exists = existsSync2, readFile } = {}) {
  if (typeof profileDir !== "string" || profileDir === "") return [];
  const manifestFile = join2(profileDir, "package.json");
  if (!exists(manifestFile)) return [];
  let manifest;
  try {
    manifest = JSON.parse(typeof readFile === "function" ? readFile(manifestFile) : readFileSync2(manifestFile, "utf8"));
  } catch {
    return [];
  }
  if (!isRecord2(manifest) || !isRecord2(manifest.dependencies)) return [];
  const packages = [];
  for (const [name2, spec] of Object.entries(manifest.dependencies)) {
    if (typeof spec !== "string" || !OWNED_SPEC_RE.test(spec.trim())) continue;
    if (SELF_MANAGED_PACKAGES.has(name2)) continue;
    if (!isPackageName(name2)) continue;
    const version = readInstalledPackageVersion(profileDir, name2);
    if (version === "") continue;
    packages.push({ name: name2, version, spec });
  }
  packages.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
  return packages;
}
function readService(ctx, name2) {
  return typeof ctx?.get === "function" ? ctx.get(name2) : ctx?.[name2];
}
async function probeDshBusy(ctx) {
  try {
    const agents = readService(ctx, "agents");
    const jobs = readService(ctx, "jobs");
    if (agents === void 0 || agents === null || typeof agents.list !== "function") return "unknown";
    if (jobs === void 0 || jobs === null || typeof jobs.list !== "function") return "unknown";
    if (typeof ctx?.waterfall !== "function") return "unknown";
    const liveAgents = await agents.list();
    if (!Array.isArray(liveAgents)) return "unknown";
    for (const agent of liveAgents) {
      if (!isRecord2(agent) || typeof agent.id !== "string" || agent.id === "" || typeof agent.status !== "string") return "unknown";
      if (!isRecord2(agent.inbox) || !Array.isArray(agent.inbox.nextTurn) || !Array.isArray(agent.inbox.nextStep)) return "unknown";
    }
    if (liveAgents.some((agent) => agent.status === "running" || agent.inbox.nextTurn.length > 0 || agent.inbox.nextStep.length > 0)) return "busy";
    for (const scope of [void 0, ...liveAgents.map((agent) => agent.id)]) {
      const roster = await jobs.list(scope);
      if (!Array.isArray(roster)) return "unknown";
      for (const job of roster) {
        if (!isRecord2(job) || typeof job.status !== "string") return "unknown";
        if (job.status === "running" || job.status === "stopping") return "busy";
      }
    }
    for (const agent of liveAgents) {
      const activity = await ctx.waterfall("workspace/session-activity", { sessionId: agent.id }, () => Promise.resolve([]));
      if (!Array.isArray(activity)) return "unknown";
      for (const entry of activity) {
        if (!isRecord2(entry) || typeof entry.kind !== "string") return "unknown";
        if (entry.kind === "schedule") return "busy";
      }
    }
    return "idle";
  } catch (error) {
    ctx?.logger?.warn?.("easydsh: \u65E0\u6CD5\u786E\u8BA4 DSH \u662F\u5426\u7A7A\u95F2", error);
    return "unknown";
  }
}

// src/update-check.js
import { readFileSync as readFileSync3 } from "node:fs";
import { fileURLToPath as fileURLToPath2 } from "node:url";
var UPDATE_MANIFEST_URL = "https://raw.githubusercontent.com/chenpey/easysuite/main/easydsh/package.json";
var DEFAULT_TTL_MS = 60 * 1e3;
var DEFAULT_TIMEOUT_MS2 = 5e3;
var VERSION_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/u;
function parseVersion(value) {
  const match = typeof value === "string" ? VERSION_RE.exec(value.trim()) : null;
  if (!match) throw new TypeError(`invalid version: ${String(value)}`);
  return {
    parts: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] ?? null
  };
}
function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  for (let index = 0; index < 3; index += 1) {
    if (left.parts[index] !== right.parts[index]) return left.parts[index] < right.parts[index] ? -1 : 1;
  }
  if (left.prerelease === right.prerelease) return 0;
  if (left.prerelease === null) return 1;
  if (right.prerelease === null) return -1;
  return left.prerelease < right.prerelease ? -1 : 1;
}
function readModulePackageVersion() {
  const manifest = JSON.parse(readFileSync3(fileURLToPath2(new URL("../package.json", import.meta.url)), "utf8"));
  return typeof manifest?.version === "string" ? manifest.version.trim() : "";
}
function defaultReadInstalledVersion() {
  return readModulePackageVersion();
}
var MODULE_VERSION = (() => {
  try {
    return readModulePackageVersion();
  } catch {
    return "";
  }
})();
function defaultReadRunningVersion() {
  return MODULE_VERSION;
}
function shortMessage(error) {
  const text = error instanceof Error ? error.message : String(error);
  return text.length > 200 ? `${text.slice(0, 199)}\u2026` : text;
}
function createUpdateChecker(internals = {}) {
  const ttlMs = internals.ttlMs ?? DEFAULT_TTL_MS;
  const timeoutMs = internals.timeoutMs ?? DEFAULT_TIMEOUT_MS2;
  const manifestUrl = internals.manifestUrl ?? UPDATE_MANIFEST_URL;
  const now = internals.now ?? Date.now;
  const readInstalledVersion2 = internals.readInstalledVersion ?? defaultReadInstalledVersion;
  const readRunningVersion = internals.readRunningVersion ?? defaultReadRunningVersion;
  let cached = null;
  let generation = 0;
  const failed = (checkedAt, versions, error) => ({
    current: versions.current,
    installed: versions.installed,
    latest: null,
    hasUpdate: false,
    restartRequired: versions.restartRequired,
    checkedAt,
    error
  });
  const probe = async (checkedAt) => {
    let installed = "";
    try {
      const value = readInstalledVersion2();
      installed = typeof value === "string" ? value.trim() : "";
    } catch (error) {
      return failed(checkedAt, { current: "", installed: "", restartRequired: false }, shortMessage(error));
    }
    let running = "";
    try {
      const value = readRunningVersion();
      running = typeof value === "string" ? value.trim() : "";
    } catch {
      running = "";
    }
    const current = running !== "" ? running : installed;
    let restartRequired = false;
    if (installed !== "" && current !== "") {
      try {
        restartRequired = compareVersions(installed, current) > 0;
      } catch (error) {
        return failed(checkedAt, { current, installed, restartRequired: false }, shortMessage(error));
      }
    }
    const versions = { current, installed, restartRequired };
    const fetchImpl = internals.fetch ?? ((url, init) => globalThis.fetch(url, init));
    try {
      const response = await fetchImpl(manifestUrl, {
        signal: AbortSignal.timeout(timeoutMs),
        headers: { accept: "application/json" }
      });
      if (!response?.ok) {
        return failed(checkedAt, versions, `manifest request failed with HTTP ${response?.status ?? "error"}`);
      }
      let manifest;
      try {
        manifest = await response.json();
      } catch (error) {
        return failed(checkedAt, versions, `manifest is not valid JSON: ${shortMessage(error)}`);
      }
      const latest = typeof manifest?.version === "string" ? manifest.version.trim() : "";
      if (!VERSION_RE.test(latest)) {
        return failed(checkedAt, versions, "manifest version is missing or not a valid x.y.z version");
      }
      return {
        current,
        installed,
        latest,
        hasUpdate: installed !== "" && compareVersions(latest, installed) > 0,
        restartRequired,
        checkedAt
      };
    } catch (error) {
      return failed(checkedAt, versions, shortMessage(error));
    }
  };
  return {
    async check(options = {}) {
      const checkedAt = now();
      if (options?.refresh !== true && cached && checkedAt - cached.checkedAt < ttlMs) return cached;
      const startedAt = generation;
      const result = await probe(checkedAt);
      if (startedAt === generation) cached = result;
      return result;
    },
    invalidate() {
      generation += 1;
      cached = null;
    }
  };
}
var OWNED_OWNER = "chenpey";
var SAFE_SPEC_SEGMENT_RE = /^[0-9A-Za-z._-]+$/u;
var isSafeSegment = (segment) => typeof segment === "string" && segment !== "" && segment !== "." && SAFE_SPEC_SEGMENT_RE.test(segment);
function packageManifestUrl(spec) {
  if (typeof spec !== "string") return null;
  const value = spec.trim();
  if (!/^github:/iu.test(value) || /[\s?\\]/u.test(value) || value.includes("..")) return null;
  const body = value.slice("github:".length);
  const hashIndex = body.indexOf("#");
  const base = hashIndex === -1 ? body : body.slice(0, hashIndex);
  const fragment = hashIndex === -1 ? "" : body.slice(hashIndex + 1);
  const [owner, repo, ...extra] = base.split("/");
  if (extra.length > 0 || typeof owner !== "string" || owner.toLowerCase() !== OWNED_OWNER) return null;
  if (!isSafeSegment(repo)) return null;
  let ref = "HEAD";
  let subdir = "";
  if (hashIndex !== -1) {
    if (fragment === "" || fragment.includes("#")) return null;
    let refSeen = false;
    let pathSeen = false;
    for (const param of fragment.split("&")) {
      if (param === "") return null;
      if (param.startsWith("path:")) {
        if (pathSeen) return null;
        pathSeen = true;
        const raw = param.slice("path:".length);
        const segments = (raw.startsWith("/") ? raw.slice(1) : raw).split("/");
        if (segments.some((segment) => !isSafeSegment(segment))) return null;
        subdir = segments.join("/");
        continue;
      }
      if (refSeen || !isSafeSegment(param)) return null;
      refSeen = true;
      ref = param;
    }
  }
  return `https://raw.githubusercontent.com/${OWNED_OWNER}/${repo}/${ref}/${subdir === "" ? "" : `${subdir}/`}package.json`;
}
function createPackageUpdatesChecker(internals = {}) {
  const ttlMs = internals.ttlMs ?? DEFAULT_TTL_MS;
  const timeoutMs = internals.timeoutMs ?? DEFAULT_TIMEOUT_MS2;
  const now = internals.now ?? Date.now;
  let cached = null;
  const probeOne = async (pkg) => {
    const name2 = typeof pkg?.name === "string" ? pkg.name : "";
    const failed = (error) => ({ name: name2, latest: null, hasUpdate: false, error });
    try {
      const manifestUrl = packageManifestUrl(pkg?.spec);
      if (manifestUrl === null) return failed("package spec is not a mappable github:chenpey repository spec");
      const fetchImpl = internals.fetch ?? ((url, init) => globalThis.fetch(url, init));
      const response = await fetchImpl(manifestUrl, {
        signal: AbortSignal.timeout(timeoutMs),
        headers: { accept: "application/json" }
      });
      if (!response?.ok) {
        return failed(`manifest request failed with HTTP ${response?.status ?? "error"}`);
      }
      let manifest;
      try {
        manifest = await response.json();
      } catch (error) {
        return failed(`manifest is not valid JSON: ${shortMessage(error)}`);
      }
      const latest = typeof manifest?.version === "string" ? manifest.version.trim() : "";
      if (!VERSION_RE.test(latest)) {
        return failed("manifest version is missing or not a valid x.y.z version");
      }
      const installed = typeof pkg?.version === "string" ? pkg.version.trim() : "";
      if (!VERSION_RE.test(installed)) {
        return { name: name2, latest, hasUpdate: false, error: "installed version is missing or not a valid x.y.z version" };
      }
      return { name: name2, latest, hasUpdate: compareVersions(latest, installed) > 0 };
    } catch (error) {
      return failed(shortMessage(error));
    }
  };
  return {
    async check(options = {}) {
      const checkedAt = now();
      const packages = Array.isArray(options?.packages) ? options.packages : [];
      const key = packages.map((pkg) => `${String(pkg?.name ?? "")}\0${String(pkg?.version ?? "")}\0${String(pkg?.spec ?? "")}`).join("");
      if (options?.refresh !== true && cached !== null && cached.key === key && checkedAt - cached.checkedAt < ttlMs) {
        return cached.result;
      }
      const result = { checkedAt, packages: await Promise.all(packages.map((pkg) => probeOne(pkg))) };
      cached = { key, checkedAt, result };
      return result;
    }
  };
}

// src/push-policy.js
import { createHash } from "node:crypto";
var COMPLETION_DEBOUNCE_MS = 3e3;
var DECISION_GRACE_MS = 1500;
var MAINTENANCE_POLL_MS = 50;
var RETRY_STUCK_MIN_COUNT = 3;
var RETRY_STUCK_ALWAYS_COUNT = 5;
var RETRY_STUCK_MIN_ELAPSED_MS = 3e4;
var MAX_DEDUPE_ENTRIES_PER_SESSION = 64;
var LLM_CODE_RE = /^[A-Z0-9_]{1,40}$/u;
var ROUTE_MODEL_CODES = /* @__PURE__ */ new Set([
  "NO_ADAPTER",
  "UNKNOWN_MODEL",
  "MODEL_UNSUPPORTED",
  "UNSUPPORTED_OPTION",
  "UNSUPPORTED_REASONING_EFFORT",
  "CLIENT_UPGRADE_REQUIRED"
]);
var AUTH_CODES = /* @__PURE__ */ new Set([
  "AUTH",
  "INVALID_CREDENTIAL",
  "MISSING_CREDENTIAL",
  "ACCOUNT_SIGN_IN_REQUIRED",
  "ACCOUNT_TOKEN_INVALID",
  "NO_CREDENTIAL_STORE"
]);
var QUOTA_CODES = /* @__PURE__ */ new Set(["QUOTA", "ACCOUNT_QUOTA", "RATE_LIMIT"]);
var ROUTE_UNREACHABLE_CODES = /* @__PURE__ */ new Set([
  "TIMEOUT",
  "TRANSPORT",
  "SERVER",
  "STREAM_CLOSED",
  "EMPTY_RESPONSE",
  "MALFORMED_RESPONSE",
  "INVALID_RESPONSE"
]);
var CONTEXT_CODES = /* @__PURE__ */ new Set([
  "CONTEXT_WINDOW_EXCEEDED",
  "CONTENT_REFUSED",
  "IMAGE_OFFLOAD_REQUIRED",
  "UNSUPPORTED_CONTENT"
]);
var KIND_TITLES = {
  "task-completed": { zh: "DSH \xB7 \u4EFB\u52A1\u5DF2\u5B8C\u6210", en: "DSH \xB7 Task completed" },
  "decision-required": { zh: "DSH \xB7 \u9700\u8981\u4F60\u7684\u51B3\u7B56", en: "DSH \xB7 Decision needed" },
  "task-interrupted": { zh: "DSH \xB7 \u4EFB\u52A1\u5DF2\u4E2D\u65AD", en: "DSH \xB7 Task interrupted" },
  "task-stuck": { zh: "DSH \xB7 \u4EFB\u52A1\u7591\u4F3C\u5361\u4F4F", en: "DSH \xB7 Task appears stuck" },
  test: { zh: "DSH \xB7 \u6D4B\u8BD5\u901A\u77E5", en: "DSH \xB7 Test notification" }
};
var KIND_SHORT = {
  "task-completed": "done",
  "decision-required": "dec",
  "task-interrupted": "int",
  "task-stuck": "stk",
  test: "test"
};
var KIND_DELIVERY = {
  "task-completed": { ttl: 86400, urgency: "normal" },
  "decision-required": { ttl: 14400, urgency: "high" },
  "task-interrupted": { ttl: 21600, urgency: "high" },
  "task-stuck": { ttl: 14400, urgency: "high" },
  test: { ttl: 60, urgency: "high" }
};
var INTERRUPTED_TEXT = {
  "route-model": {
    zh: "\u6A21\u578B\u6216\u8DEF\u7531\u4E0D\u53EF\u7528\uFF0C\u5EFA\u8BAE\u68C0\u67E5\u6216\u5207\u6362\u6A21\u578B",
    en: "The model or route is unavailable; check or switch models"
  },
  auth: {
    zh: "\u6A21\u578B\u9274\u6743\u5F02\u5E38\uFF0C\u8BF7\u68C0\u67E5\u51ED\u636E\u6216\u5207\u6362\u6A21\u578B",
    en: "Model authentication failed; check credentials or switch models"
  },
  "quota-rate": {
    zh: "\u6A21\u578B\u989D\u5EA6\u6216\u9891\u63A7\u53D7\u9650\uFF0C\u5EFA\u8BAE\u8003\u8651\u5207\u6362\u6A21\u578B",
    en: "Model quota or rate limit reached; consider switching models"
  },
  "route-unreachable": {
    zh: "\u6A21\u578B\u8DEF\u7531\u6301\u7EED\u5F02\u5E38\u6216\u8D85\u65F6\uFF0C\u5EFA\u8BAE\u8003\u8651\u5207\u6362\u6A21\u578B",
    en: "The model route keeps failing or timing out; consider switching models"
  },
  "context-content": {
    zh: "\u8BF7\u6C42\u89E6\u53CA\u4E0A\u4E0B\u6587\u6216\u5185\u5BB9\u8FB9\u754C\uFF0C\u9700\u8981\u4F60\u5904\u7406",
    en: "The request hit a context or content limit and needs your attention"
  },
  "max-tokens": {
    zh: "\u8F93\u51FA\u8FBE\u5230\u4E0A\u9650\uFF0C\u4EFB\u52A1\u5DF2\u4E2D\u65AD",
    en: "Output reached the limit and the task stopped"
  },
  blocked: {
    zh: "\u4EFB\u52A1\u5728\u5F53\u524D\u6B65\u9AA4\u88AB\u6682\u505C\uFF0C\u9700\u8981\u4F60\u67E5\u770B",
    en: "The task was held at its next step; review it when you can"
  },
  aborted: {
    zh: "\u4EFB\u52A1\u5DF2\u88AB\u4E2D\u65AD",
    en: "The task was interrupted"
  },
  other: {
    zh: "\u4EFB\u52A1\u6267\u884C\u51FA\u9519\u5E76\u5DF2\u4E2D\u65AD",
    en: "The task failed and stopped"
  }
};
var GOAL_BLOCKED_TEXT = {
  "round-limit": {
    zh: "\u76EE\u6807\u8F6E\u6B21\u5DF2\u8FBE\u4E0A\u9650\uFF0C\u9700\u8981\u4F60\u51B3\u5B9A\u662F\u5426\u7EE7\u7EED",
    en: "The goal reached its round limit; decide whether to continue"
  },
  "queue-failed": {
    zh: "\u76EE\u6807\u7EED\u8DD1\u6392\u961F\u5931\u8D25\uFF0C\u9700\u8981\u4F60\u67E5\u770B",
    en: "The goal continuation could not be queued; review it when you can"
  },
  "prompt-rejected": {
    zh: "\u76EE\u6807\u7EED\u8DD1\u88AB\u62D2\u7EDD\uFF0C\u9700\u8981\u4F60\u67E5\u770B",
    en: "The goal continuation was declined; review it when you can"
  },
  default: {
    zh: "\u76EE\u6807\u5DF2\u963B\u585E\uFF0C\u9700\u8981\u4F60\u67E5\u770B",
    en: "The goal is blocked and needs your attention"
  }
};
function isRecord3(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function sanitizeText(value, maxLength) {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u001f\u007f]/gu, " ").replace(/\s+/gu, " ").trim().slice(0, maxLength);
}
function clipText(value, maxLength) {
  const text = String(value);
  return text.length <= maxLength ? text : text.slice(0, maxLength);
}
function classifyLlmFailure(error) {
  const raw = isRecord3(error) && typeof error.code === "string" && LLM_CODE_RE.test(error.code) ? error.code : "";
  let category = "other";
  if (raw !== "") {
    if (ROUTE_MODEL_CODES.has(raw) || raw.startsWith("INVALID_MODEL_")) category = "route-model";
    else if (AUTH_CODES.has(raw)) category = "auth";
    else if (QUOTA_CODES.has(raw)) category = "quota-rate";
    else if (ROUTE_UNREACHABLE_CODES.has(raw) || raw.startsWith("HTTP_")) category = "route-unreachable";
    else if (CONTEXT_CODES.has(raw)) category = "context-content";
  }
  return { category, code: raw };
}
function sessionHash(sessionId) {
  return createHash("sha256").update(String(sessionId)).digest("base64url").slice(0, 12);
}
function notificationId(seed) {
  return createHash("sha256").update(String(seed)).digest("hex").slice(0, 16);
}
function bodyFor({ kind, locale, title, category, reasonCode, decision }) {
  const en = locale === "en";
  const quotedTitle = title === "" ? "" : en ? `\u201C${title}\u201D ` : `\u300C${title}\u300D`;
  if (kind === "task-completed") {
    if (en) return title === "" ? "Your DSH task has finished" : `${title} has finished`;
    return title === "" ? "DSH \u4EFB\u52A1\u5DF2\u5168\u90E8\u5B8C\u6210" : `${quotedTitle}\u5DF2\u5168\u90E8\u5B8C\u6210`;
  }
  if (kind === "decision-required") {
    const type = isRecord3(decision) ? decision.type : "";
    if (type === "approval") {
      const toolName = sanitizeText(decision.toolName, 80);
      const text2 = en ? `Tool approval needed${toolName === "" ? "" : `: ${toolName}`}` : `\u5DE5\u5177\u5BA1\u6279${toolName === "" ? "" : `\uFF1A${toolName}`}`;
      return en ? `${quotedTitle}${text2}` : `${quotedTitle}${text2}`;
    }
    if (type === "question") {
      const detail = sanitizeText(decision.header || decision.question, 80);
      const text2 = en ? `Question${detail === "" ? "" : `: ${detail}`}` : `\u9700\u8981\u56DE\u7B54${detail === "" ? "" : `\uFF1A${detail}`}`;
      return en ? `${quotedTitle}${text2}` : `${quotedTitle}${text2}`;
    }
    if (type === "plan-review") {
      const detail = sanitizeText(decision.header || decision.question, 80);
      const text2 = en ? `Plan review${detail === "" ? "" : `: ${detail}`}` : `\u8BA1\u5212\u5F85\u786E\u8BA4${detail === "" ? "" : `\uFF1A${detail}`}`;
      return en ? `${quotedTitle}${text2}` : `${quotedTitle}${text2}`;
    }
    if (type === "goal-paused") {
      const text2 = en ? "The model paused the goal and is waiting for your decision" : "\u6A21\u578B\u5DF2\u6682\u505C\u76EE\u6807\uFF0C\u7B49\u5F85\u4F60\u51B3\u5B9A\u662F\u5426\u7EE7\u7EED";
      return en ? `${quotedTitle}${text2}` : `${quotedTitle}${text2}`;
    }
    const text = en ? "The task is paused and waiting for you" : "\u4EFB\u52A1\u6682\u505C\uFF0C\u7B49\u5F85\u4F60\u7684\u5904\u7406";
    return en ? `${quotedTitle}${text}` : `${quotedTitle}${text}`;
  }
  if (kind === "task-interrupted") {
    const entry = INTERRUPTED_TEXT[category] ?? INTERRUPTED_TEXT.other;
    const text = en ? entry.en : entry.zh;
    return en ? `${quotedTitle}${text}` : `${quotedTitle}${text}`;
  }
  if (kind === "task-stuck") {
    if (category === "goal-blocked") {
      const entry = GOAL_BLOCKED_TEXT[reasonCode] ?? GOAL_BLOCKED_TEXT.default;
      const text2 = en ? entry.en : entry.zh;
      return en ? `${quotedTitle}${text2}` : `${quotedTitle}${text2}`;
    }
    const text = en ? "The model route keeps retrying; consider switching models" : "\u6A21\u578B\u8DEF\u7531\u6301\u7EED\u91CD\u8BD5\uFF0C\u5EFA\u8BAE\u8003\u8651\u5207\u6362\u6A21\u578B";
    return en ? `${quotedTitle}${text}` : `${quotedTitle}${text}`;
  }
  if (kind === "test") {
    return en ? "EasyDSH push delivery works. You will be notified when tasks finish, stop, or need a decision." : "EasyDSH \u63A8\u9001\u94FE\u8DEF\u6B63\u5E38\uFF0C\u4EFB\u52A1\u5B8C\u6210\u3001\u4E2D\u65AD\u6216\u9700\u8981\u51B3\u7B56\u65F6\u4F1A\u901A\u77E5\u4F60\u3002";
  }
  return "";
}
function renderNotification({
  kind,
  locale = "zh",
  sessionId = "",
  sessionTitle = "",
  category = "other",
  reasonCode = "",
  decision = null,
  dedupeKey = "",
  now = Date.now()
}) {
  const lang = locale === "en" ? "en" : "zh";
  const safeKind = Object.hasOwn(KIND_TITLES, kind) ? kind : "task-interrupted";
  const titleText = sanitizeText(sessionTitle, 36);
  const title = KIND_TITLES[safeKind][lang];
  const body = clipText(bodyFor({ kind: safeKind, locale: lang, title: titleText, category, reasonCode, decision }), 160);
  const h12 = sessionHash(sessionId);
  const short = KIND_SHORT[safeKind];
  const tag = `ed-${short}-${h12}`;
  const delivery = KIND_DELIVERY[safeKind];
  const payload = {
    v: 1,
    id: notificationId(dedupeKey || `${safeKind}:${sessionId}:${now}`),
    kind: safeKind,
    title: clipText(title, 60),
    body,
    tag,
    url: "/",
    ts: typeof now === "number" && Number.isFinite(now) ? now : Date.now()
  };
  return {
    payload,
    ttl: delivery.ttl,
    urgency: delivery.urgency,
    ...safeKind === "test" ? {} : { topic: tag }
  };
}
function isTopLevelSession(session) {
  const origin = session?.header?.origin;
  return origin !== "subagent" && origin !== "side";
}
function agentIdOf(agent) {
  if (typeof agent?.id === "string" && agent.id !== "") return agent.id;
  if (typeof agent?.session?.id === "string" && agent.session.id !== "") return agent.session.id;
  return "";
}
function createState(sid) {
  return {
    sid,
    session: void 0,
    epoch: 0,
    seenRunning: false,
    lastStatus: void 0,
    lastTurn: 0,
    lastTurnEnd: null,
    completionTimer: null,
    goalCompleted: false,
    goalSeen: false,
    goalsServiceSeen: false,
    subagentSeen: false,
    subagentsServiceSeen: false,
    activeSubagents: /* @__PURE__ */ new Set(),
    pauses: [],
    pendingDecisions: /* @__PURE__ */ new Map(),
    approvalCallIds: /* @__PURE__ */ new Map(),
    retryWindow: null,
    errorTurn: null,
    dedupe: /* @__PURE__ */ new Set(),
    dedupeOrder: []
  };
}
function createPushPolicy({
  ctx,
  sender,
  isEnabled = () => true,
  now = () => Date.now(),
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  logger
}) {
  const sessions = /* @__PURE__ */ new Map();
  const subagentRoots = /* @__PURE__ */ new Map();
  const disposers = [];
  let disposed = false;
  function readService2(name2) {
    try {
      return typeof ctx?.get === "function" ? ctx.get(name2) : ctx?.[name2];
    } catch {
      return void 0;
    }
  }
  function ensureState(sid) {
    let state = sessions.get(sid);
    if (state === void 0) {
      state = createState(sid);
      sessions.set(sid, state);
    }
    return state;
  }
  function rememberDedupe(state, key) {
    if (state.dedupe.has(key)) return false;
    state.dedupe.add(key);
    state.dedupeOrder.push(key);
    while (state.dedupeOrder.length > MAX_DEDUPE_ENTRIES_PER_SESSION) {
      const oldest = state.dedupeOrder.shift();
      state.dedupe.delete(oldest);
    }
    return true;
  }
  function titleFor(state) {
    try {
      const service = readService2("sessionTitle");
      let session = state.session;
      if (session === void 0) {
        const agents = readService2("agents");
        session = agents?.get?.(state.sid)?.session;
      }
      const snapshot = session === void 0 ? void 0 : service?.get?.(session);
      return typeof snapshot?.title === "string" ? snapshot.title : "";
    } catch {
      return "";
    }
  }
  function emitNotification(state, { kind, dedupeKey, dispatchKey, category, reasonCode, decision }) {
    if (!rememberDedupe(state, dedupeKey)) return false;
    if (disposed) return false;
    let enabled = false;
    try {
      enabled = isEnabled() === true;
    } catch {
      enabled = false;
    }
    if (!enabled) return false;
    const model = {
      kind,
      sessionId: state.sid,
      sessionTitle: titleFor(state),
      category,
      reasonCode,
      decision,
      dedupeKey,
      now: now()
    };
    try {
      const result = sender?.notify?.({ model, dispatchKey: dispatchKey ?? dedupeKey });
      if (result !== null && typeof result === "object" && typeof result.catch === "function") {
        result.catch((error) => {
          logger?.warn?.("easydsh: \u63A8\u9001\u901A\u77E5\u5931\u8D25", { code: error?.code ?? "unknown" });
        });
      }
    } catch (error) {
      logger?.warn?.("easydsh: \u63A8\u9001\u901A\u77E5\u5931\u8D25", { code: error?.code ?? "unknown" });
    }
    return true;
  }
  function clearCompletion(state) {
    if (state.completionTimer !== null) {
      clearTimeoutFn(state.completionTimer);
      state.completionTimer = null;
    }
  }
  function scheduleCompletion(state, { purpose = "completed", turn, epoch = state.epoch, delay = COMPLETION_DEBOUNCE_MS } = {}) {
    clearCompletion(state);
    state.completionTimer = setTimeoutFn(() => {
      state.completionTimer = null;
      void verifyTaskCompleted(state, { epoch, turn, purpose });
    }, delay);
  }
  function rescheduleForPurpose(state, epoch, turn, purpose) {
    scheduleCompletion(state, { purpose, turn, epoch });
  }
  function markRunning(state) {
    state.seenRunning = true;
    state.epoch += 1;
    state.lastTurnEnd = null;
    clearCompletion(state);
    try {
      sender?.cancelPending?.(`task-completed:${state.sid}`);
    } catch {
    }
  }
  async function probeMaintenance(agent) {
    let whenIdle;
    try {
      whenIdle = agent.whenIdle();
    } catch {
      return "unknown";
    }
    if (whenIdle === null || typeof whenIdle !== "object" || typeof whenIdle.then !== "function") return "unknown";
    let settled = null;
    const settledPromise = Promise.resolve(whenIdle).then(() => {
      settled = "idle";
      return settled;
    }, () => {
      settled = "unknown";
      return settled;
    });
    let timer;
    const timeoutPromise = new Promise((resolve) => {
      timer = setTimeoutFn(() => resolve("busy"), MAINTENANCE_POLL_MS);
    });
    try {
      return await Promise.race([settledPromise, timeoutPromise]);
    } finally {
      clearTimeoutFn(timer);
    }
  }
  async function verifyTaskCompleted(state, { epoch, turn, purpose }) {
    const sid = state.sid;
    if (disposed || state.epoch !== epoch) return "stale";
    const agents = readService2("agents");
    const jobs = readService2("jobs");
    if (agents === void 0 || agents === null || typeof agents.get !== "function" || jobs === void 0 || jobs === null || typeof jobs.list !== "function" || typeof ctx?.waterfall !== "function") {
      return "unknown";
    }
    let agent;
    try {
      agent = agents.get(sid);
    } catch {
      return "unknown";
    }
    if (disposed || state.epoch !== epoch) return "stale";
    if (!isRecord3(agent) || agent.status !== "idle") return "not-idle";
    if (typeof agent.whenIdle !== "function" || !isRecord3(agent.inbox) || !Array.isArray(agent.inbox.nextTurn) || !Array.isArray(agent.inbox.nextStep)) {
      return "unknown";
    }
    if (agent.inbox.nextTurn.length > 0 || agent.inbox.nextStep.length > 0) return "busy";
    const maintenance = await probeMaintenance(agent);
    if (disposed || state.epoch !== epoch) return "stale";
    if (maintenance === "unknown") return "unknown";
    if (maintenance === "busy") {
      rescheduleForPurpose(state, epoch, turn, purpose);
      return "deferred";
    }
    for (const scope of [void 0, sid]) {
      let roster;
      try {
        roster = await jobs.list(scope);
      } catch {
        return "unknown";
      }
      if (disposed || state.epoch !== epoch) return "stale";
      if (!Array.isArray(roster)) return "unknown";
      for (const job of roster) {
        if (!isRecord3(job) || typeof job.status !== "string") return "unknown";
        if (job.status === "running" || job.status === "stopping") return "busy";
      }
    }
    let activity;
    try {
      activity = await ctx.waterfall("workspace/session-activity", { sessionId: sid }, () => Promise.resolve([]));
    } catch {
      return "unknown";
    }
    if (disposed || state.epoch !== epoch) return "stale";
    if (!Array.isArray(activity)) return "unknown";
    for (const entry of activity) {
      if (!isRecord3(entry) || typeof entry.kind !== "string") return "unknown";
      if (entry.kind === "schedule") return "busy";
    }
    const goals = readService2("goals");
    if (goals === void 0) {
      if (state.goalSeen || state.goalsServiceSeen) return "unknown";
    } else {
      if (typeof goals.get !== "function") return "unknown";
      state.goalsServiceSeen = true;
      let goal;
      try {
        goal = await goals.get(agent);
      } catch {
        return "unknown";
      }
      if (disposed || state.epoch !== epoch) return "stale";
      if (goal !== void 0 && goal !== null) {
        if (!isRecord3(goal) || typeof goal.phase !== "string" || typeof goal.activation !== "string") return "unknown";
        if (goal.phase === "active" && goal.activation === "armed") return "goal-armed";
      }
    }
    const subagents = readService2("subagents");
    if (subagents === void 0) {
      if (state.subagentSeen || state.subagentsServiceSeen) return "unknown";
    } else {
      if (typeof subagents.waitForTreeWork !== "function") return "unknown";
      state.subagentsServiceSeen = true;
      let joined;
      try {
        joined = await subagents.waitForTreeWork(agent);
      } catch {
        return "unknown";
      }
      if (disposed || state.epoch !== epoch) return "stale";
      if (typeof joined !== "boolean") return "unknown";
      if (joined === true) {
        rescheduleForPurpose(state, epoch, turn, purpose);
        return "deferred";
      }
    }
    if (disposed || state.epoch !== epoch) return "stale";
    if (purpose === "blocked") {
      const dedupeKey = `task-interrupted:${sid}:turn:${turn}:blocked`;
      emitNotification(state, {
        kind: "task-interrupted",
        dedupeKey,
        dispatchKey: dedupeKey,
        category: "blocked"
      });
    } else {
      emitNotification(state, {
        kind: "task-completed",
        dedupeKey: `task-completed:${sid}:turn:${turn}`,
        dispatchKey: `task-completed:${sid}`
      });
    }
    return "notified";
  }
  function handleTurnEnd(state, data) {
    const turn = typeof data.turn === "number" ? data.turn : state.lastTurn;
    state.lastTurn = turn;
    const reason = isRecord3(data.reason) ? data.reason : {};
    const kind = typeof reason.kind === "string" ? reason.kind : "";
    state.lastTurnEnd = { turn, kind };
    const sid = state.sid;
    if (kind === "completed") return;
    if (kind === "error") {
      clearCompletion(state);
      state.retryWindow = null;
      state.errorTurn = turn;
      const { category } = classifyLlmFailure(reason.error);
      const dedupeKey = `task-interrupted:${sid}:turn:${turn}:error`;
      emitNotification(state, { kind: "task-interrupted", dedupeKey, dispatchKey: dedupeKey, category });
      return;
    }
    if (kind === "max-tokens") {
      clearCompletion(state);
      const dedupeKey = `task-interrupted:${sid}:turn:${turn}:max-tokens`;
      emitNotification(state, { kind: "task-interrupted", dedupeKey, dispatchKey: dedupeKey, category: "max-tokens" });
      return;
    }
    if (kind === "blocked") {
      clearCompletion(state);
      scheduleCompletion(state, { purpose: "blocked", turn, epoch: state.epoch });
      return;
    }
    if (kind === "aborted") {
      const cause = isRecord3(reason.reason) ? reason.reason.kind : void 0;
      if (cause === "disposed" || cause === "parent" || cause === "hook") {
        clearCompletion(state);
        const dedupeKey = `task-interrupted:${sid}:turn:${turn}:aborted:${cause}`;
        emitNotification(state, { kind: "task-interrupted", dedupeKey, dispatchKey: dedupeKey, category: "aborted" });
      } else if (cause === "user" || cause === "legacy") {
        clearCompletion(state);
        state.retryWindow = null;
      }
    }
  }
  function handleJobSettled(state) {
    if (state.lastStatus !== "idle") return;
    if (state.lastTurnEnd?.kind !== "completed") return;
    if (state.pauses.length > 0 || state.activeSubagents.size > 0) return;
    scheduleCompletion(state, {
      purpose: "completed",
      turn: state.lastTurnEnd.turn,
      epoch: state.epoch
    });
  }
  function handleLlmRetry(state, data) {
    const turn = data.turn;
    const step = data.step;
    const provider = data.provider;
    const mode = data.mode === "always" ? "always" : "normal";
    const retry = typeof data.retry === "number" ? data.retry : 0;
    const maxRetries = typeof data.maxRetries === "number" ? data.maxRetries : void 0;
    const retryId = typeof data.retryId === "string" && data.retryId !== "" ? data.retryId : `${turn}:${step}:${retry}`;
    const current = now();
    let window = state.retryWindow;
    if (window === null || window.turn !== turn || window.step !== step || window.provider !== provider) {
      window = { turn, step, provider, count: 0, firstAt: current, lastAt: current, notified: false };
      state.retryWindow = window;
    }
    window.count += 1;
    window.lastAt = current;
    if (window.notified) return;
    const elapsed = current - window.firstAt;
    let stuck = false;
    if (mode === "always") {
      stuck = window.count >= RETRY_STUCK_MIN_COUNT && (elapsed >= RETRY_STUCK_MIN_ELAPSED_MS || window.count >= RETRY_STUCK_ALWAYS_COUNT);
    } else {
      stuck = window.count >= RETRY_STUCK_MIN_COUNT && elapsed >= RETRY_STUCK_MIN_ELAPSED_MS && (maxRetries === void 0 || retry < maxRetries);
    }
    if (!stuck) return;
    window.notified = true;
    const dedupeKey = `task-stuck:${state.sid}:retry:${retryId}`;
    emitNotification(state, { kind: "task-stuck", dedupeKey, dispatchKey: dedupeKey, category: "retry" });
  }
  function latestPause(state) {
    return state.pauses.length === 0 ? void 0 : state.pauses[state.pauses.length - 1];
  }
  function upgradePause(state, pauseEntry) {
    if (pauseEntry.timer !== null) {
      clearTimeoutFn(pauseEntry.timer);
      pauseEntry.timer = null;
    }
    pauseEntry.upgraded = true;
    try {
      sender?.cancelPending?.(pauseEntry.dispatchKey);
    } catch {
    }
  }
  function cancelDecisionEntry(state, key, entry) {
    if (entry.timer !== null) {
      clearTimeoutFn(entry.timer);
      entry.timer = null;
    }
    entry.cancelled = true;
    state.pendingDecisions.delete(key);
    try {
      sender?.cancelPending?.(entry.dispatchKey);
    } catch {
    }
  }
  function scheduleDecision(state, dedupeKey, entry, decision) {
    const previous = state.pendingDecisions.get(dedupeKey);
    if (previous !== void 0) {
      if (previous.timer !== null) clearTimeoutFn(previous.timer);
      previous.cancelled = true;
    }
    state.pendingDecisions.set(dedupeKey, entry);
    entry.timer = setTimeoutFn(() => {
      entry.timer = null;
      if (entry.cancelled || disposed) return;
      state.pendingDecisions.delete(dedupeKey);
      emitNotification(state, {
        kind: "decision-required",
        dedupeKey,
        dispatchKey: entry.dispatchKey,
        decision
      });
    }, DECISION_GRACE_MS);
  }
  function watchSignal(signal, onAbort) {
    if (signal === null || signal === void 0 || typeof signal !== "object") return;
    if (signal.aborted === true) {
      onAbort();
      return;
    }
    if (typeof signal.addEventListener === "function") {
      try {
        signal.addEventListener("abort", onAbort, { once: true });
      } catch {
      }
    }
  }
  function handleApprovalRequest(req) {
    if (!isRecord3(req)) return;
    const agent = req.agent;
    if (!isTopLevelSession(agent?.session)) return;
    const sid = agentIdOf(agent);
    if (sid === "") return;
    const state = ensureState(sid);
    state.session = agent.session;
    const callId = typeof req.callId === "string" && req.callId !== "" ? req.callId : void 0;
    const pauseEntry = latestPause(state);
    const pauseId = pauseEntry?.pauseId;
    const idPart = callId ?? pauseId ?? "approval";
    const dedupeKey = `decision:${sid}:approval:${idPart}`;
    let dispatchKey = dedupeKey;
    if (pauseEntry !== void 0) {
      dispatchKey = pauseEntry.dispatchKey;
      upgradePause(state, pauseEntry);
    }
    const entry = { timer: null, dispatchKey, pauseId, callId, kind: "approval", cancelled: false };
    scheduleDecision(state, dedupeKey, entry, {
      type: "approval",
      toolName: typeof req.toolName === "string" ? req.toolName : ""
    });
    watchSignal(req.signal, () => {
      cancelDecisionEntry(state, dedupeKey, entry);
    });
  }
  function handleUserQuestionsRequest(req) {
    if (!isRecord3(req)) return;
    const questions = Array.isArray(req.questions) ? req.questions : [];
    const first = isRecord3(questions[0]) ? questions[0] : {};
    const intent = isRecord3(first.intent) ? first.intent : void 0;
    const type = intent?.kind === "plan-review" ? "plan-review" : intent?.kind === "approval" ? "approval" : "question";
    const agent = req.agent;
    let sid = "global";
    let state;
    if (agent !== void 0 && agent !== null) {
      if (!isTopLevelSession(agent?.session)) return;
      sid = agentIdOf(agent);
      if (sid === "") return;
      state = ensureState(sid);
      state.session = agent.session;
    } else {
      state = ensureState("global");
    }
    const waitCallId = isRecord3(req.wait) && typeof req.wait.callId === "string" && req.wait.callId !== "" ? req.wait.callId : void 0;
    const intentCallId = typeof intent?.callId === "string" && intent.callId !== "" ? intent.callId : void 0;
    const timeoutId = isRecord3(req.timeout) && typeof req.timeout.id === "string" && req.timeout.id !== "" ? req.timeout.id : void 0;
    const pauseEntry = agent !== void 0 && agent !== null ? latestPause(state) : void 0;
    const pauseId = pauseEntry?.pauseId;
    const idPart = waitCallId ?? intentCallId ?? timeoutId ?? pauseId ?? "question";
    const dedupeKey = `decision:${sid}:question:${idPart}`;
    let dispatchKey = dedupeKey;
    if (pauseEntry !== void 0) {
      dispatchKey = pauseEntry.dispatchKey;
      upgradePause(state, pauseEntry);
    }
    const entry = {
      timer: null,
      dispatchKey,
      pauseId,
      callId: waitCallId ?? intentCallId ?? timeoutId,
      kind: "question",
      cancelled: false
    };
    scheduleDecision(state, dedupeKey, entry, {
      type,
      header: typeof first.header === "string" ? first.header : "",
      question: typeof first.question === "string" ? first.question : ""
    });
    watchSignal(req.signal, () => {
      cancelDecisionEntry(state, dedupeKey, entry);
    });
  }
  function handleApprovalDecided(state, data) {
    const approvalId = typeof data.id === "string" ? data.id : "";
    if (approvalId === "") return;
    const callId = state.approvalCallIds.get(approvalId);
    state.approvalCallIds.delete(approvalId);
    for (const [key, entry] of [...state.pendingDecisions]) {
      if (entry.kind !== "approval") continue;
      if (callId !== void 0 && entry.callId === callId) cancelDecisionEntry(state, key, entry);
    }
  }
  function onAgentStatus(payload) {
    try {
      const { agent, status } = isRecord3(payload) ? payload : {};
      if (!isTopLevelSession(agent?.session)) return;
      const sid = agentIdOf(agent);
      if (sid === "") return;
      const state = ensureState(sid);
      state.session = agent.session;
      state.lastStatus = status;
      if (status === "running") {
        markRunning(state);
        return;
      }
      if (status === "idle" && state.seenRunning === true && state.lastTurnEnd?.kind === "completed" && state.pauses.length === 0 && state.activeSubagents.size === 0) {
        scheduleCompletion(state, {
          purpose: "completed",
          turn: state.lastTurnEnd.turn,
          epoch: state.epoch
        });
      }
    } catch (error) {
      logger?.warn?.("easydsh: \u5904\u7406 agent/status \u5931\u8D25", { code: error?.code ?? "unknown" });
    }
  }
  function onAgentError(payload) {
    try {
      const { agent, turn, error } = isRecord3(payload) ? payload : {};
      if (!isTopLevelSession(agent?.session)) return;
      const sid = agentIdOf(agent);
      if (sid === "") return;
      const state = ensureState(sid);
      state.session = agent.session;
      const errTurn = Number.isInteger(turn) ? turn : state.lastTurn;
      queueMicrotask(() => {
        try {
          if (disposed) return;
          if (state.errorTurn === errTurn) return;
          state.errorTurn = errTurn;
          const { category } = classifyLlmFailure(error);
          const dedupeKey = `task-interrupted:${sid}:turn:${errTurn}:error`;
          emitNotification(state, { kind: "task-interrupted", dedupeKey, dispatchKey: dedupeKey, category });
        } catch (microError) {
          logger?.warn?.("easydsh: \u5904\u7406 agent/error \u5931\u8D25", { code: microError?.code ?? "unknown" });
        }
      });
    } catch (error) {
      logger?.warn?.("easydsh: \u5904\u7406 agent/error \u5931\u8D25", { code: error?.code ?? "unknown" });
    }
  }
  function onAgentPaused(payload) {
    try {
      const { agent, id } = isRecord3(payload) ? payload : {};
      if (!isTopLevelSession(agent?.session)) return;
      const sid = agentIdOf(agent);
      if (sid === "") return;
      const state = ensureState(sid);
      state.session = agent.session;
      const pauseId = typeof id === "string" ? id : String(id ?? "");
      const dispatchKey = `decision:${sid}:pause:${pauseId}`;
      const entry = { pauseId, dispatchKey, timer: null, upgraded: false, resumed: false };
      state.pauses.push(entry);
      entry.timer = setTimeoutFn(() => {
        entry.timer = null;
        if (disposed || entry.resumed || entry.upgraded) return;
        emitNotification(state, {
          kind: "decision-required",
          dedupeKey: `decision:${sid}:pause:${pauseId}`,
          dispatchKey,
          decision: { type: "pause" }
        });
      }, DECISION_GRACE_MS);
    } catch (error) {
      logger?.warn?.("easydsh: \u5904\u7406 agent/paused \u5931\u8D25", { code: error?.code ?? "unknown" });
    }
  }
  function onAgentResumed(payload) {
    try {
      const { agent, id } = isRecord3(payload) ? payload : {};
      if (!isTopLevelSession(agent?.session)) return;
      const sid = agentIdOf(agent);
      const state = sessions.get(sid);
      if (state === void 0) return;
      const pauseId = typeof id === "string" ? id : String(id ?? "");
      const index = state.pauses.findIndex((entry) => entry.pauseId === pauseId);
      let dispatchKey = `decision:${sid}:pause:${pauseId}`;
      if (index >= 0) {
        const [entry] = state.pauses.splice(index, 1);
        entry.resumed = true;
        if (entry.timer !== null) {
          clearTimeoutFn(entry.timer);
          entry.timer = null;
        }
        dispatchKey = entry.dispatchKey;
      }
      for (const [key, entry] of [...state.pendingDecisions]) {
        if (entry.pauseId === pauseId) cancelDecisionEntry(state, key, entry);
      }
      try {
        sender?.cancelPending?.(dispatchKey);
      } catch {
      }
    } catch (error) {
      logger?.warn?.("easydsh: \u5904\u7406 agent/resumed \u5931\u8D25", { code: error?.code ?? "unknown" });
    }
  }
  function onAgentDisposed(payload) {
    try {
      const { agent } = isRecord3(payload) ? payload : {};
      if (!isTopLevelSession(agent?.session)) return;
      const sid = agentIdOf(agent);
      const state = sessions.get(sid);
      if (state === void 0) return;
      clearCompletion(state);
      for (const entry of state.pauses) {
        if (entry.timer !== null) clearTimeoutFn(entry.timer);
      }
      for (const entry of state.pendingDecisions.values()) {
        if (entry.timer !== null) clearTimeoutFn(entry.timer);
      }
      state.pauses = [];
      state.pendingDecisions.clear();
      state.retryWindow = null;
      try {
        sender?.cancelPending?.(`task-completed:${sid}`);
      } catch {
      }
      sessions.delete(sid);
      for (const [child, root] of [...subagentRoots]) {
        if (root === sid) subagentRoots.delete(child);
      }
    } catch (error) {
      logger?.warn?.("easydsh: \u5904\u7406 agent/disposed \u5931\u8D25", { code: error?.code ?? "unknown" });
    }
  }
  function onSessionEvent(session, event) {
    try {
      if (!isTopLevelSession(session) || !isRecord3(event) || typeof event.type !== "string") return;
      const sid = session?.id;
      if (typeof sid !== "string" || sid === "") return;
      const state = ensureState(sid);
      state.session = session;
      const data = isRecord3(event.data) ? event.data : {};
      switch (event.type) {
        case "turn/start":
          markRunning(state);
          state.retryWindow = null;
          state.goalCompleted = false;
          if (typeof data.turn === "number") state.lastTurn = data.turn;
          return;
        case "step/start":
          markRunning(state);
          return;
        case "turn/end":
          handleTurnEnd(state, data);
          return;
        case "job/settled":
          handleJobSettled(state);
          return;
        case "llm/retry":
          handleLlmRetry(state, data);
          return;
        case "approval/asked":
          if (typeof data.id === "string" && typeof data.callId === "string") {
            state.approvalCallIds.set(data.id, data.callId);
          }
          return;
        case "approval/decided":
          handleApprovalDecided(state, data);
          return;
        case "goal/change":
          state.goalSeen = true;
          if (data.operation === "complete") state.goalCompleted = true;
          return;
        default:
          return;
      }
    } catch (error) {
      logger?.warn?.("easydsh: \u5904\u7406 session/event \u5931\u8D25", { code: error?.code ?? "unknown" });
    }
  }
  function onApprovalRequest(req, next) {
    try {
      handleApprovalRequest(req);
    } catch (error) {
      logger?.warn?.("easydsh: \u5904\u7406\u5BA1\u6279\u8BF7\u6C42\u63A8\u9001\u5931\u8D25", { code: error?.code ?? "unknown" });
    }
    return next();
  }
  function onUserQuestionsRequest(req, next) {
    try {
      handleUserQuestionsRequest(req);
    } catch (error) {
      logger?.warn?.("easydsh: \u5904\u7406\u63D0\u95EE\u8BF7\u6C42\u63A8\u9001\u5931\u8D25", { code: error?.code ?? "unknown" });
    }
    return next();
  }
  function onGoalChanged(payload) {
    try {
      const { agent, change } = isRecord3(payload) ? payload : {};
      if (!isTopLevelSession(agent?.session)) return;
      const sid = agentIdOf(agent);
      if (sid === "") return;
      const state = ensureState(sid);
      state.session = agent.session;
      state.goalSeen = true;
      if (!isRecord3(change)) return;
      const operation = change.operation;
      const goal = isRecord3(change.goal) ? change.goal : void 0;
      if (operation === "complete") {
        state.goalCompleted = true;
        return;
      }
      if (operation === "clear" || goal === void 0) return;
      if (operation === "block") {
        const reasonCode = typeof goal.blockedReason?.code === "string" ? goal.blockedReason.code : "";
        const dedupeKey = `goal-blocked:${sid}:${goal.id}:${goal.revision}`;
        emitNotification(state, {
          kind: "task-stuck",
          dedupeKey,
          dispatchKey: dedupeKey,
          category: "goal-blocked",
          reasonCode
        });
        return;
      }
      if (operation === "pause") {
        let initiator;
        try {
          initiator = readService2("agents")?.currentInitiator?.();
        } catch {
          initiator = void 0;
        }
        if (initiator !== agent) return;
        const dedupeKey = `goal-paused:${sid}:${goal.id}:${goal.revision}`;
        emitNotification(state, {
          kind: "decision-required",
          dedupeKey,
          dispatchKey: dedupeKey,
          decision: { type: "goal-paused" }
        });
      }
    } catch (error) {
      logger?.warn?.("easydsh: \u5904\u7406 goal/changed \u5931\u8D25", { code: error?.code ?? "unknown" });
    }
  }
  function onSubagentStart(info) {
    try {
      if (!isRecord3(info)) return;
      const parent = typeof info.parentSessionId === "string" ? info.parentSessionId : "";
      const runId = typeof info.runId === "string" ? info.runId : "";
      const childId = typeof info.id === "string" ? info.id : "";
      if (parent === "" || runId === "") return;
      const root = subagentRoots.get(parent) ?? parent;
      if (childId !== "") subagentRoots.set(childId, root);
      let state = sessions.get(root);
      if (state === void 0 && root === parent) state = ensureState(root);
      if (state === void 0) return;
      state.subagentSeen = true;
      state.activeSubagents.add(runId);
      clearCompletion(state);
    } catch (error) {
      logger?.warn?.("easydsh: \u5904\u7406 subagent/start \u5931\u8D25", { code: error?.code ?? "unknown" });
    }
  }
  function onSubagentEnd(info) {
    try {
      if (!isRecord3(info)) return;
      const parent = typeof info.parentSessionId === "string" ? info.parentSessionId : "";
      const runId = typeof info.runId === "string" ? info.runId : "";
      const childId = typeof info.id === "string" ? info.id : "";
      const root = subagentRoots.get(parent) ?? parent;
      const state = sessions.get(root);
      if (state !== void 0) {
        state.subagentSeen = true;
        if (runId !== "") state.activeSubagents.delete(runId);
      }
      if (childId !== "") subagentRoots.delete(childId);
    } catch (error) {
      logger?.warn?.("easydsh: \u5904\u7406 subagent/end \u5931\u8D25", { code: error?.code ?? "unknown" });
    }
  }
  function register(name2, handler, options) {
    if (typeof ctx?.on !== "function") return;
    try {
      const dispose2 = options === void 0 ? ctx.on(name2, handler) : ctx.on(name2, handler, options);
      if (typeof dispose2 === "function") disposers.push(dispose2);
    } catch (error) {
      logger?.warn?.("easydsh: \u8BA2\u9605\u63A8\u9001\u4E8B\u4EF6\u5931\u8D25", { event: name2, code: error?.code ?? "unknown" });
    }
  }
  register("agent/status", onAgentStatus);
  register("agent/error", onAgentError);
  register("agent/paused", onAgentPaused);
  register("agent/resumed", onAgentResumed);
  register("agent/disposed", onAgentDisposed);
  register("session/event", onSessionEvent);
  register("approval/request", onApprovalRequest, { prepend: true });
  register("user-questions/request", onUserQuestionsRequest, { prepend: true });
  register("goal/changed", onGoalChanged);
  register("subagent/start", onSubagentStart);
  register("subagent/end", onSubagentEnd);
  function canConfirmCompletion() {
    try {
      const agents = readService2("agents");
      const jobs = readService2("jobs");
      return typeof agents?.get === "function" && typeof jobs?.list === "function" && typeof ctx?.waterfall === "function";
    } catch {
      return false;
    }
  }
  function dispose() {
    disposed = true;
    for (const disposeListener of disposers.splice(0)) {
      try {
        disposeListener();
      } catch {
      }
    }
    for (const state of sessions.values()) {
      clearCompletion(state);
      for (const entry of state.pauses) {
        if (entry.timer !== null) clearTimeoutFn(entry.timer);
      }
      for (const entry of state.pendingDecisions.values()) {
        if (entry.timer !== null) clearTimeoutFn(entry.timer);
      }
    }
    sessions.clear();
    subagentRoots.clear();
  }
  return { dispose, canConfirmCompletion };
}

// src/push-crypto.js
import { createCipheriv, createECDH, createHash as createHash2, createPrivateKey, hkdfSync, randomBytes, sign } from "node:crypto";
var MAX_PLAINTEXT_BYTES = 3993;
var VAPID_JWT_TTL_SECONDS = 43200;
var VAPID_JWT_REFRESH_MS = 6 * 60 * 60 * 1e3;
var CONTENT_ENCODING_INFO = "Content-Encoding: aes128gcm\0";
var NONCE_INFO = "Content-Encoding: nonce\0";
var WEB_PUSH_KEY_INFO = "WebPush: info\0";
var RECORD_SIZE = 4096;
var HEADER_BYTES = 86;
var VAPID_JWT_HEADER = { typ: "JWT", alg: "ES256" };
var P256_SCALAR_BYTES = 32;
var P256_POINT_BYTES = 65;
var AUTH_SECRET_BYTES = 16;
var SALT_BYTES = 16;
var VALIDATION_SCALAR = Buffer.from("01".repeat(P256_SCALAR_BYTES), "hex");
var PushCryptoError = class extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.name = "PushCryptoError";
    this.code = code;
  }
};
function toBase64Url(buffer) {
  return Buffer.from(buffer).toString("base64url");
}
function decodeBase64Url(value) {
  if (typeof value !== "string" || value === "" || !/^[A-Za-z0-9_-]+$/u.test(value)) return void 0;
  try {
    return Buffer.from(value, "base64url");
  } catch {
    return void 0;
  }
}
function isIpHostname(hostname) {
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/u.test(hostname)) return true;
  return hostname.includes(":") || hostname.startsWith("[");
}
function parseVapidPrivateKey(privateKey) {
  const raw = Buffer.isBuffer(privateKey) ? privateKey : decodeBase64Url(privateKey);
  if (raw === void 0 || raw.length !== P256_SCALAR_BYTES) {
    throw new PushCryptoError("invalid-vapid-key", "VAPID private key must be a 32-byte P-256 scalar");
  }
  return raw;
}
function generateVapidKeyPair() {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const rawPrivate = ecdh.getPrivateKey();
  const privateScalar = Buffer.alloc(P256_SCALAR_BYTES);
  rawPrivate.copy(privateScalar, P256_SCALAR_BYTES - rawPrivate.length);
  return {
    privateKey: toBase64Url(privateScalar),
    publicKey: toBase64Url(ecdh.getPublicKey())
  };
}
function deriveVapidPublicKey(privateKey) {
  const raw = parseVapidPrivateKey(privateKey);
  const ecdh = createECDH("prime256v1");
  try {
    ecdh.setPrivateKey(raw);
    return toBase64Url(ecdh.getPublicKey());
  } catch {
    throw new PushCryptoError("invalid-vapid-key", "VAPID private key is not a valid P-256 scalar");
  }
}
function validateSubscriptionKeys(p256dh, auth) {
  const point = decodeBase64Url(p256dh);
  if (point === void 0 || point.length !== P256_POINT_BYTES || point[0] !== 4) {
    throw new PushCryptoError("invalid-subscription-key", "p256dh must be a 65-byte uncompressed P-256 point");
  }
  const ecdh = createECDH("prime256v1");
  try {
    ecdh.setPrivateKey(VALIDATION_SCALAR);
    ecdh.computeSecret(point);
  } catch {
    throw new PushCryptoError("invalid-subscription-key", "p256dh is not a valid P-256 curve point");
  }
  const secret = decodeBase64Url(auth);
  if (secret === void 0 || secret.length !== AUTH_SECRET_BYTES) {
    throw new PushCryptoError("invalid-subscription-key", "auth must be a 16-byte base64url secret");
  }
  return {
    p256dh: toBase64Url(point),
    auth: toBase64Url(secret)
  };
}
function encryptWebPushPayload({
  plaintext,
  uaPublic,
  authSecret,
  salt,
  privateKey,
  recordSize = RECORD_SIZE
}) {
  const data = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(String(plaintext), "utf8");
  if (data.length > MAX_PLAINTEXT_BYTES) {
    throw new PushCryptoError("plaintext-too-large", `plaintext exceeds ${MAX_PLAINTEXT_BYTES} bytes`);
  }
  if (!Number.isInteger(recordSize) || recordSize <= data.length + 17 || recordSize > 4294967295) {
    throw new PushCryptoError("invalid-record-size", "record size must be a uint32 above plaintext length + 17");
  }
  const saltBuffer = salt === void 0 ? randomBytes(SALT_BYTES) : Buffer.from(salt);
  if (saltBuffer.length !== SALT_BYTES) {
    throw new PushCryptoError("invalid-salt", "salt must be 16 bytes");
  }
  const ecdh = createECDH("prime256v1");
  if (privateKey === void 0) ecdh.generateKeys();
  else ecdh.setPrivateKey(Buffer.isBuffer(privateKey) ? privateKey : decodeBase64Url(privateKey));
  const asPublic = ecdh.getPublicKey();
  const ecdhSecret = ecdh.computeSecret(uaPublic);
  const keyInfo = Buffer.concat([
    Buffer.from(WEB_PUSH_KEY_INFO, "ascii"),
    Buffer.from(uaPublic),
    asPublic
  ]);
  const ikm = Buffer.from(hkdfSync("sha256", ecdhSecret, Buffer.from(authSecret), keyInfo, 32));
  const cek = Buffer.from(hkdfSync("sha256", ikm, saltBuffer, Buffer.from(CONTENT_ENCODING_INFO, "ascii"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, saltBuffer, Buffer.from(NONCE_INFO, "ascii"), 12));
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const ciphertext = Buffer.concat([
    cipher.update(Buffer.concat([data, Buffer.from([2])])),
    cipher.final(),
    cipher.getAuthTag()
  ]);
  const header = Buffer.alloc(HEADER_BYTES);
  saltBuffer.copy(header, 0);
  header.writeUInt32BE(recordSize, 16);
  header.writeUInt8(P256_POINT_BYTES, 20);
  asPublic.copy(header, 21);
  return Buffer.concat([header, ciphertext]);
}
function validateVapidSubject(subject) {
  if (typeof subject !== "string" || !subject.startsWith("https://")) {
    throw new PushCryptoError("invalid-subject", "VAPID subject must be an https:// URL");
  }
  let url;
  try {
    url = new URL(subject);
  } catch {
    throw new PushCryptoError("invalid-subject", "VAPID subject is not a valid URL");
  }
  const hostname = url.hostname.toLowerCase();
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.port !== "" || url.pathname !== "/" && url.pathname !== "" || url.search !== "" || url.hash !== "" || hostname === "" || hostname === "localhost" || hostname.endsWith(".localhost") || isIpHostname(hostname)) {
    throw new PushCryptoError("invalid-subject", "VAPID subject must be a public https:// hostname");
  }
  return subject;
}
function validateVapidOrigin(origin) {
  if (typeof origin !== "string" || !(origin.startsWith("https://") || origin.startsWith("http://"))) {
    throw new PushCryptoError("invalid-origin", "VAPID audience must be an origin URL");
  }
  let url;
  try {
    url = new URL(origin);
  } catch {
    throw new PushCryptoError("invalid-origin", "VAPID audience is not a valid origin");
  }
  if (url.origin !== origin) {
    throw new PushCryptoError("invalid-origin", "VAPID audience must be a bare origin");
  }
  return origin;
}
function createVapidAuthorization({ privateKey, publicKey, subject, origin, now = Date.now() }) {
  validateVapidSubject(subject);
  validateVapidOrigin(origin);
  const privateRaw = parseVapidPrivateKey(privateKey);
  const publicKeyValue = publicKey === void 0 ? deriveVapidPublicKey(privateRaw) : publicKey;
  const publicRaw = decodeBase64Url(publicKeyValue);
  if (publicRaw === void 0 || publicRaw.length !== P256_POINT_BYTES || publicRaw[0] !== 4) {
    throw new PushCryptoError("invalid-vapid-key", "VAPID public key must be a 65-byte uncompressed P-256 point");
  }
  const header = toBase64Url(Buffer.from(JSON.stringify(VAPID_JWT_HEADER), "utf8"));
  const exp = Math.floor(now / 1e3) + VAPID_JWT_TTL_SECONDS;
  const payload = toBase64Url(Buffer.from(JSON.stringify({ aud: origin, exp, sub: subject }), "utf8"));
  const signingInput = `${header}.${payload}`;
  let key;
  try {
    key = createPrivateKey({
      key: {
        kty: "EC",
        crv: "P-256",
        d: toBase64Url(privateRaw),
        x: toBase64Url(publicRaw.subarray(1, 33)),
        y: toBase64Url(publicRaw.subarray(33, 65))
      },
      format: "jwk"
    });
  } catch {
    throw new PushCryptoError("invalid-vapid-key", "VAPID private key cannot be imported as a P-256 JWK");
  }
  const signature = sign("sha256", Buffer.from(signingInput, "ascii"), { key, dsaEncoding: "ieee-p1363" });
  if (signature.length !== 64) throw new PushCryptoError("invalid-vapid-key", "ES256 signature must be 64 bytes");
  const token = `${signingInput}.${toBase64Url(signature)}`;
  return {
    authorization: `vapid t=${token},k=${publicKeyValue}`,
    token,
    publicKey: publicKeyValue,
    expiresAt: exp * 1e3
  };
}
var VapidTokenCache = class {
  constructor({ now = () => Date.now() } = {}) {
    this.now = now;
    this.entries = /* @__PURE__ */ new Map();
  }
  /**
   * Return a cached or freshly signed `Authorization` header value.
   * @param options.privateKey - base64url VAPID private scalar.
   * @param options.subject - `https://<publicHostname>`.
   * @param options.origin - endpoint origin.
   * @param options.publicKey - optional pre-derived public key.
   * @returns `Authorization` header value (`vapid t=...,k=...`).
   */
  get({ privateKey, subject, origin, publicKey }) {
    const pub = publicKey ?? deriveVapidPublicKey(privateKey);
    const cacheKey = `${origin}
${subject}
${pub}`;
    const current = this.now();
    const cached = this.entries.get(cacheKey);
    if (cached !== void 0 && current < cached.refreshAt) return cached.authorization;
    const fresh = createVapidAuthorization({ privateKey, publicKey: pub, subject, origin, now: current });
    this.entries.set(cacheKey, {
      authorization: fresh.authorization,
      refreshAt: current + VAPID_JWT_REFRESH_MS,
      expiresAt: fresh.expiresAt
    });
    return fresh.authorization;
  }
  /** Drop cached tokens (one origin after 401/403, or all when omitted). */
  clear(origin) {
    if (origin === void 0) {
      this.entries.clear();
      return;
    }
    for (const key of [...this.entries.keys()]) {
      if (key.startsWith(`${origin}
`)) this.entries.delete(key);
    }
  }
};

// src/push-store.js
import { createHash as createHash3 } from "node:crypto";
var VAPID_PRIVATE_KEY_REF = "EASYDSH_VAPID_PRIVATE_KEY";
var PUSH_SUBSCRIPTIONS_RECORD_KEY = "easydsh-admin/push-subscriptions";
var MAX_SUBSCRIPTIONS = 20;
var ALLOWED_PUSH_HOST_SUFFIXES = Object.freeze([
  "fcm.googleapis.com",
  "android.googleapis.com",
  ".push.apple.com",
  ".push.services.mozilla.com",
  ".notify.windows.com"
]);
var MAX_ENDPOINT_LENGTH = 2048;
var MAX_LABEL_LENGTH = 64;
var MAX_USER_AGENT_LENGTH = 256;
var SUBSCRIPTION_ID_RE = /^[0-9a-f]{16}$/u;
var PushStoreError = class extends Error {
  constructor(code, statusCode, message) {
    super(message ?? code);
    this.name = "PushStoreError";
    this.code = code;
    this.statusCode = statusCode;
  }
};
function isRecord4(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function errorMessage2(error) {
  return error instanceof Error ? error.message : String(error);
}
function isIpHost(hostname) {
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/u.test(hostname)) return true;
  return hostname.includes(":") || hostname.startsWith("[");
}
function sanitizeText2(value, maxLength) {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u001f\u007f]/gu, " ").replace(/\s+/gu, " ").trim().slice(0, maxLength);
}
function normalizeLocale(value) {
  if (typeof value === "string" && value.trim().toLowerCase().startsWith("zh")) return "zh";
  return "en";
}
function isAllowedPushEndpoint(endpoint, { allowLoopbackEndpointsForTest = false } = {}) {
  if (typeof endpoint !== "string" || endpoint.length === 0 || endpoint.length > MAX_ENDPOINT_LENGTH) return false;
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.username !== "" || url.password !== "" || url.hash !== "") return false;
  const hostname = url.hostname.toLowerCase();
  if (hostname === "") return false;
  if (allowLoopbackEndpointsForTest === true && (url.protocol === "http:" || url.protocol === "https:") && (hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]" || hostname === "::1")) {
    return true;
  }
  if (url.protocol !== "https:") return false;
  if (url.port !== "" && url.port !== "443") return false;
  if (isIpHost(hostname) || hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".")) return false;
  return ALLOWED_PUSH_HOST_SUFFIXES.some((entry) => entry.startsWith(".") ? hostname.endsWith(entry) && hostname.length > entry.length : hostname === entry);
}
function deriveSubscriptionId(endpoint) {
  return createHash3("sha256").update(String(endpoint)).digest("hex").slice(0, 16);
}
function parseSubscribePayload(payload, { allowLoopbackEndpointsForTest = false, userAgent = "" } = {}) {
  if (!isRecord4(payload)) {
    throw new PushStoreError("invalid-subscription", 400, "\u8BF7\u6C42\u4F53\u5FC5\u987B\u662F JSON \u5BF9\u8C61");
  }
  const subscription = payload.subscription;
  if (!isRecord4(subscription)) {
    throw new PushStoreError("invalid-subscription", 400, "\u7F3A\u5C11 subscription \u5BF9\u8C61");
  }
  const endpoint = subscription.endpoint;
  if (!isAllowedPushEndpoint(endpoint, { allowLoopbackEndpointsForTest })) {
    throw new PushStoreError("invalid-endpoint", 400, "\u63A8\u9001\u8BA2\u9605\u5730\u5740\u4E0D\u5728\u5141\u8BB8\u7684\u63A8\u9001\u670D\u52A1\u8303\u56F4\u5185");
  }
  const keys = subscription.keys;
  if (!isRecord4(keys) || typeof keys.p256dh !== "string" || typeof keys.auth !== "string") {
    throw new PushStoreError("invalid-subscription-key", 400, "\u7F3A\u5C11\u6709\u6548\u7684\u8BA2\u9605\u5BC6\u94A5");
  }
  let normalizedKeys;
  try {
    normalizedKeys = validateSubscriptionKeys(keys.p256dh, keys.auth);
  } catch (error) {
    if (error instanceof PushCryptoError) {
      throw new PushStoreError("invalid-subscription-key", 400, "\u8BA2\u9605\u5BC6\u94A5\u683C\u5F0F\u65E0\u6548");
    }
    throw error;
  }
  const uaSource = typeof payload.userAgent === "string" && payload.userAgent !== "" ? payload.userAgent : typeof userAgent === "string" ? userAgent : "";
  return {
    id: deriveSubscriptionId(endpoint),
    endpoint,
    p256dh: normalizedKeys.p256dh,
    auth: normalizedKeys.auth,
    locale: normalizeLocale(payload.locale),
    label: sanitizeText2(payload.label, MAX_LABEL_LENGTH),
    userAgent: sanitizeText2(uaSource, MAX_USER_AGENT_LENGTH)
  };
}
function parseUnsubscribePayload(payload, { allowLoopbackEndpointsForTest = false } = {}) {
  if (!isRecord4(payload)) {
    throw new PushStoreError("invalid-unsubscribe", 400, "\u8BF7\u6C42\u4F53\u5FC5\u987B\u662F JSON \u5BF9\u8C61");
  }
  if (payload.all === true) return { all: true };
  if (payload.id !== void 0) {
    if (typeof payload.id !== "string" || !SUBSCRIPTION_ID_RE.test(payload.id)) {
      throw new PushStoreError("invalid-unsubscribe", 400, "id \u5FC5\u987B\u662F 16 \u4F4D\u5C0F\u5199\u5341\u516D\u8FDB\u5236\u8BBE\u5907\u6807\u8BC6");
    }
    return { id: payload.id };
  }
  if (payload.endpoint !== void 0) {
    if (!isAllowedPushEndpoint(payload.endpoint, { allowLoopbackEndpointsForTest })) {
      throw new PushStoreError("invalid-unsubscribe", 400, "\u63A8\u9001\u8BA2\u9605\u5730\u5740\u4E0D\u5728\u5141\u8BB8\u7684\u63A8\u9001\u670D\u52A1\u8303\u56F4\u5185");
    }
    return { endpoint: payload.endpoint };
  }
  throw new PushStoreError("invalid-unsubscribe", 400, "\u9700\u8981\u63D0\u4F9B id\u3001endpoint \u6216 all:true");
}
function emptyRecord() {
  return { version: 1, subscriptions: [] };
}
function sanitizeStoredEntry(entry, { allowLoopbackEndpointsForTest }) {
  if (!isRecord4(entry)) return void 0;
  if (typeof entry.id !== "string" || !SUBSCRIPTION_ID_RE.test(entry.id)) return void 0;
  if (!isAllowedPushEndpoint(entry.endpoint, { allowLoopbackEndpointsForTest })) return void 0;
  if (typeof entry.p256dh !== "string" || typeof entry.auth !== "string") return void 0;
  let keys;
  try {
    keys = validateSubscriptionKeys(entry.p256dh, entry.auth);
  } catch {
    return void 0;
  }
  return {
    id: entry.id,
    endpoint: entry.endpoint,
    p256dh: keys.p256dh,
    auth: keys.auth,
    locale: normalizeLocale(entry.locale),
    label: sanitizeText2(entry.label, MAX_LABEL_LENGTH),
    userAgent: sanitizeText2(entry.userAgent, MAX_USER_AGENT_LENGTH),
    createdAt: typeof entry.createdAt === "number" && Number.isFinite(entry.createdAt) ? entry.createdAt : 0,
    updatedAt: typeof entry.updatedAt === "number" && Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0
  };
}
function createPushStore({
  credentials,
  logger,
  now = () => Date.now(),
  allowLoopbackEndpointsForTest = false
}) {
  const loopbackOptions = { allowLoopbackEndpointsForTest };
  let vapidInFlight = null;
  let writeChain = Promise.resolve();
  function hasRecordStorage() {
    return credentials !== null && typeof credentials === "object" && typeof credentials.readRecord === "function" && typeof credentials.modifyRecord === "function" && typeof credentials.deleteRecord === "function";
  }
  function parseRecord(record) {
    if (record === void 0 || record === null) return emptyRecord();
    const corrupt = () => {
      logger?.warn?.("easydsh: \u63A8\u9001\u8BA2\u9605\u8BB0\u5F55\u7ED3\u6784\u635F\u574F\uFF0C\u6309\u7A7A\u96C6\u5904\u7406\u5E76\u5728\u4E0B\u6B21\u5199\u5165\u65F6\u4FEE\u590D");
      return emptyRecord();
    };
    if (!isRecord4(record) || record.kind !== "grant" || !isRecord4(record.payload)) return corrupt();
    const payload = record.payload;
    if (payload.version !== 1 || !Array.isArray(payload.subscriptions)) return corrupt();
    const subscriptions = [];
    for (const entry of payload.subscriptions) {
      const normalized = sanitizeStoredEntry(entry, loopbackOptions);
      if (normalized !== void 0) subscriptions.push(normalized);
    }
    return { version: 1, subscriptions };
  }
  async function readRecord() {
    if (!hasRecordStorage()) throw new PushStoreError("push-storage-unsupported", 501, "\u5F53\u524D DSH Credentials \u672A\u63D0\u4F9B\u8BB0\u5F55\u5B58\u50A8\u63A5\u53E3");
    let record;
    try {
      record = await credentials.readRecord(PUSH_SUBSCRIPTIONS_RECORD_KEY);
    } catch (error) {
      throw new PushStoreError("credentials-error", 500, `\u8BFB\u53D6\u63A8\u9001\u8BA2\u9605\u8BB0\u5F55\u5931\u8D25\uFF1A${errorMessage2(error)}`);
    }
    return parseRecord(record);
  }
  function serializeWrite(operation) {
    const run = writeChain.then(operation, operation);
    writeChain = run.then(() => void 0, () => void 0);
    return run;
  }
  async function writeSubscriptions(mutate) {
    if (!hasRecordStorage()) throw new PushStoreError("push-storage-unsupported", 501, "\u5F53\u524D DSH Credentials \u672A\u63D0\u4F9B\u8BB0\u5F55\u5B58\u50A8\u63A5\u53E3");
    return serializeWrite(async () => {
      let nextSubscriptions = null;
      let deleteAll = false;
      try {
        await credentials.modifyRecord(PUSH_SUBSCRIPTIONS_RECORD_KEY, async (current) => {
          const base = parseRecord(current);
          const next = mutate(base.subscriptions);
          nextSubscriptions = next;
          if (next.length === 0) {
            deleteAll = true;
            return void 0;
          }
          return { kind: "grant", payload: { version: 1, subscriptions: next } };
        });
      } catch (error) {
        if (error instanceof PushStoreError) throw error;
        throw new PushStoreError("credentials-error", 500, `\u5199\u5165\u63A8\u9001\u8BA2\u9605\u8BB0\u5F55\u5931\u8D25\uFF1A${errorMessage2(error)}`);
      }
      if (deleteAll) {
        try {
          await credentials.deleteRecord(PUSH_SUBSCRIPTIONS_RECORD_KEY);
        } catch (error) {
          throw new PushStoreError("credentials-error", 500, `\u6E05\u7406\u63A8\u9001\u8BA2\u9605\u8BB0\u5F55\u5931\u8D25\uFF1A${errorMessage2(error)}`);
        }
      }
      return nextSubscriptions ?? [];
    });
  }
  async function readVapid() {
    let hit;
    try {
      hit = await credentials.resolve(VAPID_PRIVATE_KEY_REF);
    } catch (error) {
      throw new PushStoreError("credentials-error", 500, `\u8BFB\u53D6 VAPID \u79C1\u94A5\u5931\u8D25\uFF1A${errorMessage2(error)}`);
    }
    const value = typeof hit?.value === "string" ? hit.value.trim() : "";
    if (value === "") return { status: "missing" };
    try {
      return { status: "ready", privateKey: value, publicKey: deriveVapidPublicKey(value) };
    } catch {
      return { status: "invalid" };
    }
  }
  function ensureVapid() {
    if (vapidInFlight !== null) return vapidInFlight;
    const run = (async () => {
      const current = await readVapid();
      if (current.status === "ready") return { privateKey: current.privateKey, publicKey: current.publicKey };
      if (current.status === "invalid") {
        throw new PushStoreError("vapid-invalid", 500, `VAPID \u79C1\u94A5\u683C\u5F0F\u635F\u574F\uFF0C\u8BF7\u68C0\u67E5 DSH Credentials \u4E2D\u7684 ${VAPID_PRIVATE_KEY_REF}`);
      }
      const pair = generateVapidKeyPair();
      try {
        await credentials.set(VAPID_PRIVATE_KEY_REF, pair.privateKey);
      } catch (error) {
        throw new PushStoreError("credentials-error", 500, `\u4FDD\u5B58 VAPID \u79C1\u94A5\u5931\u8D25\uFF1A${errorMessage2(error)}`);
      }
      return { privateKey: pair.privateKey, publicKey: pair.publicKey };
    })();
    vapidInFlight = run;
    const settle = () => {
      if (vapidInFlight === run) vapidInFlight = null;
    };
    run.then(settle, settle);
    return run;
  }
  async function listSubscriptions() {
    return (await readRecord()).subscriptions;
  }
  async function listPublicSubscriptions() {
    const subscriptions = await listSubscriptions();
    return subscriptions.map((entry) => {
      let host = "";
      try {
        host = new URL(entry.endpoint).hostname;
      } catch {
        host = "";
      }
      return {
        id: entry.id,
        host,
        label: entry.label,
        locale: entry.locale,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt
      };
    });
  }
  async function subscribe(normalized) {
    let created = false;
    let subscriptionCount = 0;
    await writeSubscriptions((subscriptions) => {
      const index = subscriptions.findIndex((entry) => entry.id === normalized.id);
      const timestamp = now();
      if (index >= 0) {
        const previous = subscriptions[index];
        const updated = {
          ...previous,
          ...normalized,
          createdAt: previous.createdAt || timestamp,
          updatedAt: timestamp
        };
        const next2 = [...subscriptions];
        next2[index] = updated;
        created = false;
        subscriptionCount = next2.length;
        return next2;
      }
      if (subscriptions.length >= MAX_SUBSCRIPTIONS) {
        throw new PushStoreError("subscription-limit-reached", 409, `\u6700\u591A\u4FDD\u5B58 ${MAX_SUBSCRIPTIONS} \u4E2A\u63A8\u9001\u8BA2\u9605`);
      }
      const next = [...subscriptions, { ...normalized, createdAt: timestamp, updatedAt: timestamp }];
      created = true;
      subscriptionCount = next.length;
      return next;
    });
    return { id: normalized.id, created, subscriptionCount };
  }
  async function unsubscribe(target) {
    let removed = 0;
    let subscriptionCount = 0;
    await writeSubscriptions((subscriptions) => {
      let next;
      if (target.all === true) {
        next = [];
      } else if (target.id !== void 0) {
        next = subscriptions.filter((entry) => entry.id !== target.id);
      } else {
        next = subscriptions.filter((entry) => entry.endpoint !== target.endpoint);
      }
      removed = subscriptions.length - next.length;
      subscriptionCount = next.length;
      return next;
    });
    return { removed, subscriptionCount };
  }
  async function pruneSubscriptions(ids) {
    const idSet = new Set(Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : []);
    let removed = 0;
    let subscriptionCount = 0;
    if (idSet.size === 0) return { removed: 0, subscriptionCount: (await listSubscriptions()).length };
    await writeSubscriptions((subscriptions) => {
      const next = subscriptions.filter((entry) => !idSet.has(entry.id));
      removed = subscriptions.length - next.length;
      subscriptionCount = next.length;
      return next;
    });
    return { removed, subscriptionCount };
  }
  return {
    hasRecordStorage,
    readVapid,
    ensureVapid,
    readRecord,
    listSubscriptions,
    listPublicSubscriptions,
    subscribe,
    unsubscribe,
    pruneSubscriptions
  };
}

// src/push-sender.js
var REQUEST_TIMEOUT_MS = 1e4;
var MAX_CONCURRENT_DELIVERIES = 4;
var MAX_QUEUE_SIZE = 64;
var MAX_DELIVERY_ATTEMPTS = 3;
var TEST_PUSH_COOLDOWN_MS = 5e3;
var DISPATCH_EXPIRE_MS = 3e5;
var RETRY_DELAYS_MS = [2e3, 4e3];
var JITTER_RATIO = 0.1;
var RETRY_AFTER_MIN_MS = 1e3;
var RETRY_AFTER_MAX_MS = 3e4;
var CONTENT_ENCODING = "aes128gcm";
var PushSenderError = class extends Error {
  constructor(code, statusCode, message) {
    super(message ?? code);
    this.name = "PushSenderError";
    this.code = code;
    this.statusCode = statusCode;
  }
};
function hostOf(endpoint) {
  try {
    return new URL(endpoint).hostname;
  } catch {
    return "unknown";
  }
}
function parseRetryAfter(res, nowMs) {
  let raw;
  try {
    raw = typeof res?.headers?.get === "function" ? res.headers.get("retry-after") : void 0;
  } catch {
    raw = void 0;
  }
  if (typeof raw !== "string" || raw.trim() === "") return RETRY_AFTER_MIN_MS;
  const trimmed = raw.trim();
  let delayMs;
  if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
    delayMs = Number(trimmed) * 1e3;
  } else {
    const date = Date.parse(trimmed);
    if (!Number.isFinite(date)) return RETRY_AFTER_MIN_MS;
    delayMs = date - nowMs;
  }
  if (!Number.isFinite(delayMs)) return RETRY_AFTER_MIN_MS;
  return Math.min(RETRY_AFTER_MAX_MS, Math.max(RETRY_AFTER_MIN_MS, delayMs));
}
function createPushSender({
  store,
  getSubject,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  random = Math.random,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  requestTimeoutMs = REQUEST_TIMEOUT_MS,
  maxConcurrent = MAX_CONCURRENT_DELIVERIES,
  maxQueue = MAX_QUEUE_SIZE,
  maxAttempts = MAX_DELIVERY_ATTEMPTS,
  testCooldownMs = TEST_PUSH_COOLDOWN_MS,
  retryDelaysMs = RETRY_DELAYS_MS,
  jitterRatio = JITTER_RATIO,
  allowLoopbackEndpointsForTest = false,
  logger
}) {
  const tokenCache = new VapidTokenCache({ now });
  const diagnostics = { lastAttemptAt: null, lastSuccessAt: null, lastErrorCode: null, lastErrorAt: null };
  const queue = [];
  const waiting = /* @__PURE__ */ new Set();
  let inFlight = 0;
  let lastTestAt = null;
  let disposed = false;
  let taskSeq = 0;
  function logFailure(task, status, code) {
    logger?.warn?.("easydsh: \u63A8\u9001\u6295\u9012\u5931\u8D25", {
      id: task.subscription.id,
      host: hostOf(task.subscription.endpoint),
      status,
      code
    });
  }
  function recordError(code, task, status) {
    diagnostics.lastErrorCode = code;
    diagnostics.lastErrorAt = now();
    if (task !== void 0) logFailure(task, status, code);
  }
  function finish(task, outcome) {
    if (task.settled) return;
    task.settled = true;
    task.outcome = outcome;
    if (typeof task.resolve === "function") task.resolve(outcome);
  }
  function pendingCount() {
    return queue.length + waiting.size;
  }
  function evictOldestIfNeeded() {
    if (pendingCount() < maxQueue) return;
    let index = queue.findIndex((task) => task.kind !== "decision-required" && !task.cancelled);
    if (index === -1) {
      for (const task of waiting) {
        if (task.kind !== "decision-required") {
          clearTimeoutFn(task.timer);
          task.timer = null;
          waiting.delete(task);
          task.cancelled = true;
          finish(task, "cancelled");
          return;
        }
      }
      index = 0;
    }
    const [evicted] = queue.splice(index, 1);
    if (evicted !== void 0) {
      evicted.cancelled = true;
      finish(evicted, "cancelled");
    }
  }
  function pump() {
    if (disposed) return;
    while (inFlight < maxConcurrent && queue.length > 0) {
      const task = queue.shift();
      if (task.cancelled || task.settled) continue;
      inFlight += 1;
      void runTask(task).catch((error) => {
        logger?.warn?.("easydsh: \u63A8\u9001\u6295\u9012\u5185\u90E8\u9519\u8BEF", { id: task.subscription.id, code: error?.code ?? "unknown" });
        recordError("push-delivery-failed", task, 0);
        finish(task, "failed");
      }).finally(() => {
        inFlight -= 1;
        pump();
      });
    }
  }
  function enqueueTask(task) {
    if (disposed) {
      finish(task, "cancelled");
      return;
    }
    evictOldestIfNeeded();
    queue.push(task);
    pump();
  }
  function scheduleRetry(task, delayMs) {
    if (task.cancelled || task.settled) {
      finish(task, "cancelled");
      return;
    }
    task.waiting = true;
    waiting.add(task);
    const delay = Math.max(0, Math.min(DISPATCH_EXPIRE_MS, delayMs));
    task.timer = setTimeoutFn(() => {
      task.timer = null;
      waiting.delete(task);
      task.waiting = false;
      if (task.cancelled || task.settled) {
        finish(task, "cancelled");
        return;
      }
      queue.push(task);
      pump();
    }, delay);
  }
  function retryDelayFor(attempt) {
    const base = retryDelaysMs[Math.min(attempt - 1, retryDelaysMs.length - 1)] ?? retryDelaysMs.at(-1) ?? 2e3;
    const jitter = 1 + random() * jitterRatio;
    return Math.round(base * jitter);
  }
  function makeTask({ subscription, payload, kind, ttl, urgency, topic, dispatchKey, track }) {
    taskSeq += 1;
    const task = {
      seq: taskSeq,
      subscription,
      payload,
      kind,
      ttl,
      urgency,
      topic,
      dispatchKey,
      attempts: 0,
      authRetried: false,
      cancelled: false,
      settled: false,
      waiting: false,
      timer: null,
      outcome: null
    };
    if (track === true) {
      task.done = new Promise((resolve) => {
        task.resolve = resolve;
      });
    }
    return task;
  }
  async function handleResponse(task, res, origin) {
    const status = typeof res?.status === "number" ? res.status : 0;
    if (status >= 200 && status < 300) {
      diagnostics.lastSuccessAt = now();
      finish(task, "delivered");
      return;
    }
    if (status === 404 || status === 410) {
      recordError("subscription-gone", task, status);
      try {
        await store.pruneSubscriptions([task.subscription.id]);
      } catch (error) {
        logger?.warn?.("easydsh: \u6E05\u7406\u5931\u6548\u63A8\u9001\u8BA2\u9605\u5931\u8D25", { id: task.subscription.id, code: error?.code ?? "unknown" });
      }
      finish(task, "pruned");
      return;
    }
    if (status === 413) {
      recordError("payload-too-large", task, status);
      finish(task, "failed");
      return;
    }
    if (status === 401 || status === 403) {
      if (!task.authRetried && task.attempts < maxAttempts) {
        task.authRetried = true;
        tokenCache.clear(origin);
        queue.unshift(task);
        return;
      }
      recordError("vapid-auth-rejected", task, status);
      finish(task, "failed");
      return;
    }
    if (status === 429) {
      if (task.attempts < maxAttempts) {
        scheduleRetry(task, parseRetryAfter(res, now()));
        return;
      }
      recordError("push-rate-limited", task, status);
      finish(task, "failed");
      return;
    }
    if (status >= 500 || status === 0) {
      if (task.attempts < maxAttempts) {
        scheduleRetry(task, retryDelayFor(task.attempts));
        return;
      }
      recordError("push-delivery-failed", task, status);
      finish(task, "failed");
      return;
    }
    recordError("push-delivery-failed", task, status);
    finish(task, "failed");
  }
  async function runTask(task) {
    if (task.cancelled || task.settled) {
      finish(task, "cancelled");
      return;
    }
    const endpoint = task.subscription.endpoint;
    if (!isAllowedPushEndpoint(endpoint, { allowLoopbackEndpointsForTest })) {
      recordError("invalid-endpoint", task, 0);
      finish(task, "failed");
      return;
    }
    task.attempts += 1;
    diagnostics.lastAttemptAt = now();
    let vapid;
    try {
      vapid = await store.ensureVapid();
    } catch (error) {
      const code = error instanceof PushStoreError ? error.code : "vapid-unavailable";
      recordError(code, task, 0);
      finish(task, "failed");
      return;
    }
    const subject = typeof getSubject === "function" ? getSubject() : null;
    if (typeof subject !== "string" || subject === "") {
      recordError("vapid-unavailable", task, 0);
      finish(task, "failed");
      return;
    }
    const controller = new AbortController();
    const timer = setTimeoutFn(() => {
      try {
        controller.abort();
      } catch {
      }
    }, requestTimeoutMs);
    let res;
    try {
      const body = encryptWebPushPayload({
        plaintext: JSON.stringify(task.payload),
        uaPublic: Buffer.from(task.subscription.p256dh, "base64url"),
        authSecret: Buffer.from(task.subscription.auth, "base64url")
      });
      const origin = new URL(endpoint).origin;
      const authorization = tokenCache.get({
        privateKey: vapid.privateKey,
        publicKey: vapid.publicKey,
        subject,
        origin
      });
      const headers = {
        "content-type": "application/octet-stream",
        "content-encoding": CONTENT_ENCODING,
        "content-length": String(body.length),
        ttl: String(task.ttl),
        urgency: task.urgency,
        ...task.topic === void 0 ? {} : { topic: task.topic },
        authorization
      };
      res = await fetchImpl(endpoint, {
        method: "POST",
        redirect: "error",
        headers,
        body,
        signal: controller.signal
      });
    } catch (error) {
      if (task.cancelled) {
        finish(task, "cancelled");
        return;
      }
      if (error instanceof PushCryptoError) {
        recordError(error.code, task, 0);
        finish(task, "failed");
        return;
      }
      if (error instanceof PushSenderError || error instanceof PushStoreError) {
        recordError(error.code, task, 0);
        finish(task, "failed");
        return;
      }
      if (task.attempts < maxAttempts) {
        scheduleRetry(task, retryDelayFor(task.attempts));
        return;
      }
      recordError("push-delivery-failed", task, 0);
      finish(task, "failed");
      return;
    } finally {
      clearTimeoutFn(timer);
    }
    if (task.cancelled) {
      finish(task, "cancelled");
      return;
    }
    await handleResponse(task, res, new URL(endpoint).origin);
  }
  async function notify({ model, dispatchKey, subscriptions }) {
    if (disposed) return 0;
    let targets = subscriptions;
    if (!Array.isArray(targets)) {
      try {
        targets = await store.listSubscriptions();
      } catch (error) {
        logger?.warn?.("easydsh: \u8BFB\u53D6\u63A8\u9001\u8BA2\u9605\u5931\u8D25", { code: error?.code ?? "unknown" });
        return 0;
      }
    }
    let queued = 0;
    for (const subscription of targets) {
      let rendered;
      try {
        rendered = renderNotification({ ...model, locale: subscription.locale });
      } catch (error) {
        logger?.warn?.("easydsh: \u751F\u6210\u63A8\u9001\u901A\u77E5\u5931\u8D25", { code: error?.code ?? "unknown" });
        continue;
      }
      const task = makeTask({
        subscription,
        payload: rendered.payload,
        kind: model.kind,
        ttl: rendered.ttl,
        urgency: rendered.urgency,
        topic: rendered.topic,
        dispatchKey: dispatchKey ?? model.dedupeKey,
        track: false
      });
      enqueueTask(task);
      queued += 1;
    }
    return queued;
  }
  function cancelPending(dispatchKey) {
    if (typeof dispatchKey !== "string" || dispatchKey === "") return 0;
    let cancelled = 0;
    for (let i = queue.length - 1; i >= 0; i -= 1) {
      if (queue[i].dispatchKey !== dispatchKey) continue;
      const [task] = queue.splice(i, 1);
      task.cancelled = true;
      finish(task, "cancelled");
      cancelled += 1;
    }
    for (const task of [...waiting]) {
      if (task.dispatchKey !== dispatchKey) continue;
      clearTimeoutFn(task.timer);
      task.timer = null;
      waiting.delete(task);
      task.cancelled = true;
      finish(task, "cancelled");
      cancelled += 1;
    }
    return cancelled;
  }
  async function test({ subscriptions }) {
    const current = now();
    const subject = typeof getSubject === "function" ? getSubject() : null;
    if (typeof subject !== "string" || subject === "") {
      throw new PushSenderError("vapid-unavailable", 503, "\u8FDC\u7A0B\u8BBF\u95EE\u5F53\u524D\u672A\u542F\u7528\uFF0C\u65E0\u6CD5\u53D1\u9001\u6D4B\u8BD5\u901A\u77E5");
    }
    if (lastTestAt !== null && current - lastTestAt < testCooldownMs) {
      throw new PushSenderError("rate-limited", 429, "\u6D4B\u8BD5\u63A8\u9001\u8FC7\u4E8E\u9891\u7E41\uFF0C\u8BF7\u7A0D\u540E\u518D\u8BD5");
    }
    lastTestAt = current;
    const targets = Array.isArray(subscriptions) ? subscriptions : [];
    const tasks = targets.map((subscription) => {
      const rendered = renderNotification({ kind: "test", locale: subscription.locale, sessionId: "test", now: current });
      return makeTask({
        subscription,
        payload: rendered.payload,
        kind: "test",
        ttl: rendered.ttl,
        urgency: rendered.urgency,
        topic: rendered.topic,
        dispatchKey: `test:${subscription.id}`,
        track: true
      });
    });
    for (const task of tasks) enqueueTask(task);
    const outcomes = await Promise.all(tasks.map((task) => task.done));
    const count = (outcome) => outcomes.filter((value) => value === outcome).length;
    return {
      attempted: tasks.length,
      delivered: count("delivered"),
      pruned: count("pruned"),
      failed: count("failed") + count("cancelled"),
      lastErrorCode: diagnostics.lastErrorCode
    };
  }
  function getDiagnostics() {
    return { ...diagnostics };
  }
  function dispose() {
    disposed = true;
    for (const task of queue.splice(0)) {
      task.cancelled = true;
      finish(task, "cancelled");
    }
    for (const task of [...waiting]) {
      clearTimeoutFn(task.timer);
      task.timer = null;
      waiting.delete(task);
      task.cancelled = true;
      finish(task, "cancelled");
    }
  }
  return { notify, cancelPending, test, getDiagnostics, dispose };
}

// src/push-sw.js
var SW_PATH = "/sw.js";
var SW_VERSION = "1";
var SW_HEADERS = Object.freeze({
  "content-type": "application/javascript; charset=utf-8",
  "cache-control": "no-cache, no-store, must-revalidate",
  "service-worker-allowed": "/",
  "x-content-type-options": "nosniff"
});
var SW_SCRIPT = `/* EasyDSH Web Push Service Worker v${SW_VERSION} */
self.addEventListener('install', function () {
  self.skipWaiting()
})

self.addEventListener('activate', function (event) {
  event.waitUntil(self.clients.claim())
})

self.addEventListener('push', function (event) {
  var data = null
  try {
    data = event.data ? event.data.json() : null
  } catch (error) {
    data = null
  }
  var payload = data && typeof data === 'object' ? data : {}
  var title = typeof payload.title === 'string' && payload.title !== '' ? payload.title : 'DSH'
  var body = typeof payload.body === 'string' && payload.body !== '' ? payload.body : 'New DSH notification'
  var tag = typeof payload.tag === 'string' && payload.tag !== '' ? payload.tag : 'ed-notify'
  var notification = {
    body: body,
    tag: tag,
    renotify: false,
    data: {
      url: '/',
      id: typeof payload.id === 'string' ? payload.id : '',
      kind: typeof payload.kind === 'string' ? payload.kind : '',
    },
  }
  event.waitUntil(self.registration.showNotification(title, notification))
})

self.addEventListener('notificationclick', function (event) {
  event.notification.close()
  event.waitUntil((async function () {
    var target = new URL('/', self.location.origin).href
    var windows = []
    try {
      windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    } catch (error) {
      windows = []
    }
    for (var i = 0; i < windows.length; i += 1) {
      var client = windows[i]
      try {
        if (new URL(client.url).origin === self.location.origin && typeof client.focus === 'function') {
          return client.focus()
        }
      } catch (error) {
        // Ignore an unparseable client URL and keep looking.
      }
    }
    return self.clients.openWindow(target)
  })())
})
`;
function handleServiceWorkerRequest(req, res) {
  if (res?.headersSent === true || res?.destroyed === true) return;
  const method = String(req?.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    res.writeHead(405, {
      allow: "GET, HEAD",
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store"
    });
    res.end("Method Not Allowed");
    return;
  }
  const body = Buffer.from(SW_SCRIPT, "utf8");
  res.writeHead(200, {
    ...SW_HEADERS,
    "content-length": String(body.length)
  });
  res.end(method === "HEAD" ? void 0 : body);
}

// src/admin.js
var name = "easydsh-admin";
var inject = ["webServer", "configEditor", "credentials"];
var UPDATE_STATE_SYMBOL = Symbol.for("easydsh.updateState");
var defaultUpdateState = globalThis[UPDATE_STATE_SYMBOL] ??= { inFlight: false };
var API_PREFIX = "/easydsh/api";
var MAX_BODY_BYTES = 64 * 1024;
var MAX_TOKEN_LENGTH2 = 16 * 1024;
var MAX_API_TOKEN_LENGTH = 4096;
var MAX_SESSION_ID_LENGTH = 256;
var SESSION_DELETE_ERROR_MAP = {
  WorkspaceUnknownSessionError: { statusCode: 404, code: "session-not-found", error: "\u627E\u4E0D\u5230\u8BE5\u4F1A\u8BDD\uFF0C\u53EF\u80FD\u5DF2\u88AB\u5220\u9664\u3002" },
  WorkspaceSessionDeleteOriginError: { statusCode: 409, code: "session-delete-subagent", error: "\u5B50\u4EE3\u7406\u4F1A\u8BDD\u4E0D\u80FD\u5355\u72EC\u5220\u9664\uFF0C\u8BF7\u5220\u9664\u521B\u5EFA\u5B83\u7684\u7236\u4F1A\u8BDD\u3002" },
  WorkspaceSessionDeleteUnsupportedError: { statusCode: 501, code: "delete-unsupported", error: "\u5F53\u524D\u4F1A\u8BDD\u5B58\u50A8\u540E\u7AEF\u4E0D\u652F\u6301\u5220\u9664\u4F1A\u8BDD\u3002" },
  WorkspaceSessionReleaseTimeoutError: { statusCode: 504, code: "session-release-timeout", error: "\u91CA\u653E\u4F1A\u8BDD\u5360\u7528\u8D85\u65F6\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5\u3002" },
  SessionAlreadyOwnedError: { statusCode: 409, code: "session-in-use", error: "\u8BE5\u4F1A\u8BDD\u5F53\u524D\u5904\u4E8E\u6D3B\u8DC3\u5360\u7528\u72B6\u6001\uFF0C\u6682\u65F6\u65E0\u6CD5\u5220\u9664\u3002\u8BF7\u5728\u91CD\u542F DSH \u540E\u518D\u8BD5\u3002" },
  WorkspaceSessionDeleteFailedError: { statusCode: 500, code: "session-delete-failed", error: "\u5220\u9664\u4F1A\u8BDD\u672A\u80FD\u5B8C\u5168\u5B8C\u6210\uFF0C\u90E8\u5206\u5386\u53F2\u6216\u8BB0\u5F55\u53EF\u80FD\u4ECD\u5B58\u5728\uFF0C\u8BF7\u5237\u65B0\u5217\u8868\u6838\u5BF9\u3002" }
};
var FIBER_STATE_ACTIVE = 2;
var readInstalledVersion = () => {
  try {
    const profileDir = profileDirFromOptions({});
    if (typeof profileDir === "string" && profileDir !== "") {
      const version = readInstalledPackageVersion(profileDir, PACKAGE_NAME);
      if (version !== "") return version;
    }
  } catch {
  }
  return readModulePackageVersion();
};
var updateChecker = createUpdateChecker({ readInstalledVersion });
var packageUpdatesChecker = createPackageUpdatesChecker();
var AdminError = class extends Error {
  constructor(message, statusCode = 400, code = "invalid-request", extra = {}) {
    super(message);
    this.name = "AdminError";
    this.statusCode = statusCode;
    this.code = code;
    Object.assign(this, extra);
  }
};
function isRecord5(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function isOwnerPeer(peer) {
  return peer !== null && typeof peer === "object" && peer.principal?.kind === "owner";
}
function bareHost(value) {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  const withoutPort = raw.replace(/:\d+$/, "");
  return withoutPort.endsWith(".") ? withoutPort.slice(0, -1) : withoutPort;
}
function isLoopbackAddress(address) {
  const raw = typeof address === "string" ? address.trim().toLowerCase() : "";
  if (raw === "" || raw === "localhost" || raw === "::1" || raw === "[::1]") return true;
  return /^127(?:\.\d{1,3}){3}$/.test(raw) || /^::ffff:127(?:\.\d{1,3}){3}$/.test(raw);
}
function isViaCloudflare(headers, publicHostname = "", remoteAddress = "") {
  const h = isRecord5(headers) ? headers : {};
  if (h["cf-ray"] !== void 0 || h["cf-connecting-ip"] !== void 0 || h["cf-access-jwt-assertion"] !== void 0) return true;
  const host = bareHost(h.host);
  const name2 = canonicalHostnameOrEmpty(publicHostname);
  if (name2 !== "" && host === name2) return true;
  return typeof remoteAddress === "string" && remoteAddress.trim() !== "" && !isLoopbackAddress(remoteAddress);
}
function isPublicHostTrusted(trustedHosts, publicHostname) {
  const target = typeof publicHostname === "string" ? publicHostname.trim().toLowerCase() : "";
  if (target === "" || !Array.isArray(trustedHosts)) return false;
  let hostUrl;
  try {
    hostUrl = new URL(`http://${target}`);
  } catch {
    return false;
  }
  if (hostUrl.hostname !== target) return false;
  return trustedHosts.some((entry) => {
    if (typeof entry !== "string") return false;
    let entryUrl;
    try {
      entryUrl = new URL(`http://${entry.trim()}`);
    } catch {
      return false;
    }
    if (entryUrl.username !== "" || entryUrl.password !== "" || entryUrl.pathname !== "/" || entryUrl.search !== "" || entryUrl.hash !== "") return false;
    let alternate;
    try {
      alternate = new URL(`${entryUrl.protocol === "http:" ? "https:" : "http:"}//${entry.trim()}`);
    } catch {
      return false;
    }
    const hasExplicitPort = entryUrl.port !== "" || alternate.port !== "";
    return !hasExplicitPort && entryUrl.hostname === hostUrl.hostname;
  });
}
function projectConfig(source) {
  const src = isRecord5(source) ? source : {};
  const string = (key) => typeof src[key] === "string" ? src[key] : "";
  const allowedIdentities = Array.isArray(src.allowedIdentities) ? src.allowedIdentities.filter((item) => typeof item === "string").map((item) => item.trim()).filter(Boolean) : [];
  return {
    enabled: src.enabled === true,
    publicHostname: string("publicHostname"),
    teamDomain: string("teamDomain"),
    audience: string("audience"),
    allowedIdentities,
    clockSkewSeconds: typeof src.clockSkewSeconds === "number" && Number.isFinite(src.clockSkewSeconds) && src.clockSkewSeconds >= 0 && src.clockSkewSeconds <= MAX_CLOCK_SKEW_SECONDS ? src.clockSkewSeconds : 30
  };
}
function sanitizeUiConfig(input) {
  if (!isRecord5(input)) throw new AdminError("config \u5FC5\u987B\u662F\u5BF9\u8C61", 400, "invalid-config");
  if (typeof input.enabled !== "boolean") throw new AdminError("enabled \u5FC5\u987B\u662F\u5E03\u5C14\u503C", 400, "invalid-config");
  const strings = ["publicHostname", "teamDomain", "audience"];
  for (const key of strings) {
    if (input[key] !== void 0 && typeof input[key] !== "string") {
      throw new AdminError(`${key} \u5FC5\u987B\u662F\u5B57\u7B26\u4E32`, 400, "invalid-config");
    }
  }
  if (!Array.isArray(input.allowedIdentities) || input.allowedIdentities.some((item) => typeof item !== "string")) {
    throw new AdminError("allowedIdentities \u5FC5\u987B\u662F\u5B57\u7B26\u4E32\u6570\u7EC4", 400, "invalid-config");
  }
  const skew = input.clockSkewSeconds === void 0 ? 30 : input.clockSkewSeconds;
  if (typeof skew !== "number" || !Number.isFinite(skew) || skew < 0 || skew > MAX_CLOCK_SKEW_SECONDS) {
    throw new AdminError("clockSkewSeconds \u5FC5\u987B\u662F 0\u2013120 \u4E4B\u95F4\u7684\u6570\u5B57", 400, "invalid-config");
  }
  return {
    enabled: input.enabled,
    publicHostname: typeof input.publicHostname === "string" ? input.publicHostname.trim() : "",
    teamDomain: typeof input.teamDomain === "string" ? input.teamDomain.trim() : "",
    audience: typeof input.audience === "string" ? input.audience.trim() : "",
    allowedIdentities: [...new Set(input.allowedIdentities.map((item) => item.trim()).filter(Boolean))],
    clockSkewSeconds: skew
  };
}
function entryConfig(entry) {
  if (entry === void 0) return {};
  const effective = entry.fiber?.effectiveConfig;
  if (isRecord5(effective)) return effective;
  return isRecord5(entry.options?.config) ? entry.options.config : {};
}
function rawConfig(entry) {
  return isRecord5(entry?.options?.config) ? entry.options.config : {};
}
function effectiveTrustedHosts(connection) {
  const value = connection?.fiber?.effectiveConfig?.trustedHosts;
  return Array.isArray(value) ? value.filter((item) => typeof item === "string") : void 0;
}
function managedAccessAppIdOf(entry) {
  const raw = rawConfig(entry);
  return typeof raw.managedAccessAppId === "string" ? raw.managedAccessAppId.trim() : "";
}
function normalizeManagedTrustedHosts(value) {
  if (!Array.isArray(value)) return [];
  const hosts = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const host = item.trim().toLowerCase().replace(/\.$/, "");
    if (host === "" || host.includes("/") || host.includes(":")) continue;
    if (!hosts.includes(host)) hosts.push(host);
  }
  return hosts;
}
function managedTrustedHostsOf(entry) {
  return normalizeManagedTrustedHosts(rawConfig(entry).managedTrustedHosts);
}
function trustedHostEntryKey(entry) {
  if (typeof entry !== "string") return "";
  const raw = entry.trim().toLowerCase();
  if (raw === "" || raw.includes(":") || raw.includes("/")) return "";
  return raw.endsWith(".") ? raw.slice(0, -1) : raw;
}
function canonicalHostnameOrEmpty(value) {
  try {
    return normalizePublicHostname(value);
  } catch {
    return "";
  }
}
function sanitizeInternalPatch(input) {
  if (!isRecord5(input)) return {};
  const patch = {};
  if (typeof input.managedAccessAppId === "string") patch.managedAccessAppId = input.managedAccessAppId.trim();
  if (input.managedTrustedHosts !== void 0) patch.managedTrustedHosts = normalizeManagedTrustedHosts(input.managedTrustedHosts);
  return patch;
}
function findEntries(ctx) {
  let entries = [];
  try {
    entries = ctx.configEditor.entries();
  } catch {
    entries = [];
  }
  const main = entries.find((entry) => entry.options?.id === "easydsh");
  const connection = entries.find((entry) => entry.options?.id === "connection" && entry.options?.name === "@deepseek-ai/dsh-client-connection") ?? entries.find((entry) => entry.options?.id === "connection");
  return { main, connection };
}
function sourceFromDescribe(info) {
  if (info?.configured !== true) return null;
  if (info.source === "file") return "stored";
  return typeof info.source === "string" && info.source !== "" ? info.source : "env";
}
async function getTokenState(credentials) {
  let info;
  try {
    info = await credentials.describe(TUNNEL_TOKEN_REF);
  } catch (error) {
    throw new AdminError(`\u8BFB\u53D6 DSH Credentials \u5931\u8D25\uFF1A${errorMessage(error)}`, 500, "credentials-error");
  }
  const described = sourceFromDescribe(info);
  return described !== null ? { tokenConfigured: true, tokenSource: described } : { tokenConfigured: false, tokenSource: null };
}
async function getApiTokenState(credentials, { strict = false } = {}) {
  try {
    const info = await credentials.describe(CLOUDFLARE_API_TOKEN_REF);
    const described = sourceFromDescribe(info);
    return { configured: described !== null, stored: described === "stored", source: described };
  } catch (error) {
    if (strict) {
      throw new AdminError(`\u8BFB\u53D6 DSH Credentials \u5931\u8D25\uFF1A${errorMessage(error)}`, 500, "credentials-error");
    }
    return { configured: false, stored: false, source: null };
  }
}
async function snapshotStoredApiToken(ctx) {
  const state = await getApiTokenState(ctx.credentials, { strict: true });
  if (!state.stored) return { stored: false, value: void 0 };
  let hit;
  try {
    hit = await ctx.credentials.resolve(CLOUDFLARE_API_TOKEN_REF);
  } catch (error) {
    throw new AdminError(`\u8BFB\u53D6 DSH Credentials \u4E2D\u7684 Cloudflare API Token \u5931\u8D25\uFF1A${errorMessage(error)}`, 500, "credentials-error");
  }
  const value = typeof hit?.value === "string" ? hit.value : void 0;
  if (value === void 0) {
    throw new AdminError("\u65E0\u6CD5\u8BFB\u53D6\u5DF2\u4FDD\u5B58\u7684 Cloudflare API Token\uFF0C\u4E0D\u80FD\u5B89\u5168\u4FEE\u6539", 500, "credentials-error");
  }
  return { stored: true, value };
}
function profileDirFromOptions(options) {
  const opts = isRecord5(options) ? options : {};
  if ("profileDir" in opts) return opts.profileDir;
  return resolveProfileDir({
    moduleUrl: opts.moduleUrl ?? import.meta.url,
    env: opts.env ?? process.env,
    exists: typeof opts.exists === "function" ? opts.exists : existsSync3,
    ...opts.home === void 0 ? {} : { home: opts.home }
  });
}
async function describeState(ctx, headers, remoteAddress = "", { strictApiToken = false } = {}) {
  const { main, connection } = findEntries(ctx);
  if (main === void 0) throw new AdminError("\u627E\u4E0D\u5230 easydsh \u914D\u7F6E\u884C\uFF08\u63D2\u4EF6\u672A\u5B89\u88C5\u6216\u672A\u6B63\u786E\u52A0\u8F7D\uFF09", 404, "missing-entry");
  const effective = entryConfig(main);
  const config = projectConfig(effective);
  const apiTokenState = await getApiTokenState(ctx.credentials, { strict: strictApiToken });
  const token = await getTokenState(ctx.credentials);
  const trusted = effectiveTrustedHosts(connection);
  const hostTrusted = isPublicHostTrusted(trusted, config.publicHostname);
  const viaCloudflare = isViaCloudflare(headers, config.publicHostname, remoteAddress);
  return {
    ok: true,
    config,
    tokenConfigured: token.tokenConfigured,
    tokenSource: token.tokenSource,
    hostTrusted,
    viaCloudflare,
    canSave: !viaCloudflare,
    apiTokenConfigured: apiTokenState.configured,
    apiTokenSource: apiTokenState.source,
    localOrigin: ctx.webServer.getOrigin()
  };
}
async function readJsonBody(req) {
  const contentType = req.headers["content-type"] ?? "";
  if (!/^application\/json(?:\s*;|$)/i.test(String(contentType))) {
    throw new AdminError("Content-Type \u5FC5\u987B\u662F application/json", 415, "unsupported-media-type");
  }
  const declaredLength = Number(req.headers?.["content-length"]);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    throw new AdminError("\u8BF7\u6C42\u4F53\u8FC7\u5927\uFF08\u4E0A\u9650 64 KiB\uFF09", 413, "body-too-large");
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) {
      throw new AdminError("\u8BF7\u6C42\u4F53\u8FC7\u5927\uFF08\u4E0A\u9650 64 KiB\uFF09", 413, "body-too-large");
    }
    chunks.push(buffer);
  }
  if (size === 0) throw new AdminError("\u8BF7\u6C42\u4F53\u4E3A\u7A7A", 400, "invalid-json");
  let parsed;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new AdminError("\u8BF7\u6C42\u4F53\u4E0D\u662F\u6709\u6548 JSON", 400, "invalid-json");
  }
  if (!isRecord5(parsed)) throw new AdminError("\u8BF7\u6C42\u4F53\u5FC5\u987B\u662F JSON \u5BF9\u8C61", 400, "invalid-json");
  return parsed;
}
async function readOptionalJsonBody(req) {
  const contentType = req?.headers?.["content-type"];
  if (contentType !== void 0 && contentType !== "") return readJsonBody(req);
  const headers = isRecord5(req?.headers) ? req.headers : {};
  const declaredLength = Number(headers["content-length"]);
  if (headers["transfer-encoding"] !== void 0 || Number.isFinite(declaredLength) && declaredLength > 0) {
    throw new AdminError("Content-Type \u5FC5\u987B\u662F application/json", 415, "unsupported-media-type");
  }
  if (typeof req?.[Symbol.asyncIterator] !== "function") return {};
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (buffer.length > 0) throw new AdminError("Content-Type \u5FC5\u987B\u662F application/json", 415, "unsupported-media-type");
    break;
  }
  return {};
}
var writeQueues = /* @__PURE__ */ new WeakMap();
var pendingWrites = /* @__PURE__ */ new WeakMap();
function pendingWriteCount(ctx) {
  if (ctx === null || typeof ctx !== "object") return 0;
  return pendingWrites.get(ctx) ?? 0;
}
function assertUpdateIdle(state = defaultUpdateState) {
  if (state?.inFlight === true) {
    throw new AdminError("\u63D2\u4EF6\u6B63\u5728\u66F4\u65B0\uFF0C\u914D\u7F6E\u6682\u65F6\u53EA\u8BFB\uFF1B\u8BF7\u7A0D\u540E\u91CD\u8BD5\u3002", 409, "update-in-progress");
  }
}
function enqueueWrite(ctx, task) {
  const previous = writeQueues.get(ctx) ?? Promise.resolve();
  const current = previous.catch(() => {
  }).then(task);
  writeQueues.set(ctx, current.catch(() => {
  }));
  if (ctx !== null && typeof ctx === "object") {
    pendingWrites.set(ctx, (pendingWrites.get(ctx) ?? 0) + 1);
    const settle = () => {
      const next = (pendingWrites.get(ctx) ?? 0) - 1;
      if (next <= 0) pendingWrites.delete(ctx);
      else pendingWrites.set(ctx, next);
    };
    current.then(settle, settle);
  }
  return current;
}
async function saveConfig(ctx, headers, body, options = {}) {
  return enqueueWrite(ctx, () => saveConfigLocked(ctx, headers, body, options));
}
async function prepareSavePlan(ctx, headers, body, { remoteAddress = "", forceCredentialRevision = false, internalPatch } = {}) {
  const { main, connection } = findEntries(ctx);
  if (main === void 0) throw new AdminError("\u627E\u4E0D\u5230 easydsh \u914D\u7F6E\u884C\uFF08\u63D2\u4EF6\u672A\u5B89\u88C5\u6216\u672A\u6B63\u786E\u52A0\u8F7D\uFF09", 404, "missing-entry");
  const effective = entryConfig(main);
  const current = projectConfig(effective);
  if (isViaCloudflare(headers, current.publicHostname, remoteAddress)) {
    throw new AdminError("\u6B63\u5728\u7ECF Cloudflare \u516C\u7F51\u8BBF\u95EE\uFF1A\u4FDD\u5B58\u4F1A\u91CD\u542F\u96A7\u9053\u5E76\u65AD\u5F00\u5F53\u524D\u8FDE\u63A5\uFF0C\u6B64\u5904\u53EA\u8BFB\u3002\u8BF7\u5728\u672C\u673A DSH \u9875\u9762\uFF08localOrigin\uFF09\u7684 Plugins \u914D\u7F6E\u9875\u4FEE\u6539\u5E76\u4FDD\u5B58\u3002", 403, "remote-save-disabled");
  }
  if (!isRecord5(body)) throw new AdminError("\u8BF7\u6C42\u4F53\u5FC5\u987B\u662F JSON \u5BF9\u8C61", 400, "invalid-json");
  const patch = sanitizeUiConfig(body.config);
  if (body.tunnelToken !== void 0 && typeof body.tunnelToken !== "string") throw new AdminError("tunnelToken \u5FC5\u987B\u662F\u5B57\u7B26\u4E32", 400, "invalid-config");
  const tunnelToken = typeof body.tunnelToken === "string" ? body.tunnelToken.trim() : "";
  if (typeof body.tunnelToken === "string" && body.tunnelToken !== "" && tunnelToken === "") throw new AdminError("tunnelToken \u4E0D\u80FD\u53EA\u5305\u542B\u7A7A\u767D", 400, "invalid-config");
  if (tunnelToken.length > MAX_TOKEN_LENGTH2) throw new AdminError("tunnelToken \u8FC7\u957F", 400, "invalid-config");
  if (tunnelToken !== "" && /\s/.test(tunnelToken)) throw new AdminError("tunnelToken \u4E0D\u80FD\u5305\u542B\u7A7A\u767D\u5B57\u7B26", 400, "invalid-config");
  const clearTunnelToken = body.clearTunnelToken === true;
  if (clearTunnelToken && tunnelToken !== "") throw new AdminError("\u4E0D\u80FD\u540C\u65F6\u8BBE\u7F6E\u548C\u6E05\u9664 Tunnel Token", 400, "invalid-config");
  const tokenAction = tunnelToken !== "" ? "set" : clearTunnelToken ? "clear" : "none";
  const apiTokenInput = readApiTokenInput(body);
  const clearApiToken = body.clearApiToken === true;
  if (clearApiToken && apiTokenInput !== "") {
    throw new AdminError("\u4E0D\u80FD\u540C\u65F6\u8BBE\u7F6E\u548C\u6E05\u9664 Cloudflare API Token", 400, "invalid-config");
  }
  if (clearApiToken) {
    const apiState = await getApiTokenState(ctx.credentials, { strict: true });
    if (!apiState.stored) {
      throw new AdminError("\u53EA\u6709\u4FDD\u5B58\u5728 DSH Credentials \u4E2D\u7684 Cloudflare API Token \u624D\u80FD\u5728\u8FD9\u91CC\u6E05\u9664\uFF1B\u5F53\u524D\u6765\u6E90\u65E0\u6CD5\u5728\u754C\u9762\u6E05\u9664\u3002", 400, "api-token-not-stored");
    }
  }
  const apiTokenRollback = apiTokenInput !== "" || clearApiToken ? await snapshotStoredApiToken(ctx) : void 0;
  let tokenState;
  try {
    tokenState = await getTokenState(ctx.credentials);
  } catch (error) {
    if (error instanceof AdminError) throw error;
    throw new AdminError(`\u8BFB\u53D6 DSH Credentials \u5931\u8D25\uFF1A${errorMessage(error)}`, 500, "credentials-error");
  }
  if (tokenAction === "clear" && tokenState.tokenSource !== "stored") {
    throw new AdminError("\u53EA\u6709\u4FDD\u5B58\u5728 DSH Credentials \u4E2D\u7684 Tunnel Token \u624D\u80FD\u5728\u8FD9\u91CC\u6E05\u9664\uFF1B\u5F53\u524D\u6765\u6E90\u65E0\u6CD5\u5728\u754C\u9762\u6E05\u9664\u3002", 400, "token-not-stored");
  }
  let normalized;
  try {
    normalized = normalizeConfig({
      ...current,
      ...patch
    });
  } catch (error) {
    throw new AdminError(errorMessage(error), 400, "invalid-config");
  }
  if (normalized !== void 0) {
    patch.publicHostname = normalized.publicHostname;
    patch.teamDomain = normalized.issuer;
  }
  if (normalized !== void 0) {
    const available = tokenAction === "set" ? true : tokenAction === "clear" ? false : tokenState.tokenConfigured;
    if (!available) {
      const message = tokenAction === "clear" ? "\u5F53\u524D\u5DF2\u542F\u7528\u8FDC\u7A0B\u8BBF\u95EE\uFF0C\u4E0D\u80FD\u6E05\u9664 Tunnel Token\u3002\u8BF7\u5148\u70B9\u51FB\u300C\u505C\u7528\u300D\u5173\u95ED\u8FDC\u7A0B\u8BBF\u95EE\uFF0C\u518D\u6E05\u9664\u5DF2\u4FDD\u5B58\u7684 Tunnel Token\uFF1B\u6E05\u9664\u4E0D\u4F1A\u4FEE\u6539\u5176\u5B83\u914D\u7F6E\u3002" : "Tunnel Token \u4E0D\u53EF\u7528\uFF1A\u8BF7\u5728\u8BBE\u7F6E\u9875\u586B\u5199\u5E76\u4FDD\u5B58 Tunnel Token\u3002";
      throw new AdminError(message, 400, "token-missing");
    }
  }
  let oldStoredToken;
  if (tokenAction !== "none" && tokenState.tokenSource === "stored") {
    try {
      const hit = await ctx.credentials.resolve(TUNNEL_TOKEN_REF);
      oldStoredToken = typeof hit?.value === "string" ? hit.value : void 0;
    } catch {
      oldStoredToken = void 0;
    }
    if (oldStoredToken === void 0) throw new AdminError("\u65E0\u6CD5\u8BFB\u53D6\u5DF2\u4FDD\u5B58\u7684 Tunnel Token\uFF0C\u4E0D\u80FD\u5B89\u5168\u4FEE\u6539", 500, "credentials-error");
  }
  const managedTrustedHostsBefore = managedTrustedHostsOf(main);
  const nextHostname = patch.enabled === true ? patch.publicHostname : canonicalHostnameOrEmpty(patch.publicHostname);
  const releaseCandidates = managedTrustedHostsBefore.filter((host) => !(patch.enabled === true && host === nextHostname));
  const wantRemoveOwned = releaseCandidates.length > 0;
  const trustedBefore = effectiveTrustedHosts(connection);
  const needTrust = patch.enabled && patch.publicHostname !== "" && !isPublicHostTrusted(trustedBefore, patch.publicHostname);
  const needTrustUpdate = needTrust || wantRemoveOwned;
  if (needTrustUpdate) {
    if (connection === void 0) {
      throw new AdminError("\u627E\u4E0D\u5230 connection \u914D\u7F6E\u884C\uFF0C\u65E0\u6CD5\u66F4\u65B0 trustedHosts \u5F52\u5C5E\u9879\u3002\u8BF7\u786E\u8BA4 @deepseek-ai/dsh-client-connection \u5DF2\u52A0\u8F7D\u3002", 409, "connection-missing");
    }
    if (!Array.isArray(trustedBefore)) {
      throw new AdminError("\u65E0\u6CD5\u8BFB\u53D6 connection \u7684 trustedHosts\uFF08connection \u884C\u672A\u6FC0\u6D3B\u6216\u683C\u5F0F\u672A\u77E5\uFF09\uFF0C\u4E0D\u80FD\u66F4\u65B0\u516C\u7F51\u4E3B\u673A\u540D\u4FE1\u4EFB\u9879\u3002", 409, "trusted-hosts-unavailable");
    }
  }
  const connectionRaw = needTrustUpdate ? rawConfig(connection) : void 0;
  const oldTrustedHostsPresent = connectionRaw !== void 0 && Object.hasOwn(connectionRaw, "trustedHosts");
  const oldTrustedHostsRaw = oldTrustedHostsPresent ? structuredClone(connectionRaw.trustedHosts) : void 0;
  const rawTrustedIsArray = oldTrustedHostsPresent && Array.isArray(oldTrustedHostsRaw);
  const removeHosts = rawTrustedIsArray ? releaseCandidates.filter((host) => oldTrustedHostsRaw.some((entry) => trustedHostEntryKey(entry) === host)) : needTrust ? releaseCandidates : [];
  const expressionPreserved = wantRemoveOwned && !rawTrustedIsArray && !needTrust;
  const mainConfigBefore = main.fiber?.config;
  return {
    main,
    connection,
    patch,
    tokenAction,
    tunnelToken,
    oldStoredToken,
    trustedBefore,
    needTrust,
    needTrustUpdate,
    oldTrustedHostsPresent,
    oldTrustedHostsRaw,
    removeHosts,
    releaseCandidates,
    expressionPreserved,
    managedTrustedHostsBefore,
    clearApiToken,
    apiToken: apiTokenInput,
    apiTokenRollback,
    mainConfigBefore,
    forceCredentialRevision,
    internalPatch: sanitizeInternalPatch(internalPatch)
  };
}
async function executeSavePlan(ctx, plan, { beforeRollbackReload } = {}) {
  const {
    main,
    connection,
    patch,
    tokenAction,
    tunnelToken,
    oldStoredToken,
    trustedBefore,
    needTrust,
    oldTrustedHostsPresent,
    needTrustUpdate,
    removeHosts,
    releaseCandidates,
    expressionPreserved,
    managedTrustedHostsBefore,
    internalPatch,
    oldTrustedHostsRaw,
    mainConfigBefore,
    forceCredentialRevision,
    apiToken,
    clearApiToken,
    apiTokenRollback
  } = plan;
  let credentialChanged = false;
  let connectionChanged = false;
  let apiTokenChanged = false;
  let tunnelTokenChanged = false;
  let addedHosts = [];
  let removedHosts = [];
  let managedHostsAfter = managedTrustedHostsBefore;
  let trustedHostsCleanup;
  try {
    if (tokenAction === "set") {
      try {
        await ctx.credentials.set(TUNNEL_TOKEN_REF, tunnelToken);
      } catch (error) {
        throw new AdminError(`\u4FDD\u5B58 Tunnel Token \u5230 DSH Credentials \u5931\u8D25\uFF1A${errorMessage(error)}`, 500, "credentials-error");
      }
      credentialChanged = true;
      tunnelTokenChanged = true;
    } else if (tokenAction === "clear") {
      try {
        await ctx.credentials.unset(TUNNEL_TOKEN_REF);
      } catch (error) {
        throw new AdminError(`\u4ECE DSH Credentials \u6E05\u9664 Tunnel Token \u5931\u8D25\uFF1A${errorMessage(error)}`, 500, "credentials-error");
      }
      credentialChanged = true;
      tunnelTokenChanged = true;
    }
    if (clearApiToken || apiToken !== "") {
      try {
        if (clearApiToken) await ctx.credentials.unset(CLOUDFLARE_API_TOKEN_REF);
        else await ctx.credentials.set(CLOUDFLARE_API_TOKEN_REF, apiToken);
      } catch (error) {
        throw new AdminError(
          `\u4FDD\u5B58 Cloudflare API Token \u5230 DSH Credentials \u5931\u8D25\uFF1A${errorMessage(error)}`,
          500,
          "api-token-save-failed"
        );
      }
      apiTokenChanged = true;
      credentialChanged = true;
    }
    if (needTrustUpdate && (needTrust || removeHosts.length > 0)) {
      let changed = false;
      await ctx.configEditor.edit(connection, (currentConnection) => {
        const currentValue = currentConnection?.trustedHosts;
        const base = Array.isArray(currentValue) ? [...currentValue] : Array.isArray(trustedBefore) ? [...trustedBefore] : [];
        const kept = [];
        const removals = [];
        base.forEach((entry, index) => {
          const key = trustedHostEntryKey(entry);
          if (key !== "" && removeHosts.includes(key)) removals.push({ index, entry });
          else kept.push(entry);
        });
        const next = [...kept];
        const additions = [];
        if (needTrust && patch.publicHostname !== "" && !next.some((entry) => trustedHostEntryKey(entry) === patch.publicHostname)) {
          next.push(patch.publicHostname);
          additions.push(patch.publicHostname);
        }
        addedHosts = additions;
        removedHosts = removals;
        if (additions.length === 0 && removals.length === 0) return currentConnection;
        changed = true;
        return {
          ...currentConnection,
          trustedHosts: next
        };
      });
      connectionChanged = changed;
    }
    if (expressionPreserved) {
      managedHostsAfter = managedTrustedHostsBefore;
      trustedHostsCleanup = "expression-preserved";
    } else {
      const nextOwned = managedTrustedHostsBefore.filter((host) => !releaseCandidates.includes(host));
      for (const host of addedHosts) {
        if (!nextOwned.includes(host)) nextOwned.push(host);
      }
      managedHostsAfter = nextOwned;
    }
    const finalPatch = { ...patch, ...internalPatch };
    if (managedHostsAfter.length !== managedTrustedHostsBefore.length || managedHostsAfter.some((host, index) => host !== managedTrustedHostsBefore[index])) {
      finalPatch.managedTrustedHosts = managedHostsAfter;
    }
    if (tokenAction !== "none" || apiTokenChanged || forceCredentialRevision) finalPatch.credentialRevision = randomUUID();
    await ctx.configEditor.editRow(main, (currentMain) => ({ ...currentMain, ...finalPatch }));
  } catch (error) {
    const rollbackErrors = [];
    if (connectionChanged) {
      try {
        const originalWasStaticArray = oldTrustedHostsPresent && Array.isArray(oldTrustedHostsRaw);
        await ctx.configEditor.edit(connection, (currentConnection) => {
          const next = { ...currentConnection };
          if (!originalWasStaticArray) {
            if (!oldTrustedHostsPresent) delete next.trustedHosts;
            else next.trustedHosts = structuredClone(oldTrustedHostsRaw);
            return next;
          }
          const currentValue = currentConnection?.trustedHosts;
          if (!Array.isArray(currentValue)) {
            next.trustedHosts = structuredClone(oldTrustedHostsRaw);
            return next;
          }
          const list = [...currentValue];
          for (const added of addedHosts) {
            const index = list.lastIndexOf(added);
            if (index !== -1) list.splice(index, 1);
          }
          const restored = [...removedHosts].sort((left, right) => left.index - right.index);
          for (const item of restored) {
            const index = Math.min(Math.max(item.index, 0), list.length);
            list.splice(index, 0, item.entry);
          }
          next.trustedHosts = list;
          return next;
        });
      } catch (rollbackError) {
        rollbackErrors.push(`connection.trustedHosts: ${errorMessage(rollbackError)}`);
      }
    }
    if (credentialChanged) {
      if (apiTokenChanged) {
        try {
          if (apiTokenRollback?.stored) await ctx.credentials.set(CLOUDFLARE_API_TOKEN_REF, apiTokenRollback.value);
          else await ctx.credentials.unset(CLOUDFLARE_API_TOKEN_REF);
        } catch (rollbackError) {
          rollbackErrors.push(`api-credentials: ${errorMessage(rollbackError)}`);
        }
      }
      if (tunnelTokenChanged) {
        try {
          if (oldStoredToken !== void 0) await ctx.credentials.set(TUNNEL_TOKEN_REF, oldStoredToken);
          else await ctx.credentials.unset(TUNNEL_TOKEN_REF);
        } catch (rollbackError) {
          rollbackErrors.push(`credentials: ${errorMessage(rollbackError)}`);
        }
      }
    }
    let beforeRollbackReloadFailed = false;
    if (typeof beforeRollbackReload === "function") {
      try {
        await beforeRollbackReload();
      } catch (hookError) {
        beforeRollbackReloadFailed = true;
        rollbackErrors.push(`credentials: ${errorMessage(hookError)}`);
      }
    }
    if (credentialChanged && !beforeRollbackReloadFailed) {
      const currentMain = findEntries(ctx).main;
      const mayHoldNewToken = connectionChanged || currentMain !== void 0 && currentMain.fiber?.config !== mainConfigBefore;
      if (mayHoldNewToken && currentMain?.fiber?.state === FIBER_STATE_ACTIVE) {
        try {
          await ctx.configEditor.editRow(currentMain, (config) => ({ ...config, credentialRevision: randomUUID() }));
        } catch (rollbackError) {
          rollbackErrors.push(`reload: ${errorMessage(rollbackError)}`);
        }
      }
    }
    if (rollbackErrors.length > 0) {
      throw new AdminError(
        `\u4FDD\u5B58\u5931\u8D25\uFF0C\u4E14\u8865\u507F\u672A\u5B8C\u5168\u6210\u529F\uFF1A${errorMessage(error)}\uFF1B${rollbackErrors.join("\uFF1B")}`,
        500,
        "partial-save",
        { partial: true, partialDetails: rollbackErrors }
      );
    }
    if (error instanceof AdminError) throw error;
    const systemError = typeof error?.code === "string" && /^(?:E[A-Z0-9]+|ERR_[A-Z0-9_]+)$/.test(error.code);
    throw new AdminError(errorMessage(error), systemError ? 500 : 400, "save-failed");
  }
  return trustedHostsCleanup === void 0 ? {} : { trustedHostsCleanup };
}
async function describeStateAfterWrite(ctx, headers, remoteAddress = "") {
  try {
    return await describeState(ctx, headers, remoteAddress, { strictApiToken: true });
  } catch (error) {
    throw new AdminError(
      "\u8FDC\u7A0B\u8BBF\u95EE\u914D\u7F6E\u5DF2\u4FDD\u5B58\uFF0C\u4F46\u8BFB\u53D6\u6700\u65B0\u72B6\u6001\u5931\u8D25\u3002\u8BF7\u5237\u65B0\u9875\u9762\u786E\u8BA4\u5DF2\u4FDD\u5B58\u72B6\u6001\u3002",
      500,
      "state-read-failed",
      { partial: true, partialDetails: [`state: ${errorMessage(error)}`] }
    );
  }
}
async function saveConfigLocked(ctx, headers, body, { readState = true, remoteAddress = "", forceCredentialRevision = false, internalPatch } = {}) {
  assertUpdateIdle();
  const plan = await prepareSavePlan(ctx, headers, body, { remoteAddress, forceCredentialRevision, internalPatch });
  return persistSavePlan(ctx, headers, plan, { readState, remoteAddress });
}
async function persistSavePlan(ctx, headers, plan, { readState = true, remoteAddress = "", beforeRollbackReload } = {}) {
  const outcome = await executeSavePlan(ctx, plan, { beforeRollbackReload });
  const extra = outcome?.trustedHostsCleanup === void 0 ? {} : { trustedHostsCleanup: outcome.trustedHostsCleanup };
  if (!readState) return extra;
  const state = await describeStateAfterWrite(ctx, headers, remoteAddress);
  return { ...state, ...extra };
}
function readApiTokenInput(body) {
  if (body.apiToken === void 0) return "";
  if (typeof body.apiToken !== "string") throw new AdminError("apiToken \u5FC5\u987B\u662F\u5B57\u7B26\u4E32", 400, "invalid-config");
  const value = body.apiToken.trim();
  if (body.apiToken !== "" && value === "") throw new AdminError("apiToken \u4E0D\u80FD\u53EA\u5305\u542B\u7A7A\u767D", 400, "invalid-config");
  if (value === "") return "";
  return normalizeApiTokenForAdmin(value);
}
function normalizeApiTokenForAdmin(raw, { source = "input" } = {}) {
  if (typeof raw === "string" && raw.trim().length > MAX_API_TOKEN_LENGTH) {
    throw new AdminError(
      source === "stored" ? "\u5DF2\u4FDD\u5B58\u7684 Cloudflare API Token \u65E0\u6548\uFF08\u957F\u5EA6\u8D85\u8FC7\u9650\u5236\uFF09\uFF0C\u8BF7\u91CD\u65B0\u586B\u5199 Cloudflare API Token \u8986\u76D6\u4FDD\u5B58\u3002" : "apiToken \u8FC7\u957F",
      400,
      source === "stored" ? "invalid-token-format" : "invalid-config"
    );
  }
  try {
    return normalizeCloudflareApiToken(raw);
  } catch (error) {
    if (error instanceof CloudflareApiError) {
      if (source === "stored") {
        throw new AdminError(
          `\u5DF2\u4FDD\u5B58\u7684 Cloudflare API Token \u65E0\u6548\uFF0C\u8BF7\u91CD\u65B0\u586B\u5199 Cloudflare API Token \u8986\u76D6\u4FDD\u5B58\uFF1A${error.message}`,
          400,
          error.code
        );
      }
      throw new AdminError(error.message, 400, error.code);
    }
    throw error;
  }
}
async function resolveCloudflareApiToken(ctx, input) {
  const provided = typeof input === "string" ? input.trim() : "";
  if (provided !== "") return normalizeApiTokenForAdmin(provided);
  try {
    const hit = await ctx.credentials.resolve(CLOUDFLARE_API_TOKEN_REF);
    const stored = typeof hit?.value === "string" ? hit.value.trim() : "";
    if (stored !== "") return normalizeApiTokenForAdmin(stored, { source: "stored" });
  } catch (error) {
    if (error instanceof AdminError) throw error;
    throw new AdminError(`\u8BFB\u53D6 DSH Credentials \u4E2D\u7684 Cloudflare API Token \u5931\u8D25\uFF1A${errorMessage(error)}`, 500, "credentials-error");
  }
  throw new AdminError("\u8BF7\u586B\u5199 Cloudflare API Token\u3002", 400, "api-token-missing");
}
async function provisionFromUi(ctx, headers, body, options = {}) {
  return enqueueWrite(ctx, () => provisionFromUiLocked(ctx, headers, body, options));
}
async function provisionFromUiLocked(ctx, headers, body, options = {}) {
  assertUpdateIdle();
  const { main } = findEntries(ctx);
  if (main === void 0) throw new AdminError("\u627E\u4E0D\u5230 easydsh \u914D\u7F6E\u884C\uFF08\u63D2\u4EF6\u672A\u5B89\u88C5\u6216\u672A\u6B63\u786E\u52A0\u8F7D\uFF09", 404, "missing-entry");
  const current = projectConfig(entryConfig(main));
  const remoteAddress = typeof options.remoteAddress === "string" ? options.remoteAddress : "";
  if (isViaCloudflare(headers, current.publicHostname, remoteAddress)) {
    throw new AdminError("\u6B63\u5728\u7ECF Cloudflare \u516C\u7F51\u8BBF\u95EE\uFF1A\u4FDD\u5B58\u4F1A\u91CD\u542F\u96A7\u9053\u5E76\u65AD\u5F00\u5F53\u524D\u8FDE\u63A5\uFF0C\u6B64\u5904\u53EA\u8BFB\u3002\u8BF7\u5728\u672C\u673A DSH \u9875\u9762\uFF08localOrigin\uFF09\u7684 Plugins \u914D\u7F6E\u9875\u4FEE\u6539\u5E76\u4FDD\u5B58\u3002", 403, "remote-save-disabled");
  }
  const signal = options.signal;
  const abortProvision = () => new AdminError("\u4E00\u952E\u914D\u7F6E\u5DF2\u53D6\u6D88\uFF08\u5BA2\u6237\u7AEF\u65AD\u5F00\u8FDE\u63A5\uFF09\uFF0C\u672A\u4FEE\u6539\u672C\u5730\u914D\u7F6E\u4E0E\u51ED\u636E\u3002", 503, "provision-aborted");
  const ensureNotAborted = () => {
    if (signal?.aborted === true) throw abortProvision();
  };
  if (!isRecord5(body)) throw new AdminError("\u8BF7\u6C42\u4F53\u5FC5\u987B\u662F JSON \u5BF9\u8C61", 400, "invalid-json");
  const patch = sanitizeUiConfig(body.config);
  ensureNotAborted();
  const apiTokenInput = readApiTokenInput(body);
  const apiToken = await resolveCloudflareApiToken(ctx, apiTokenInput);
  ensureNotAborted();
  let hostname = patch.publicHostname.trim();
  if (hostname === "") {
    try {
      const zones = await createCloudflareClient({ token: apiToken, ...options }).listZones();
      if (zones.length === 1) {
        hostname = `dsh.${zones[0].name.toLowerCase()}`;
      } else if (zones.length === 0) {
        throw new CloudflareApiError(
          "\u6CA1\u6709\u627E\u5230\u53EF\u7528\u7684 Cloudflare Zone\u3002\u8BF7\u786E\u8BA4 Token \u5177\u6709 Zone Read \u6743\u9650\uFF0C\u4E14\u8D44\u6E90\u8303\u56F4\u5305\u542B\u76EE\u6807\u57DF\u540D\u3002",
          { code: "zone-not-found" }
        );
      } else {
        throw new CloudflareApiError(
          `\u68C0\u6D4B\u5230\u591A\u4E2A Cloudflare Zone\uFF08${zones.map((zone) => zone.name).join("\u3001")}\uFF09\u3002\u8BF7\u5728\u300C\u516C\u7F51\u4E3B\u673A\u540D\u300D\u91CC\u586B\u4E00\u4E2A\uFF0C\u4F8B\u5982 dsh.${zones[0].name}\u3002`,
          { code: "zone-ambiguous" }
        );
      }
    } catch (error) {
      if (error instanceof CloudflareApiError) {
        if (error.code === "aborted") throw abortProvision();
        throw new AdminError(error.message, 502, error.code);
      }
      throw error;
    }
  }
  try {
    hostname = normalizePublicHostname(hostname);
  } catch (error) {
    throw new AdminError(errorMessage(error), 400, "invalid-config");
  }
  ensureNotAborted();
  try {
    await prepareSavePlan(ctx, headers, {
      config: {
        ...patch,
        enabled: true,
        publicHostname: hostname,
        teamDomain: "https://preflight.cloudflareaccess.com",
        audience: "preflight"
      },
      tunnelToken: "preflight-token"
    }, { remoteAddress });
  } catch (error) {
    if (error instanceof AdminError) throw error;
    throw new AdminError(errorMessage(error), 400, "invalid-config");
  }
  ensureNotAborted();
  const apiTokenRollback = apiTokenInput !== "" ? await snapshotStoredApiToken(ctx) : void 0;
  const recordedAccessAppId = managedAccessAppIdOf(main);
  let provisioned;
  try {
    provisioned = await provisionCloudflare({
      token: apiToken,
      hostname,
      service: ctx.webServer.getOrigin(),
      identities: patch.allowedIdentities,
      managedAccessAppId: recordedAccessAppId,
      ...options
    });
  } catch (error) {
    if (error instanceof CloudflareApiError) {
      if (error.code === "aborted") throw abortProvision();
      let statusCode = 502;
      if (error.code === "unsupported-identity") statusCode = 400;
      else if (error.code === "access-policy-mismatch") statusCode = 409;
      throw new AdminError(error.message, statusCode, error.code);
    }
    throw error;
  }
  if (provisioned.accessPublicOverridesStatus === "failed") {
    ctx.logger?.warn?.("easydsh: \u914D\u7F6E Access PWA \u516C\u5F00\u8DEF\u5F84\u8986\u76D6\u5931\u8D25\uFF08\u5DF2\u964D\u7EA7\uFF0C\u4E0D\u5F71\u54CD\u8FDC\u7A0B\u8BBF\u95EE\uFF09", provisioned.accessPublicOverridesError ?? "");
  }
  ensureNotAborted();
  const nextConfig = {
    ...patch,
    enabled: true,
    publicHostname: hostname,
    teamDomain: provisioned.teamDomain,
    audience: provisioned.audience
  };
  const savePlan = await prepareSavePlan(ctx, headers, {
    config: nextConfig,
    tunnelToken: provisioned.tunnelToken
  }, {
    remoteAddress,
    internalPatch: {
      managedAccessAppId: provisioned.accessAppManaged === true && typeof provisioned.accessAppId === "string" ? provisioned.accessAppId : ""
    }
  });
  ensureNotAborted();
  let apiTokenSaved = null;
  let apiTokenRestoreAttempted = false;
  let apiTokenRestored = false;
  const restoreApiToken = async () => {
    if (apiTokenSaved !== true || apiTokenRestoreAttempted || apiTokenRestored) return;
    apiTokenRestoreAttempted = true;
    if (apiTokenRollback.stored) await ctx.credentials.set(CLOUDFLARE_API_TOKEN_REF, apiTokenRollback.value);
    else await ctx.credentials.unset(CLOUDFLARE_API_TOKEN_REF);
    apiTokenRestored = true;
  };
  if (apiTokenInput !== "") {
    apiTokenSaved = false;
    try {
      await ctx.credentials.set(CLOUDFLARE_API_TOKEN_REF, apiToken);
      apiTokenSaved = true;
    } catch (error) {
      ctx.logger?.warn?.("easydsh: \u4FDD\u5B58 Cloudflare API Token \u5931\u8D25", error);
    }
  }
  let saved;
  try {
    saved = await persistSavePlan(ctx, headers, savePlan, {
      readState: false,
      remoteAddress,
      beforeRollbackReload: restoreApiToken
    });
  } catch (error) {
    if (apiTokenSaved === true && !apiTokenRestored && !apiTokenRestoreAttempted) {
      try {
        await restoreApiToken();
      } catch (rollbackError) {
        const details = [
          ...error instanceof AdminError && Array.isArray(error.partialDetails) ? error.partialDetails : [errorMessage(error)],
          `credentials: ${errorMessage(rollbackError)}`
        ];
        throw new AdminError(
          `\u4FDD\u5B58\u5931\u8D25\uFF0C\u4E14 Cloudflare API Token \u672A\u80FD\u6062\u590D\uFF1A${errorMessage(error)}\uFF1B${errorMessage(rollbackError)}`,
          500,
          "partial-save",
          { partial: true, partialDetails: details }
        );
      }
    }
    throw error;
  }
  const state = await describeStateAfterWrite(ctx, headers, remoteAddress);
  return {
    ...state,
    ...saved?.trustedHostsCleanup !== void 0 ? { trustedHostsCleanup: saved.trustedHostsCleanup } : {},
    provision: {
      accessAppCreated: provisioned.accessAppCreated,
      accessAppReused: provisioned.accessAppReused,
      accessAppManaged: provisioned.accessAppManaged === true,
      accessPoliciesUnchanged: provisioned.accessPoliciesUnchanged === true,
      accessPoliciesUpdated: provisioned.accessPoliciesUpdated === true,
      accessPublicOverridesStatus: provisioned.accessPublicOverridesStatus,
      ...typeof provisioned.accessPublicOverridesError === "string" && provisioned.accessPublicOverridesError !== "" ? { accessPublicOverridesError: provisioned.accessPublicOverridesError } : {},
      tunnelCreated: provisioned.tunnelCreated,
      dnsRecordCreated: provisioned.dnsRecordCreated,
      dnsRecordUpdated: provisioned.dnsRecordUpdated,
      ownerEmail: provisioned.ownerEmail,
      apiTokenSaved
    }
  };
}
async function cleanupFromUi(ctx, headers, body, options = {}) {
  return enqueueWrite(ctx, () => cleanupFromUiLocked(ctx, headers, body, options));
}
function validateDestructiveCleanupHostname(body, current) {
  if (typeof body.hostname !== "string" || body.hostname.trim() === "") {
    throw new AdminError("hostname \u5FC5\u586B\uFF0C\u4E14\u5FC5\u987B\u662F\u5F53\u524D\u5DF2\u4FDD\u5B58\u7684\u516C\u7F51\u4E3B\u673A\u540D\u3002", 400, "invalid-hostname");
  }
  let requested;
  try {
    requested = normalizePublicHostname(body.hostname);
  } catch (error) {
    throw new AdminError(`hostname \u65E0\u6548\uFF1A${errorMessage(error)}`, 400, "invalid-hostname");
  }
  let saved;
  try {
    saved = normalizePublicHostname(current.publicHostname);
  } catch {
    throw new AdminError("\u5F53\u524D\u5DF2\u4FDD\u5B58\u7684 publicHostname \u7F3A\u5931\u6216\u65E0\u6548\uFF0C\u65E0\u6CD5\u786E\u8BA4\u6E05\u7406\u76EE\u6807\uFF0C\u8BF7\u5237\u65B0\u8BBE\u7F6E\u9875\u540E\u91CD\u8BD5\u3002", 409, "hostname-mismatch");
  }
  if (requested !== saved) {
    throw new AdminError("\u8BF7\u6C42\u7684 hostname \u4E0E\u5F53\u524D\u5DF2\u4FDD\u5B58\u7684 publicHostname \u4E0D\u4E00\u81F4\uFF0C\u8BF7\u5237\u65B0\u8BBE\u7F6E\u9875\u540E\u91CD\u8BD5\u3002", 409, "hostname-mismatch");
  }
  return requested;
}
async function cleanupFromUiLocked(ctx, headers, body, options = {}) {
  assertUpdateIdle();
  const { main } = findEntries(ctx);
  if (main === void 0) throw new AdminError("\u627E\u4E0D\u5230 easydsh \u914D\u7F6E\u884C\uFF08\u63D2\u4EF6\u672A\u5B89\u88C5\u6216\u672A\u6B63\u786E\u52A0\u8F7D\uFF09", 404, "missing-entry");
  const current = projectConfig(entryConfig(main));
  const remoteAddress = typeof options.remoteAddress === "string" ? options.remoteAddress : "";
  if (isViaCloudflare(headers, current.publicHostname, remoteAddress)) {
    throw new AdminError("\u6B63\u5728\u7ECF Cloudflare \u516C\u7F51\u8BBF\u95EE\uFF1A\u4FDD\u5B58\u4F1A\u91CD\u542F\u96A7\u9053\u5E76\u65AD\u5F00\u5F53\u524D\u8FDE\u63A5\uFF0C\u6B64\u5904\u53EA\u8BFB\u3002\u8BF7\u5728\u672C\u673A DSH \u9875\u9762\uFF08localOrigin\uFF09\u7684 Plugins \u914D\u7F6E\u9875\u4FEE\u6539\u5E76\u4FDD\u5B58\u3002", 403, "remote-save-disabled");
  }
  if (!isRecord5(body)) throw new AdminError("\u8BF7\u6C42\u4F53\u5FC5\u987B\u662F JSON \u5BF9\u8C61", 400, "invalid-json");
  if (body.deleteCloudflareResources !== void 0 && typeof body.deleteCloudflareResources !== "boolean") {
    throw new AdminError("deleteCloudflareResources \u5FC5\u987B\u662F\u5E03\u5C14\u503C", 400, "invalid-config");
  }
  const deleteCloudflareResources = body.deleteCloudflareResources === true;
  const signal = options.signal;
  const abortCleanup = () => new AdminError("\u6E05\u7406\u5DF2\u53D6\u6D88\uFF08\u5BA2\u6237\u7AEF\u65AD\u5F00\u8FDE\u63A5\uFF09\uFF0C\u672A\u4FEE\u6539\u672C\u5730\u914D\u7F6E\u4E0E\u51ED\u636E\u3002", 503, "cleanup-aborted");
  const ensureCleanupNotAborted = () => {
    if (signal?.aborted === true) throw abortCleanup();
  };
  ensureCleanupNotAborted();
  const recordedAccessAppId = managedAccessAppIdOf(main);
  let hostname;
  let apiToken;
  if (deleteCloudflareResources) {
    if (body.apiToken !== void 0 && typeof body.apiToken !== "string") {
      throw new AdminError("apiToken \u5FC5\u987B\u662F\u5B57\u7B26\u4E32", 400, "invalid-config");
    }
    hostname = validateDestructiveCleanupHostname(body, current);
    apiToken = await resolveCloudflareApiToken(ctx, body.apiToken);
  }
  const tokenState = await getTokenState(ctx.credentials);
  const apiTokenState = await getApiTokenState(ctx.credentials, { strict: true });
  const preflightBody = { config: { ...current, enabled: false } };
  if (tokenState.tokenSource === "stored") preflightBody.clearTunnelToken = true;
  if (apiTokenState.stored) preflightBody.clearApiToken = true;
  await prepareSavePlan(ctx, headers, preflightBody, {
    remoteAddress,
    forceCredentialRevision: true
  });
  ensureCleanupNotAborted();
  let cleanupResult;
  if (deleteCloudflareResources) {
    try {
      cleanupResult = await cleanupCloudflare({
        token: apiToken,
        hostname,
        managedAccessAppId: recordedAccessAppId,
        ...options
      });
    } catch (error) {
      if (error instanceof CloudflareApiError) {
        if (error.code === "aborted") throw new AdminError(error.message, 503, "cleanup-aborted");
      }
      throw error;
    }
  }
  const cloudCleanupFailed = deleteCloudflareResources && cleanupResult !== void 0 && cleanupResult.errors.length > 0;
  const cloudMutationStarted = cleanupResult?.cloudMutationStarted === true;
  const cloudResourcesModified = cleanupResult !== void 0 && (cleanupResult.accessAppDeleted === true || cleanupResult.dnsRecordsDeleted > 0 || cleanupResult.ingressRemoved === true);
  if (!cloudMutationStarted) ensureCleanupNotAborted();
  const cleanupPayload = { ...cleanupResult ?? {} };
  delete cleanupPayload.cloudMutationStarted;
  const saveBody = { config: { ...current, enabled: false } };
  if (tokenState.tokenSource === "stored") saveBody.clearTunnelToken = true;
  if (apiTokenState.stored && !cloudCleanupFailed) saveBody.clearApiToken = true;
  const internalPatch = cleanupResult?.accessAppDeleted === true ? { managedAccessAppId: "" } : {};
  let saved;
  try {
    saved = await saveConfigLocked(ctx, headers, saveBody, {
      readState: false,
      remoteAddress,
      forceCredentialRevision: true,
      internalPatch
    });
  } catch (error) {
    if (cloudMutationStarted || cloudResourcesModified || cloudCleanupFailed) {
      const details = [
        ...error instanceof AdminError && Array.isArray(error.partialDetails) ? error.partialDetails : [errorMessage(error)],
        cloudResourcesModified ? "cloudflare: \u4E91\u7AEF\u8D44\u6E90\u5DF2\u90E8\u5206\u6216\u5168\u90E8\u5220\u9664\uFF0C\u4F46\u672C\u5730\u914D\u7F6E\u672A\u80FD\u4FDD\u5B58\u4E3A\u505C\u7528\u72B6\u6001" : "cloudflare: \u4E91\u7AEF\u6E05\u7406\u8BF7\u6C42\u51FA\u73B0\u9519\u8BEF\uFF08\u672A\u786E\u8BA4\u5220\u9664\u4EFB\u4F55\u4E91\u7AEF\u8D44\u6E90\uFF09\uFF0C\u672C\u5730\u914D\u7F6E\u672A\u80FD\u4FDD\u5B58\u4E3A\u505C\u7528\u72B6\u6001"
      ];
      throw new AdminError(
        cloudResourcesModified ? `Cloudflare \u4E91\u7AEF\u8D44\u6E90\u5DF2\u5220\u9664\uFF0C\u4F46\u672C\u5730\u505C\u7528\u4FDD\u5B58\u5931\u8D25\uFF1A${errorMessage(error)}` : `Cloudflare \u4E91\u7AEF\u6E05\u7406\u51FA\u73B0\u9519\u8BEF\uFF08\u672A\u786E\u8BA4\u5220\u9664\u4EFB\u4F55\u4E91\u7AEF\u8D44\u6E90\uFF09\uFF0C\u4E14\u672C\u5730\u505C\u7528\u4FDD\u5B58\u5931\u8D25\uFF1A${errorMessage(error)}`,
        500,
        "partial-cleanup",
        { partial: true, partialDetails: details }
      );
    }
    throw error;
  }
  const state = await describeStateAfterWrite(ctx, headers, remoteAddress);
  return {
    ...state,
    ...saved?.trustedHostsCleanup !== void 0 ? { trustedHostsCleanup: saved.trustedHostsCleanup } : {},
    cleanup: {
      cloudResourcesDeleted: deleteCloudflareResources && cleanupResult !== void 0 && cleanupResult.errors.length === 0 && !cleanupResult.accessAppSkipped,
      ...cleanupPayload
    }
  };
}
function sendJson(res, statusCode, payload, extraHeaders) {
  if (res.headersSent || res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(body),
    ...extraHeaders ?? {}
  });
  res.end(body);
}
function createRequestAbort(req, res) {
  const controller = new AbortController();
  const onClose = () => {
    if (res?.writableFinished === true) return;
    if (!controller.signal.aborted) controller.abort(new Error("\u5BA2\u6237\u7AEF\u5DF2\u65AD\u5F00\u8FDE\u63A5"));
  };
  const canListen = typeof res?.on === "function";
  if (canListen) res.on("close", onClose);
  const cleanup = () => {
    if (!canListen) return;
    if (typeof res.off === "function") res.off("close", onClose);
    else if (typeof res.removeListener === "function") res.removeListener("close", onClose);
  };
  if (req?.aborted === true || req?.destroyed === true || req?.socket?.destroyed === true || res?.destroyed === true) {
    onClose();
  }
  return { controller, cleanup };
}
async function updatePluginFromUi(ctx, options = {}) {
  const opts = isRecord5(options) ? options : {};
  const state = isRecord5(opts.state) ? opts.state : defaultUpdateState;
  const targetName = opts.name === void 0 ? PACKAGE_NAME : opts.name;
  if (!isPackageName(targetName)) {
    throw new AdminError("\u66F4\u65B0\u76EE\u6807\u5FC5\u987B\u662F\u6709\u6548\u7684\u63D2\u4EF6\u5305\u540D\u3002", 400, "invalid-package-name");
  }
  if (state.inFlight === true) {
    throw new AdminError("\u63D2\u4EF6\u6B63\u5728\u66F4\u65B0\uFF0C\u8BF7\u7A0D\u5019\u518D\u8BD5\u3002", 409, "update-in-progress");
  }
  if (pendingWriteCount(ctx) > 0) {
    throw new AdminError("\u914D\u7F6E\u5199\u5165\u6B63\u5728\u8FDB\u884C\uFF0C\u8BF7\u7A0D\u5019\u518D\u8BD5\u3002", 409, "update-in-progress");
  }
  const profileDir = profileDirFromOptions(opts);
  if (typeof profileDir !== "string" || profileDir === "") {
    throw new AdminError(`\u5F53\u524D\u73AF\u5883\u65E0\u6CD5\u81EA\u52A8\u66F4\u65B0\u63D2\u4EF6\uFF08\u627E\u4E0D\u5230 DSH profile \u76EE\u5F55\uFF09\uFF1B\u8BF7\u5728 profile \u76EE\u5F55\u8FD0\u884C pnpm update ${targetName}\u3002`, 503, "update-unavailable");
  }
  const env = opts.env ?? process.env;
  const execPath = typeof opts.execPath === "string" ? opts.execPath : process.execPath;
  const exists = typeof opts.exists === "function" ? opts.exists : existsSync3;
  const owned = listOwnedPackages(profileDir, { exists });
  if (!owned.some((pkg) => pkg.name === targetName)) {
    throw new AdminError(`${targetName} \u4E0D\u5728\u53EF\u66F4\u65B0\u7684\u81EA\u5199\u63D2\u4EF6\u6E05\u5355\u4E2D\uFF08\u53EA\u66F4\u65B0 profile \u4F9D\u8D56\u91CC\u6765\u6E90\u4E3A github:chenpey/... \u7684\u5DF2\u5B89\u88C5\u63D2\u4EF6\uFF09\u3002`, 403, "package-not-allowed");
  }
  const pnpm = opts.pnpm !== void 0 ? opts.pnpm : resolveBundledPnpm({ env, execPath, exists });
  if (pnpm === null || pnpm === void 0) {
    throw new AdminError(`\u5F53\u524D\u73AF\u5883\u65E0\u6CD5\u81EA\u52A8\u66F4\u65B0\u63D2\u4EF6\uFF08\u627E\u4E0D\u5230\u968F DSH \u5B89\u88C5\u7684 pnpm\uFF09\uFF1B\u8BF7\u5728 profile \u76EE\u5F55\u8FD0\u884C pnpm update ${targetName}\u3002`, 503, "update-unavailable");
  }
  state.inFlight = true;
  try {
    const busy = await probeDshBusy(ctx);
    if (busy === "busy") {
      throw new AdminError("DSH \u6B63\u5728\u8FD0\u884C\u4EFB\u52A1\u6216\u5B58\u5728\u6392\u961F/\u5B9A\u65F6\u4EFB\u52A1\uFF0C\u8BF7\u7B49\u4EFB\u52A1\u7ED3\u675F\u540E\u518D\u66F4\u65B0\u63D2\u4EF6\u3002", 409, "dsh-busy");
    }
    if (busy !== "idle") {
      throw new AdminError("\u65E0\u6CD5\u786E\u8BA4 DSH \u5F53\u524D\u662F\u5426\u7A7A\u95F2\uFF0C\u4E3A\u907F\u514D\u4E2D\u65AD\u6B63\u5728\u8FDB\u884C\u7684\u4EFB\u52A1\uFF0C\u6682\u65F6\u4E0D\u5141\u8BB8\u66F4\u65B0\u63D2\u4EF6\u3002", 503, "busy-unknown");
    }
    const runUpdate = typeof opts.runUpdate === "function" ? opts.runUpdate : runPnpmUpdateAsync;
    const runLocked = () => runUpdate({
      cwd: profileDir,
      pnpmPath: pnpm,
      packageName: targetName,
      env,
      execPath,
      ...typeof opts.readVersion === "function" ? { readVersion: opts.readVersion } : {},
      ...typeof opts.spawn === "function" ? { spawn: opts.spawn } : {},
      ...typeof opts.timeoutMs === "number" ? { timeoutMs: opts.timeoutMs } : {},
      ...typeof opts.killGraceMs === "number" ? { killGraceMs: opts.killGraceMs } : {},
      ...typeof opts.killSettleMs === "number" ? { killSettleMs: opts.killSettleMs } : {},
      ...typeof opts.kill === "function" ? { kill: opts.kill } : {},
      ...typeof opts.platform === "string" ? { platform: opts.platform } : {}
    });
    let result;
    try {
      result = opts.skipProfileLock === true ? await runLocked() : await withProfileLock(profileDir, runLocked, { ...typeof opts.isAlive === "function" ? { isAlive: opts.isAlive } : {} });
    } catch (error) {
      if (error?.code === "profile-locked") {
        throw new AdminError("\u53E6\u4E00\u4E2A\u63D2\u4EF6\u7BA1\u7406\u64CD\u4F5C\u6B63\u5728\u8FDB\u884C\uFF0C\u8BF7\u7A0D\u5019\u518D\u8BD5\u3002", 409, "update-in-progress");
      }
      throw error;
    }
    if (!result?.ok) {
      const rawDetail = typeof result?.detail === "string" && result.detail.trim() !== "" ? result.detail.trim() : typeof result?.error === "string" && result.error.trim() !== "" ? result.error.trim() : "";
      const detail = rawDetail !== "" ? rawDetail : "pnpm update \u5931\u8D25";
      if (result?.code === "update-timeout") {
        throw new AdminError(`\u66F4\u65B0\u63D2\u4EF6\u8D85\u65F6\uFF1A${detail}`, 504, "update-timeout");
      }
      throw new AdminError(`\u66F4\u65B0\u63D2\u4EF6\u5931\u8D25\uFF1A${detail}`, 502, "update-failed");
    }
    const before = typeof result.before === "string" ? result.before : null;
    const after = typeof result.after === "string" ? result.after : null;
    const unchanged = before !== null && after !== null && before === after;
    return {
      statusCode: 200,
      payload: {
        ok: true,
        name: targetName,
        status: unchanged ? "up-to-date" : "updated",
        before,
        after
      }
    };
  } finally {
    state.inFlight = false;
  }
}
async function deleteSessionFromUi(ctx, body) {
  if (!isRecord5(body)) throw new AdminError("\u8BF7\u6C42\u4F53\u5FC5\u987B\u662F JSON \u5BF9\u8C61", 400, "invalid-json");
  const sessionId = body.sessionId;
  if (typeof sessionId !== "string" || sessionId.trim() === "" || sessionId !== sessionId.trim() || sessionId.length > MAX_SESSION_ID_LENGTH) {
    throw new AdminError("sessionId \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32", 400, "invalid-session-id");
  }
  const registry = typeof ctx?.get === "function" ? ctx.get("workspaceRegistry") : ctx?.workspaceRegistry;
  if (registry == null) throw new AdminError("\u5DE5\u4F5C\u533A\u670D\u52A1\u5F53\u524D\u4E0D\u53EF\u7528\uFF0C\u65E0\u6CD5\u5220\u9664\u4F1A\u8BDD\u3002", 503, "workspace-unavailable");
  if (typeof registry.deleteSession !== "function") throw new AdminError("\u5F53\u524D DSH \u5BBF\u4E3B\u7248\u672C\u4E0D\u652F\u6301\u5220\u9664\u4F1A\u8BDD\u3002", 501, "delete-unsupported");
  let deleted;
  try {
    deleted = await registry.deleteSession(sessionId);
  } catch (error) {
    const name2 = error?.name;
    const mapped = typeof name2 === "string" && Object.hasOwn(SESSION_DELETE_ERROR_MAP, name2) ? SESSION_DELETE_ERROR_MAP[name2] : void 0;
    if (mapped !== void 0) {
      if (mapped.code === "session-delete-failed") {
        ctx.logger?.warn?.("easydsh: \u5220\u9664\u4F1A\u8BDD\u5931\u8D25", error);
        const partialDetails = Array.isArray(error.remainingSessionIds) ? error.remainingSessionIds.filter((id) => typeof id === "string") : [];
        throw new AdminError(mapped.error, mapped.statusCode, mapped.code, { partial: true, partialDetails });
      }
      throw new AdminError(mapped.error, mapped.statusCode, mapped.code);
    }
    if (error?.code === "SESSION_DELETE_UNSUPPORTED") {
      throw new AdminError("\u5F53\u524D\u4F1A\u8BDD\u5B58\u50A8\u540E\u7AEF\u4E0D\u652F\u6301\u5220\u9664\u4F1A\u8BDD\u3002", 501, "delete-unsupported");
    }
    ctx.logger?.warn?.("easydsh: \u5220\u9664\u4F1A\u8BDD\u5931\u8D25", error);
    throw new AdminError("\u5220\u9664\u4F1A\u8BDD\u5931\u8D25\uFF0C\u8BF7\u67E5\u770B DSH \u65E5\u5FD7\u3002", 500, "internal");
  }
  const deletedIds = Array.isArray(deleted) ? deleted.filter((id) => typeof id === "string" && id !== "") : [];
  return { ok: true, sessionId, deletedSessionIds: deletedIds.length > 0 ? deletedIds : [sessionId] };
}
var pushRuntimes = /* @__PURE__ */ new WeakMap();
var SUBSCRIPTION_ID_RE2 = /^[0-9a-f]{16}$/u;
function readRemoteAccessState(ctx) {
  const { main } = findEntries(ctx);
  if (main === void 0) return { remoteEnabled: false, publicHostname: "" };
  const config = projectConfig(entryConfig(main));
  const publicHostname = canonicalHostnameOrEmpty(config.publicHostname);
  return {
    remoteEnabled: config.enabled === true && publicHostname !== "",
    publicHostname
  };
}
function getPushRuntime(ctx, options = {}) {
  const existing = pushRuntimes.get(ctx);
  if (existing !== void 0) return existing;
  const allowLoopbackEndpointsForTest = options.allowLoopbackEndpointsForTest === true;
  const store = createPushStore({
    credentials: ctx.credentials,
    logger: ctx.logger,
    allowLoopbackEndpointsForTest
  });
  const readState = () => readRemoteAccessState(ctx);
  const sender = createPushSender({
    store,
    getSubject: () => {
      const state = readState();
      return state.remoteEnabled ? `https://${state.publicHostname}` : null;
    },
    allowLoopbackEndpointsForTest,
    logger: ctx.logger
  });
  const policy = createPushPolicy({
    ctx,
    sender,
    isEnabled: () => readState().remoteEnabled,
    logger: ctx.logger
  });
  const runtime = {
    store,
    sender,
    policy,
    dispose() {
      policy.dispose();
      sender.dispose();
    }
  };
  pushRuntimes.set(ctx, runtime);
  return runtime;
}
async function buildPushStatus(ctx, runtime) {
  const { store, sender, policy } = runtime;
  const state = readRemoteAccessState(ctx);
  const storageSupported = store.hasRecordStorage();
  const subscriptions = storageSupported ? await store.listPublicSubscriptions() : [];
  let ready = false;
  let reason = "ok";
  let vapidPublicKey = null;
  if (!state.remoteEnabled) {
    reason = "remote-disabled";
  } else if (!storageSupported) {
    reason = "storage-unsupported";
  } else {
    try {
      const vapid = await store.ensureVapid();
      vapidPublicKey = vapid.publicKey;
      ready = true;
    } catch (error) {
      if (error instanceof PushStoreError && error.code === "vapid-invalid") {
        reason = "vapid-invalid";
      } else if (error instanceof PushStoreError && error.code === "credentials-error") {
        throw error;
      } else {
        reason = "vapid-unavailable";
      }
    }
  }
  const diagnostics = sender.getDiagnostics();
  return {
    ok: true,
    remoteEnabled: state.remoteEnabled,
    publicHostname: state.publicHostname,
    storageSupported,
    ready,
    reason,
    vapidPublicKey,
    subscriptionCount: subscriptions.length,
    maxSubscriptions: MAX_SUBSCRIPTIONS,
    subscriptions,
    capabilities: { canConfirmCompletion: policy.canConfirmCompletion() },
    diagnostics: {
      lastAttemptAt: diagnostics.lastAttemptAt,
      lastSuccessAt: diagnostics.lastSuccessAt,
      lastErrorCode: diagnostics.lastErrorCode,
      lastErrorAt: diagnostics.lastErrorAt
    }
  };
}
async function handlePushRequest(ctx, sub, req, res, apiOptions) {
  const runtime = getPushRuntime(ctx, apiOptions);
  const { store, sender } = runtime;
  const method = String(req.method ?? "GET").toUpperCase();
  const allowLoopbackEndpointsForTest = apiOptions.allowLoopbackEndpointsForTest === true;
  if (sub === "/push/status") {
    if (method !== "GET") {
      sendJson(res, 405, { ok: false, code: "method-not-allowed", error: "\u53EA\u652F\u6301 GET" }, { allow: "GET" });
      return;
    }
    sendJson(res, 200, await buildPushStatus(ctx, runtime));
    return;
  }
  if (sub === "/push/subscribe") {
    if (method !== "POST") {
      sendJson(res, 405, { ok: false, code: "method-not-allowed", error: "\u53EA\u652F\u6301 POST" }, { allow: "POST" });
      return;
    }
    const body = await readJsonBody(req);
    const state = readRemoteAccessState(ctx);
    if (!state.remoteEnabled) throw new AdminError("\u8FDC\u7A0B\u8BBF\u95EE\u672A\u542F\u7528\uFF0C\u65E0\u6CD5\u8BA2\u9605\u63A8\u9001\u901A\u77E5", 409, "remote-disabled");
    if (!store.hasRecordStorage()) throw new AdminError("\u5F53\u524D DSH Credentials \u672A\u63D0\u4F9B\u8BB0\u5F55\u5B58\u50A8\u63A5\u53E3", 501, "push-storage-unsupported");
    const normalized = parseSubscribePayload(body, {
      allowLoopbackEndpointsForTest,
      userAgent: typeof req.headers?.["user-agent"] === "string" ? req.headers["user-agent"] : ""
    });
    await store.ensureVapid();
    const result = await store.subscribe(normalized);
    sendJson(res, 200, {
      ok: true,
      id: result.id,
      created: result.created,
      subscriptionCount: result.subscriptionCount
    });
    return;
  }
  if (sub === "/push/unsubscribe") {
    if (method !== "POST") {
      sendJson(res, 405, { ok: false, code: "method-not-allowed", error: "\u53EA\u652F\u6301 POST" }, { allow: "POST" });
      return;
    }
    const body = await readJsonBody(req);
    if (!store.hasRecordStorage()) throw new AdminError("\u5F53\u524D DSH Credentials \u672A\u63D0\u4F9B\u8BB0\u5F55\u5B58\u50A8\u63A5\u53E3", 501, "push-storage-unsupported");
    const target = parseUnsubscribePayload(body, { allowLoopbackEndpointsForTest });
    const result = await store.unsubscribe(target);
    sendJson(res, 200, { ok: true, removed: result.removed, subscriptionCount: result.subscriptionCount });
    return;
  }
  if (sub === "/push/test") {
    if (method !== "POST") {
      sendJson(res, 405, { ok: false, code: "method-not-allowed", error: "\u53EA\u652F\u6301 POST" }, { allow: "POST" });
      return;
    }
    const body = await readOptionalJsonBody(req);
    const state = readRemoteAccessState(ctx);
    if (!state.remoteEnabled) throw new AdminError("\u8FDC\u7A0B\u8BBF\u95EE\u672A\u542F\u7528\uFF0C\u65E0\u6CD5\u53D1\u9001\u6D4B\u8BD5\u901A\u77E5", 409, "remote-disabled");
    if (!store.hasRecordStorage()) throw new AdminError("\u5F53\u524D DSH Credentials \u672A\u63D0\u4F9B\u8BB0\u5F55\u5B58\u50A8\u63A5\u53E3", 501, "push-storage-unsupported");
    let targetId;
    if (body.id !== void 0) {
      if (typeof body.id !== "string" || !SUBSCRIPTION_ID_RE2.test(body.id)) {
        throw new AdminError("id \u5FC5\u987B\u662F 16 \u4F4D\u5C0F\u5199\u5341\u516D\u8FDB\u5236\u8BBE\u5907\u6807\u8BC6", 400, "invalid-subscription-id");
      }
      targetId = body.id;
    }
    await store.ensureVapid();
    const subscriptions = await store.listSubscriptions();
    const targets = targetId === void 0 ? subscriptions : subscriptions.filter((entry) => entry.id === targetId);
    if (targets.length === 0) throw new AdminError("\u5F53\u524D\u6CA1\u6709\u53EF\u7528\u7684\u63A8\u9001\u8BA2\u9605", 404, "no-subscriptions");
    const result = await sender.test({ subscriptions: targets });
    sendJson(res, 200, {
      ok: true,
      attempted: result.attempted,
      delivered: result.delivered,
      pruned: result.pruned,
      failed: result.failed,
      lastErrorCode: result.lastErrorCode
    });
    return;
  }
  sendJson(res, 404, { ok: false, code: "not-found", error: "\u672A\u627E\u5230\u8BE5\u63A5\u53E3" });
}
async function handleApi(ctx, req, res, peer, options = {}) {
  const apiOptions = isRecord5(options) ? options : {};
  try {
    if (!isOwnerPeer(peer)) throw new AdminError("\u53EA\u6709 DSH owner \u624D\u80FD\u8BFB\u53D6\u6216\u4FEE\u6539\u6B64\u914D\u7F6E", 403, "owner-only");
    const url = new URL(req.url ?? "/", "http://localhost");
    const sub = url.pathname.startsWith(API_PREFIX) ? url.pathname.slice(API_PREFIX.length) : url.pathname;
    if (sub !== "/config") {
      if (sub === "/push/status" || sub === "/push/subscribe" || sub === "/push/unsubscribe" || sub === "/push/test") {
        await handlePushRequest(ctx, sub, req, res, apiOptions);
        return;
      }
      if (sub === "/update") {
        if (req.method === "GET") {
          const refresh = url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";
          sendJson(res, 200, { ok: true, ...await updateChecker.check({ refresh }) });
          return;
        }
        if (req.method === "POST") {
          const body = await readOptionalJsonBody(req);
          try {
            const outcome = await updatePluginFromUi(ctx, { ...apiOptions, name: body.name });
            sendJson(res, outcome.statusCode, outcome.payload);
          } finally {
            updateChecker.invalidate();
          }
          return;
        }
        sendJson(res, 405, { ok: false, code: "method-not-allowed", error: "\u53EA\u652F\u6301 GET \u548C POST" }, { allow: "GET, POST" });
        return;
      }
      if (sub === "/plugins") {
        if (req.method !== "GET") {
          sendJson(res, 405, { ok: false, code: "method-not-allowed", error: "\u53EA\u652F\u6301 GET" }, { allow: "GET" });
          return;
        }
        const profileDir = profileDirFromOptions(apiOptions);
        if (typeof profileDir !== "string" || profileDir === "") {
          throw new AdminError("\u5F53\u524D\u73AF\u5883\u65E0\u6CD5\u8BFB\u53D6\u81EA\u5199\u63D2\u4EF6\u5217\u8868\uFF08\u627E\u4E0D\u5230 DSH profile \u76EE\u5F55\uFF09\u3002", 503, "update-unavailable");
        }
        const exists = typeof apiOptions.exists === "function" ? apiOptions.exists : existsSync3;
        const owned = listOwnedPackages(profileDir, { exists });
        const refresh = url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";
        const answer = await packageUpdatesChecker.check({ packages: owned, refresh });
        const updates = new Map(answer.packages.map((pkg) => [pkg.name, pkg]));
        sendJson(res, 200, {
          ok: true,
          checkedAt: answer.checkedAt,
          plugins: owned.map((pkg) => {
            const entry = updates.get(pkg.name);
            return {
              name: pkg.name,
              version: pkg.version,
              spec: pkg.spec,
              latest: typeof entry?.latest === "string" ? entry.latest : null,
              hasUpdate: entry?.hasUpdate === true,
              ...typeof entry?.error === "string" ? { error: entry.error } : {}
            };
          })
        });
        return;
      }
      if (sub === "/provision") {
        if (req.method !== "POST") {
          sendJson(res, 405, { ok: false, code: "method-not-allowed", error: "\u53EA\u652F\u6301 POST" }, { allow: "POST" });
          return;
        }
        const abort = createRequestAbort(req, res);
        try {
          const body = await readJsonBody(req);
          sendJson(res, 200, await provisionFromUi(ctx, req.headers, body, {
            remoteAddress: req.socket?.remoteAddress,
            signal: abort.controller.signal
          }));
        } finally {
          abort.cleanup();
        }
        return;
      }
      if (sub === "/cleanup") {
        if (req.method !== "POST") {
          sendJson(res, 405, { ok: false, code: "method-not-allowed", error: "\u53EA\u652F\u6301 POST" }, { allow: "POST" });
          return;
        }
        const abort = createRequestAbort(req, res);
        try {
          const body = await readJsonBody(req);
          sendJson(res, 200, await cleanupFromUi(ctx, req.headers, body, {
            remoteAddress: req.socket?.remoteAddress,
            signal: abort.controller.signal
          }));
        } finally {
          abort.cleanup();
        }
        return;
      }
      if (sub === "/sessions/delete") {
        if (req.method !== "POST") {
          sendJson(res, 405, { ok: false, code: "method-not-allowed", error: "\u53EA\u652F\u6301 POST" }, { allow: "POST" });
          return;
        }
        const body = await readJsonBody(req);
        sendJson(res, 200, await deleteSessionFromUi(ctx, body));
        return;
      }
      sendJson(res, 404, { ok: false, code: "not-found", error: "\u672A\u627E\u5230\u8BE5\u63A5\u53E3" });
      return;
    }
    if (req.method === "GET") {
      sendJson(res, 200, await describeState(ctx, req.headers, req.socket?.remoteAddress));
      return;
    }
    if (req.method === "POST") {
      const body = await readJsonBody(req);
      sendJson(res, 200, await saveConfig(ctx, req.headers, body, { remoteAddress: req.socket?.remoteAddress }));
      return;
    }
    sendJson(res, 405, { ok: false, code: "method-not-allowed", error: "\u53EA\u652F\u6301 GET \u548C POST" }, { allow: "GET, POST" });
  } catch (error) {
    if (error instanceof AdminError) {
      const payload = { ok: false, code: error.code, error: error.message };
      if (error.partial === true) {
        payload.partial = true;
        payload.partialDetails = error.partialDetails;
      }
      const closeConnection = error.code === "body-too-large";
      if (closeConnection && typeof res.once === "function") {
        if (res.writableFinished === true) req.destroy?.();
        else res.once("finish", () => req.destroy?.());
      }
      sendJson(res, error.statusCode, payload, closeConnection ? { connection: "close" } : void 0);
      return;
    }
    if ((error instanceof PushStoreError || error instanceof PushSenderError) && typeof error.code === "string" && typeof error.statusCode === "number") {
      sendJson(res, error.statusCode, { ok: false, code: error.code, error: error.message });
      return;
    }
    ctx.logger?.warn?.("easydsh: \u914D\u7F6E\u63A5\u53E3\u5185\u90E8\u9519\u8BEF", error);
    sendJson(res, 500, { ok: false, code: "internal", error: "\u914D\u7F6E\u63A5\u53E3\u5185\u90E8\u9519\u8BEF" });
  }
}
function apply(ctx) {
  ctx.effect(() => ctx.webServer.register({
    kind: "exact",
    path: SW_PATH,
    auth: "anonymous",
    handler: (req, res) => handleServiceWorkerRequest(req, res)
  }), "easydsh: service worker");
  ctx.effect(() => ctx.webServer.register({
    kind: "prefix",
    path: API_PREFIX,
    auth: "required",
    handler: (req, res, peer) => handleApi(ctx, req, res, peer)
  }), "easydsh: admin api");
  ctx.effect(() => {
    const runtime = getPushRuntime(ctx);
    return () => {
      runtime.dispose();
      pushRuntimes.delete(ctx);
    };
  }, "easydsh: push runtime");
}
export {
  API_PREFIX,
  apply,
  cleanupFromUi,
  defaultUpdateState,
  getTokenState,
  handleApi,
  inject,
  isOwnerPeer,
  isPublicHostTrusted,
  isViaCloudflare,
  name,
  projectConfig,
  provisionFromUi,
  sanitizeUiConfig,
  saveConfig,
  updatePluginFromUi
};
