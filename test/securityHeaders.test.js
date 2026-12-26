import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { handleApiRequest } from "../server/apiHandler.js";
import { handlePageRequest } from "../server/pageHandler.js";
import { setSecurityHeaders } from "../server/securityHeaders.js";

test("security headers cover pages, assets, API, preflights and denied requests", async t => {
  process.env.NODE_ENV = "production";
  process.env.CORS_ORIGIN = "https://app.example.org";
  const dir = await mkdtemp(join(tmpdir(), "leaders-headers-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "index.html"), "<!doctype html>");
  await writeFile(join(dir, "main.js"), "export default 1;");
  const server = http.createServer(async (req, res) => {
    if (!await handleApiRequest(req, res)) handlePageRequest(req, res, dir);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const base = "http://127.0.0.1:" + server.address().port;
  for (const [path, status, method = "GET"] of [
    ["/login", 200], ["/main.js", 200], ["/missing", 404],
    ["/api/health", 200], ["/api/profile", 204, "OPTIONS"], ["/api/profile", 403, "POST"],
  ]) {
    const response = await fetch(base + path, {
      method, headers: method === "OPTIONS" ? { Origin: process.env.CORS_ORIGIN } : {},
    });
    await response.text();
    assert.equal(response.status, status, path);
    const header = name => response.headers.get(name);
    assert.equal(header("X-Content-Type-Options"), "nosniff");
    assert.equal(header("X-Frame-Options"), "DENY");
    assert.equal(header("Strict-Transport-Security"), "max-age=31536000");
    assert.equal(header("Referrer-Policy"), "no-referrer");
    assert.match(header("Permissions-Policy"), /camera=\(\)/);
    const policy = header("Content-Security-Policy");
    assert.match(policy, /frame-ancestors 'none'/);
    assert.match(policy, /base-uri 'none'/);
    if (path.startsWith("/api/")) {
      assert.match(policy, /default-src 'none'/);
      assert.match(header("Cache-Control"), /no-store/);
    } else {
      assert.match(policy, /object-src 'none'/);
      assert.doesNotMatch(policy, /default-src|script-src|frame-src/);
    }
    if (method === "OPTIONS") assert.equal(header("Access-Control-Allow-Origin"), process.env.CORS_ORIGIN);
    if (path === "/main.js") assert.equal(header("Content-Type"), "text/javascript");
  }
});

test("development does not set persistent HTTPS policy", () => {
  process.env.NODE_ENV = "development";
  delete process.env.RENDER;
  const headers = new Map();
  setSecurityHeaders({ setHeader: (key, value) => headers.set(key, value) });
  assert.equal(headers.has("Strict-Transport-Security"), false);
});
