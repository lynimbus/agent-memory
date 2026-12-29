/**
 * Zero-dependency deterministic regex secret redaction engine.
 * Replaces matched credentials inline with `<redacted type="<id>"/>` placeholders
 * using bounded, linear-time regular expressions.
 */

export const DEFAULT_AUTO_REDACT_CONFIG = Object.freeze({
  enabled: true,
  includeGeneric: false,
  disabledPatterns: Object.freeze([]),
  customPatterns: Object.freeze([]),
});

const ALLOWED_CUSTOM_FLAGS = new Set(["i", "m", "s", "u", "v"]);

function makePlaceholder(id) {
  return `<redacted type="${id}"/>`;
}

function sanitizePatternId(rawId, fallback = "custom") {
  const s = typeof rawId === "string" ? rawId.trim() : "";
  if (!s) return fallback;
  const cleaned = s.replace(/[^A-Za-z0-9_.-]+/g, "_").replace(/^_+|_+$/g, "");
  return cleaned ? cleaned.slice(0, 64) : fallback;
}

function replaceWholeMatch(id) {
  const placeholder = makePlaceholder(id);
  return () => placeholder;
}

function replaceGroup2PreservePrefix(id) {
  const placeholder = makePlaceholder(id);
  return (_match, prefix, _secret, suffix = "") => `${prefix}${placeholder}${suffix}`;
}

/**
 * High-precision built-in vendor secret patterns enabled by default.
 * Ordered so more specific prefixes (e.g. PEM blocks, sk-ant-) match before broader ones.
 */
export const BUILTIN_VENDOR_PATTERNS = Object.freeze([
  {
    id: "pem_private_key",
    regex: /-----BEGIN (?:[A-Z0-9 ]{1,32} )?PRIVATE KEY-----[\s\S]{1,16384}?-----END (?:[A-Z0-9 ]{1,32} )?PRIVATE KEY-----/g,
    replace: replaceWholeMatch("pem_private_key"),
  },
  {
    id: "aws_access_key",
    regex: /\b(?:AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16}\b/g,
    replace: replaceWholeMatch("aws_access_key"),
  },
  {
    id: "aws_secret_key",
    regex: /(\b(?:aws_secret_access_key|aws_secret_key)[ \t]*[:=][ \t]*["']?)([A-Za-z0-9/+=]{40})(["']?)/gi,
    replace: replaceGroup2PreservePrefix("aws_secret_key"),
  },
  {
    id: "github_fine_grained_pat",
    regex: /\bgithub_pat_[A-Za-z0-9_]{22,255}\b/g,
    replace: replaceWholeMatch("github_fine_grained_pat"),
  },
  {
    id: "github_pat",
    regex: /\bgh[pousr]_[A-Za-z0-9]{36,255}\b/g,
    replace: replaceWholeMatch("github_pat"),
  },
  {
    id: "anthropic_api_key",
    regex: /\bsk-ant-(?:api\d{2}|admin\d{2})-[A-Za-z0-9_-]{20,200}(?![A-Za-z0-9_-])/g,
    replace: replaceWholeMatch("anthropic_api_key"),
  },
  {
    id: "openai_api_key",
    regex: /\bsk-(?:(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,200}|[A-Za-z0-9]{20,200})(?![A-Za-z0-9_-])/g,
    replace: replaceWholeMatch("openai_api_key"),
  },
  {
    id: "stripe_secret_key",
    regex: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,128}\b/g,
    replace: replaceWholeMatch("stripe_secret_key"),
  },
  {
    id: "stripe_webhook_secret",
    regex: /\bwhsec_[A-Za-z0-9]{24,128}\b/g,
    replace: replaceWholeMatch("stripe_webhook_secret"),
  },
  {
    id: "slack_webhook",
    regex: /https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]{8,16}\/B[A-Z0-9]{8,16}\/[A-Za-z0-9]{20,64}/g,
    replace: replaceWholeMatch("slack_webhook"),
  },
  {
    id: "slack_token",
    regex: /\bxox(?:b|p|a|r|s|e)-[0-9A-Za-z-]{10,200}(?![0-9A-Za-z-])/g,
    replace: replaceWholeMatch("slack_token"),
  },
  {
    id: "discord_webhook",
    regex: /https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/[0-9]{16,22}\/[A-Za-z0-9_-]{40,128}/g,
    replace: replaceWholeMatch("discord_webhook"),
  },
  {
    id: "discord_bot_token",
    regex: /\b[MNO][A-Za-z0-9_-]{23,28}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,64}(?![A-Za-z0-9_-])/g,
    replace: replaceWholeMatch("discord_bot_token"),
  },
  {
    id: "jwt",
    regex: /\beyJ[A-Za-z0-9_-]{10,512}\.eyJ[A-Za-z0-9_-]{10,2048}\.[A-Za-z0-9_-]{16,512}(?![A-Za-z0-9_-])/g,
    replace: replaceWholeMatch("jwt"),
  },
  {
    id: "google_api_key",
    regex: /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g,
    replace: replaceWholeMatch("google_api_key"),
  },
  {
    id: "npm_token",
    regex: /\bnpm_[A-Za-z0-9]{36}\b/g,
    replace: replaceWholeMatch("npm_token"),
  },
  {
    id: "pypi_token",
    regex: /\bpypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{50,200}(?![A-Za-z0-9_-])/g,
    replace: replaceWholeMatch("pypi_token"),
  },
  {
    id: "sendgrid_api_key",
    regex: /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g,
    replace: replaceWholeMatch("sendgrid_api_key"),
  },
  {
    id: "huggingface_token",
    regex: /\bhf_[A-Za-z0-9]{30,64}\b/g,
    replace: replaceWholeMatch("huggingface_token"),
  },
  {
    id: "gitlab_pat",
    regex: /\bglpat-[A-Za-z0-9_-]{20,64}(?![A-Za-z0-9_-])/g,
    replace: replaceWholeMatch("gitlab_pat"),
  },
  {
    id: "url_credentials",
    regex: /(\b(?:https?|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps|ftp|ftps|sftp|ldap|ldaps|smtp|smtps|ssh):\/\/)([^/\s:@<>]{1,128}:[^/\s@<>]{1,256})(@)/gi,
    replace: replaceGroup2PreservePrefix("url_credentials"),
  },
]);

/**
 * Opt-in generic secret patterns (enabled only when `includeGeneric: true`).
 */
export const BUILTIN_GENERIC_PATTERNS = Object.freeze([
  {
    id: "bearer",
    regex: /(\bBearer[ \t]+)([A-Za-z0-9._~+/=-]{16,512})/g,
    replace: replaceGroup2PreservePrefix("bearer"),
  },
  {
    id: "basic_auth",
    regex: /(\bBasic[ \t]+)([A-Za-z0-9+/]{12,512}={0,2})/g,
    replace: replaceGroup2PreservePrefix("basic_auth"),
  },
  {
    id: "password",
    regex: /(\b(?:password|passwd|pwd|db_password|db_pass)[ \t]*[:=][ \t]*["']?)([^\s"'`,;)}\]<>]{6,256})(["']?)/gi,
    replace: replaceGroup2PreservePrefix("password"),
  },
  {
    id: "token",
    regex: /(\b(?:api[_-]?key|api[_-]?token|access[_-]?token|auth[_-]?token|refresh[_-]?token|secret[_-]?key|client[_-]?secret|private[_-]?token)[ \t]*[:=][ \t]*["']?)([A-Za-z0-9._~+/=-]{12,256})(["']?)/gi,
    replace: replaceGroup2PreservePrefix("token"),
  },
]);

function normalizeFlags(rawFlags, keyPath, warnings) {
  if (rawFlags === undefined || rawFlags === null || rawFlags === "") return "g";
  if (typeof rawFlags !== "string") {
    warnings?.push({
      code: "invalid_redact_pattern",
      key: keyPath,
      message: `Invalid ${keyPath}: flags must be a string`,
    });
    return null;
  }
  const seen = new Set(["g"]);
  for (const ch of rawFlags) {
    if (ch === "g") continue;
    if (!ALLOWED_CUSTOM_FLAGS.has(ch)) {
      warnings?.push({
        code: "invalid_redact_pattern",
        key: keyPath,
        message: `Invalid ${keyPath}: unsupported regex flag '${ch}'`,
      });
      return null;
    }
    seen.add(ch);
  }
  return [...seen].join("");
}

function parseCustomPatternEntry(entry, index, warnings) {
  const keyPath = `privacy.autoRedact.customPatterns[${index}]`;
  let id = `custom_${index + 1}`;
  let pattern = "";
  let rawFlags = "";

  if (typeof entry === "string") {
    pattern = entry;
  } else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
    id = sanitizePatternId(entry.id ?? entry.name, id);
    if (typeof entry.pattern !== "string") {
      warnings?.push({
        code: "invalid_redact_pattern",
        key: keyPath,
        message: `Invalid ${keyPath}: 'pattern' must be a non-empty regex string`,
      });
      return null;
    }
    pattern = entry.pattern;
    rawFlags = entry.flags ?? "";
  } else {
    warnings?.push({
      code: "invalid_redact_pattern",
      key: keyPath,
      message: `Invalid ${keyPath}: expected a regex string or { id, pattern, flags? } object`,
    });
    return null;
  }

  if (!pattern || !pattern.trim()) {
    warnings?.push({
      code: "invalid_redact_pattern",
      key: keyPath,
      message: `Invalid ${keyPath}: regex pattern must be non-empty`,
    });
    return null;
  }

  const flags = normalizeFlags(rawFlags, keyPath, warnings);
  if (!flags) return null;

  let compiled;
  try {
    compiled = new RegExp(pattern, flags);
  } catch (err) {
    warnings?.push({
      code: "invalid_redact_pattern",
      key: keyPath,
      message: `Invalid ${keyPath}: failed to compile regex (${err?.message || err})`,
    });
    return null;
  }

  // Reject patterns that match the empty string (e.g. "", "a*", "^") to prevent corrupting output.
  compiled.lastIndex = 0;
  if (compiled.test("")) {
    warnings?.push({
      code: "invalid_redact_pattern",
      key: keyPath,
      message: `Invalid ${keyPath}: regex pattern must not match empty strings`,
    });
    return null;
  }

  return {
    id,
    pattern,
    flags: flags.replace(/g/g, ""),
  };
}

/**
 * Normalize and validate `privacy.autoRedact` configuration.
 * Invalid `customPatterns` entries are skipped and reported to `warnings` if provided.
 */
export function normalizeAutoRedactConfig(raw, warnings = null) {
  if (raw === false) {
    return {
      enabled: false,
      includeGeneric: false,
      disabledPatterns: [],
      customPatterns: [],
    };
  }
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const enabled = src.enabled !== false;
  const includeGeneric = src.includeGeneric === true;

  const disabledPatterns = [];
  const seenDisabled = new Set();
  if (Array.isArray(src.disabledPatterns)) {
    for (const item of src.disabledPatterns) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim();
      if (!trimmed || seenDisabled.has(trimmed)) continue;
      seenDisabled.add(trimmed);
      disabledPatterns.push(trimmed);
    }
  }

  const customPatterns = [];
  if (Array.isArray(src.customPatterns)) {
    for (let i = 0; i < src.customPatterns.length; i += 1) {
      const parsed = parseCustomPatternEntry(src.customPatterns[i], i, warnings);
      if (parsed) customPatterns.push(parsed);
    }
  } else if (src.customPatterns !== undefined && src.customPatterns !== null) {
    warnings?.push({
      code: "invalid_redact_pattern",
      key: "privacy.autoRedact.customPatterns",
      message: "Invalid privacy.autoRedact.customPatterns: expected an array",
    });
  }

  return {
    enabled,
    includeGeneric,
    disabledPatterns,
    customPatterns,
  };
}

function buildCompiledRedactor(normalized) {
  if (!normalized.enabled) {
    return {
      enabled: false,
      redact(text) {
        return String(text ?? "");
      },
    };
  }

  const disabled = new Set(normalized.disabledPatterns);
  const rules = [];

  for (const rule of BUILTIN_VENDOR_PATTERNS) {
    if (!disabled.has(rule.id)) {
      rules.push(rule);
    }
  }

  if (normalized.includeGeneric) {
    for (const rule of BUILTIN_GENERIC_PATTERNS) {
      if (!disabled.has(rule.id)) {
        rules.push(rule);
      }
    }
  }

  for (const custom of normalized.customPatterns) {
    if (disabled.has(custom.id)) continue;
    const flags = custom.flags.includes("g") ? custom.flags : `g${custom.flags}`;
    let regex;
    try {
      regex = new RegExp(custom.pattern, flags);
    } catch {
      continue;
    }
    rules.push({
      id: custom.id,
      regex,
      replace: replaceWholeMatch(custom.id),
    });
  }

  return {
    enabled: true,
    rules,
    redact(raw) {
      let text = String(raw ?? "");
      if (!text) return "";
      for (const rule of rules) {
        rule.regex.lastIndex = 0;
        text = text.replace(rule.regex, rule.replace);
      }
      return text;
    },
  };
}

const DEFAULT_REDACTOR = buildCompiledRedactor(normalizeAutoRedactConfig(DEFAULT_AUTO_REDACT_CONFIG));
const REDACTOR_CACHE = new WeakMap();

/**
 * Compile (or retrieve cached) deterministic redactor for an `autoRedact` config object.
 */
export function compileRedactor(autoRedact) {
  if (autoRedact === undefined || autoRedact === null) {
    return DEFAULT_REDACTOR;
  }
  if (autoRedact === false) {
    return { enabled: false, redact: (text) => String(text ?? "") };
  }
  if (typeof autoRedact === "object") {
    const cached = REDACTOR_CACHE.get(autoRedact);
    if (cached) return cached;
    const compiled = buildCompiledRedactor(normalizeAutoRedactConfig(autoRedact));
    REDACTOR_CACHE.set(autoRedact, compiled);
    return compiled;
  }
  return DEFAULT_REDACTOR;
}

/**
 * Redact detected secrets inline with `<redacted type="<id>"/>` placeholders.
 * Defaults to `DEFAULT_AUTO_REDACT_CONFIG` when `autoRedact` is omitted.
 */
export function redactSecrets(raw, autoRedact = undefined) {
  const text = String(raw ?? "");
  if (!text) return "";
  return compileRedactor(autoRedact).redact(text);
}
