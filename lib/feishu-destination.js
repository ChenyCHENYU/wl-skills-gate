import { createHash } from "node:crypto";

export function feishuDestination(value) {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.origin !== "https://open.feishu.cn" || url.search || url.hash || url.username || url.password ||
      !/^\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9-]+$/.test(url.pathname)) return null;
    return { url: url.href, fingerprint: createHash("sha256").update("wl-feishu-destination-v1\0" + url.href).digest("hex") };
  } catch { return null; }
}
