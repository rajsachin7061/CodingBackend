import { isIP } from "node:net";

// Only trust hops explicitly configured by the operator, counting from the right.
export function requestPeer(request) {
  const direct = request.socket?.remoteAddress || "unknown";
  const hops = Number(process.env.TRUSTED_PROXY_HOPS || process.env.RESET_TRUSTED_PROXY_HOPS || 0);
  const chain = String(request.headers?.["x-forwarded-for"] || "").split(",");
  const candidate = Number.isInteger(hops) && hops > 0 ? chain.at(-hops)?.trim() : "";
  const ip = candidate && isIP(candidate) ? candidate : direct;
  if (isIP(ip) !== 6) return ip;
  const normalized = new URL("http://[" + ip + "]/").hostname.slice(1, -1);
  const mapped = normalized.match(/^::ffff:([a-f0-9]+):([a-f0-9]+)$/);
  if (!mapped) return normalized;
  return mapped.slice(1).flatMap(hex => {
    const n = parseInt(hex, 16);
    return [n >> 8, n & 255];
  }).join(".");
}
