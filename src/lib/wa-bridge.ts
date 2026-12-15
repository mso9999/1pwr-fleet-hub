/** Shared POST to the CC WhatsApp bridge (`/broadcast`). The caller decides the jid and the text. */

export interface BridgePostResult {
  ok: boolean;
  error?: string;
}

export function waBridgeConfig(): { url: string; secret: string } | null {
  const url = (process.env.WA_BRIDGE_URL || "").replace(/\/$/, "");
  const secret = process.env.WA_BRIDGE_SECRET || "";
  return url && secret ? { url, secret } : null;
}

export async function postToBridge(cfg: { url: string; secret: string }, jid: string, text: string): Promise<BridgePostResult> {
  try {
    const res = await fetch(`${cfg.url}/broadcast`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Bridge-Secret": cfg.secret },
      body: JSON.stringify({ jid, text }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      const body = (await res.text().catch(() => "")).slice(0, 120);
      return { ok: false, error: `bridge ${res.status}: ${body}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
