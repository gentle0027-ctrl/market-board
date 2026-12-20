import { jsonResponse } from "../../_lib/common.js";
import { handleHealth } from "../../_lib/binance.js";

export async function onRequestGet() {
  try { return jsonResponse(await handleHealth()); }
  catch (e) { return jsonResponse({ ok: false, error: String(e && e.message || e).slice(0, 120) }, 500); }
}
