// Validate before listening. Configuration errors must never contain values.
export const isProduction = (env = process.env) =>
  env.NODE_ENV === "production" || Boolean(env.RENDER);

function secureUrl(value, originOnly = false) {
  const url = URL.parse(value);
  return url?.protocol === "https:" && !url.username && !url.password &&
    !url.search && !url.hash && !url.hostname.includes("*") &&
    !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
    (!originOnly || value === url.origin);
}

export const managedCompilerUrl = "https://api.onlinecompiler.io/api/v2/piston";
export const compilerProvider = env => (env.COMPILER_PROVIDER ??
  (env.PISTON_API_URL || env.PISTON_API_TOKEN ? "piston" : "onlinecompiler")).trim().toLowerCase();

export function validateEnvironment(env = process.env) {
  const errors = new Set();
  const read = key => env[key]?.trim() || "";
  const check = (key, valid) => { if (!valid) errors.add(key); };
  const group = keys => {
    if (keys.some(key => read(key))) {
      for (const key of keys) check(key, read(key));
    }
  };
  const integer = (key, min, max) => {
    if (read(key)) check(key, /^\d+$/.test(read(key)) &&
      Number(read(key)) >= min && Number(read(key)) <= max);
  };
  check("NODE_ENV", [undefined, "development", "test", "production"].includes(env.NODE_ENV));
  if (isProduction(env)) {
    const mongo = read("MONGODB_URI");
    const options = new URLSearchParams(mongo.split("?")[1]);
    let tls = /^mongodb\+srv:/i.test(mongo);
    let unsafe = false;
    for (const [name, value] of options) {
      if (/^(tls|ssl)$/i.test(name)) {
        if (value === "true") tls = true;
        else unsafe = true;
      }
      if (/^tls(Insecure|AllowInvalidCertificates|AllowInvalidHostnames)$/i.test(name) &&
          value !== "false") unsafe = true;
    }
    check("MONGODB_URI", /^mongodb(?:\+srv)?:\/\/[^\s<>]+$/i.test(mongo) && tls && !unsafe);
    check("CORS_ORIGIN", read("CORS_ORIGIN").split(",").every(s => secureUrl(s.trim(), true)));
    integer("PORT", 1, 65535);
    integer("AUTH_SESSION_TTL_DAYS", 1, 365);
    integer("TRUSTED_PROXY_HOPS", 0, 32);
    if (!read("TRUSTED_PROXY_HOPS")) integer("RESET_TRUSTED_PROXY_HOPS", 0, 32);
    integer("AI_DAILY_REQUEST_LIMIT", 1, 1000);
    integer("AI_PREMIUM_DAILY_REQUEST_LIMIT", 1, 1000);

    const username = read("ADMIN_USERNAME") || read("PREMIUM_ADMIN_USERNAME");
    const password = read("ADMIN_PASSWORD") || read("PREMIUM_ADMIN_PASSWORD");
    if (username || password) {
      check("ADMIN_USERNAME", username);
      check("ADMIN_PASSWORD", password.length >= 16 && password !== username);
    }
    group(["RAZORPAY_KEY_ID", "RAZORPAY_KEY_SECRET", "RAZORPAY_WEBHOOK_SECRET"]);
    if (read("RAZORPAY_KEY_ID")) check("RAZORPAY_KEY_ID", /^rzp_live_[A-Za-z0-9]+$/.test(read("RAZORPAY_KEY_ID")));
    const provider = compilerProvider(env);
    check("COMPILER_PROVIDER", ["onlinecompiler", "piston"].includes(provider));
    integer("COMPILER_MAX_CONCURRENT", 1, 1000);
    if (provider === "onlinecompiler") {
      integer("ONLINECOMPILER_PER_MINUTE", 1, 10000);
      integer("ONLINECOMPILER_PER_MONTH", 1, 1000000000);
      if (read("ONLINECOMPILER_API_URL")) check("ONLINECOMPILER_API_URL",
        read("ONLINECOMPILER_API_URL").replace(/\/+$/, "") === managedCompilerUrl);
      if (read("ONLINECOMPILER_API_KEY")) check("ONLINECOMPILER_API_KEY", /^[!-~]+$/.test(read("ONLINECOMPILER_API_KEY")));
    } else {
      group(["PISTON_API_URL", "PISTON_API_TOKEN"]);
      if (read("PISTON_API_URL")) check("PISTON_API_URL", secureUrl(read("PISTON_API_URL")));
      if (read("PISTON_API_TOKEN")) check("PISTON_API_TOKEN", /^[a-f0-9]{64}$/i.test(read("PISTON_API_TOKEN")));
    }
    for (const key of ["GEMINI_API_URL", "DAILY_EMAIL_PUBLIC_URL"]) {
      if (read(key)) check(key, secureUrl(read(key)));
    }
    if (read("DAILY_CHALLENGE_APP_URL")) check("DAILY_CHALLENGE_APP_URL", secureUrl(read("DAILY_CHALLENGE_APP_URL"), true));
    if (env.DAILY_EMAIL_ENABLED === "true") {
      for (const key of ["RESEND_API_KEY", "EMAIL_FROM", "RESEND_TEMPLATE_ID",
        "DAILY_EMAIL_PUBLIC_URL", "EMAIL_UNSUBSCRIBE_SECRET"]) check(key, read(key));
    }
    check("RESET_OTP_SECRET", read("RESET_OTP_SECRET").length >= 32);
    if (read("EMAIL_UNSUBSCRIBE_SECRET")) {
      check("EMAIL_UNSUBSCRIBE_SECRET", read("EMAIL_UNSUBSCRIBE_SECRET").length >= 32);
    }
    const seen = new Set();
    for (const key of ["RESET_OTP_SECRET", "EMAIL_UNSUBSCRIBE_SECRET", "RESEND_API_KEY",
      "RESEND_WEBHOOK_SECRET", "RAZORPAY_KEY_SECRET", "RAZORPAY_WEBHOOK_SECRET",
      "ADMIN_PASSWORD", "PREMIUM_ADMIN_PASSWORD", "PISTON_API_TOKEN",
      "ONLINECOMPILER_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "AI_API_KEY"]) {
      const value = read(key);
      if (!value) continue;
      check(key, !seen.has(value) && !/^(?:replace[-_ ]|your[-_ ]|change[-_ ]?me|<)/i.test(value));
      seen.add(value);
    }
  }
  if (errors.size) {
    const hint = errors.has("ADMIN_PASSWORD") || errors.has("PREMIUM_ADMIN_PASSWORD")
      ? " Set a unique admin password of at least 16 characters, different from the username and other secrets. On Render, update the service environment and redeploy."
      : "";
    throw new Error("Invalid environment settings — " + [...errors].join(", ") + hint);
  }
}
