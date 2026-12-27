import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import dotenv from "dotenv";
import { validateEnvironment } from "../server/environment.js";

const production = {
  NODE_ENV: "production",
  CORS_ORIGIN: "https://app.example.org,https://www.example.org",
  RESET_OTP_SECRET: "a".repeat(64),
  MONGODB_URI: "mongodb+srv://db.example.org/app",
};

test("optional services can stay disabled and local development remains available", () => {
  validateEnvironment({});
  validateEnvironment(production);
  validateEnvironment({ ...production, MONGODB_URI: "mongodb://db.example.org/app?tls=true",
    ADMIN_USERNAME: "operator", ADMIN_PASSWORD: "long-example-for-testing",
    RAZORPAY_KEY_ID: "rzp_live_mock", RAZORPAY_KEY_SECRET: "payment-test-only",
    RAZORPAY_WEBHOOK_SECRET: "webhook-test-only" });
});

test("production and Render reject unsafe configuration without reporting values", () => {
  for (const [key, value] of [
    ["MONGODB_URI", "mongodb://db.example.org/app"],
    ["MONGODB_URI", "mongodb+srv://db.example.org/app?tls=false"],
    ["MONGODB_URI", "mongodb+srv://db.example.org/app?tlsInsecure=true"],
    ["RESET_OTP_SECRET", "short-private-value"],
    ["CORS_ORIGIN", "https://*.example.org"],
    ["CORS_ORIGIN", "http://app.example.org"],
    ["CORS_ORIGIN", "https://app.example.org/path"],
    ["TRUSTED_PROXY_HOPS", "-1"],
    ["AUTH_SESSION_TTL_DAYS", "9999"],
    ["GEMINI_API_URL", "https://api.example.org/?key=example"],
    ["PISTON_API_URL", "http://runner.example.org"],
    ["ADMIN_PASSWORD", "short"],
    ["RAZORPAY_KEY_ID", "rzp_test_mock"],
    ["EMAIL_UNSUBSCRIBE_SECRET", production.RESET_OTP_SECRET],
  ]) {
    for (const mode of [{}, { NODE_ENV: "development", RENDER: "true" }]) {
      assert.throws(() => validateEnvironment({ ...production, ...mode, [key]: value }),
        error => error.message.includes(key) && !error.message.includes(value), key);
    }
  }
});

test("managed credentials are independent of the Piston token format and restricted to the provider", () => {
  const settings = { ...production, COMPILER_PROVIDER: "onlinecompiler", ONLINECOMPILER_API_KEY: "mock-key.with.symbols" };
  validateEnvironment(settings);
  for (const [key, value] of [["COMPILER_PROVIDER", "unknown"], ["ONLINECOMPILER_API_URL", "https://other.invalid"],
    ["ONLINECOMPILER_PER_MINUTE", "0"], ["ONLINECOMPILER_PER_MONTH", "-1"], ["COMPILER_MAX_CONCURRENT", "NaN"]]) {
    assert.throws(() => validateEnvironment({ ...settings, [key]: value }), new RegExp(key));
  }
});

test("Render reports the admin password minimum without revealing credentials", () => {
  const settings = { ...production, RENDER: "true", ADMIN_USERNAME: "operator" };
  const short = "x".repeat(15);
  assert.throws(() => validateEnvironment({ ...settings, ADMIN_PASSWORD: short }),
    error => error.message.includes("at least 16 characters") && !error.message.includes(short));
  validateEnvironment({ ...settings, ADMIN_PASSWORD: "x".repeat(16) });
});

test("startup stops before listening and does not load a private dotenv file in production", () => {
  const { status, stdout, stderr } = spawnSync(process.execPath, ["server.js"], {
    cwd: new URL("../", import.meta.url), encoding: "utf8", timeout: 8000,
    env: { NODE_ENV: "production", RESET_OTP_SECRET: "private-canary" },
  });
  assert.equal(status, 1);
  assert.match(stderr, /Invalid environment settings/);
  assert.match(stderr, /MONGODB_URI/);
  assert.doesNotMatch(stdout + stderr, /private-canary|Online Quiz running/);
});

test("tracked template leaves private settings blank", () => {
  const template = dotenv.parse(readFileSync(new URL("../.env.example", import.meta.url)));
  for (const [key, value] of Object.entries(template)) {
    if (/(?:PASSWORD|TOKEN|SECRET|KEY|KEY_ID|MONGODB_URI)$/.test(key)) {
      assert.ok(value === "", key);
    }
  }
});
