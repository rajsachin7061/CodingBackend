/* eslint-env node */
import { setSecurityHeaders } from "./securityHeaders.js";
import fs from "node:fs";
import path from "node:path";

export const pageUrls = [
  "/",
  "/login",
  "/register",
  "/reset-password",
  "/quiz",
  "/profile",
  "/profile/edit",
  "/profile/public",
  "/profile/certificate",
  "/profile/resume",
  "/logout",
  "/admin",
  "/admin/premium",
  "/premium",
  "/premium/dashboard",
  "/premium/library",
  "/premium/interview",
  "/premium/roadmaps",
  "/practice",
  "/dsa-problem-sheet",
];

const quizCategoryUrlPattern = /^\/quiz\/(java|c-plus-plus|html|css|javascript)$/;
const practicePathUrlPattern = /^\/practice\/[^/]+(?:\/modules\/[^/]+)?\/?$/;
const problemDetailUrlPattern = /^\/(?:problem|practice-question)\/[^/]+\/?$/;

const contentTypes = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon",
  ".txt": "text/plain",
  ".xml": "application/xml",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".html": "text/html",
  ".js": "text/javascript",
  ".json": "application/json",
  ".svg": "image/svg+xml",
};

const sendFile = (response, filePath) => {
  const extension = path.extname(filePath).toLowerCase();
  const contentType = contentTypes[extension] || "application/octet-stream";

  fs.createReadStream(filePath)
    .on("open", () => {
      response.writeHead(200, { "Content-Type": contentType });
    })
    .on("error", () => {
      response.writeHead(404, { "Content-Type": "text/plain" });
      response.end("File not found");
    })
    .pipe(response);
};

export const handlePageRequest = (request, response, distPath) => {
  setSecurityHeaders(response);
  const url = new URL(request.url, "http://localhost");
  const safePath = path.normalize(decodeURIComponent(url.pathname)).replace(/^[/\\]+/, "");
  const assetPath = path.join(distPath, safePath);
  const indexPath = path.join(distPath, "index.html");

  if (safePath.startsWith("..")) {
    response.writeHead(400, { "Content-Type": "text/plain" });
    response.end("Bad request");
    return;
  }

  if (fs.existsSync(assetPath) && fs.statSync(assetPath).isFile()) {
    sendFile(response, assetPath);
    return;
  }

  if (
    (
      pageUrls.includes(url.pathname) ||
      /^\/u\/[a-z0-9_-]+\/?$/i.test(url.pathname) ||
      quizCategoryUrlPattern.test(url.pathname) ||
      /^\/(?:assessment|certificate)\/[a-f0-9-]+$/.test(url.pathname) ||
      practicePathUrlPattern.test(url.pathname) ||
      problemDetailUrlPattern.test(url.pathname)
    ) &&
    fs.existsSync(indexPath)
  ) {
    sendFile(response, indexPath);
    return;
  }

  response.writeHead(404, { "Content-Type": "text/plain" });
  response.end("Page not found");
};
