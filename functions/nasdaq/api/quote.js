import { serve, jsonResponse, assetFallbackJson } from "../../_lib/common.js";
import { handleQuote } from "../../_lib/nasdaq.js";

async function quoteFallback(context) {
  const d = await assetFallbackJson(context);
  if (!d || !d.quotes) return jsonResponse({ schema: 2, quotes: {}, error: "종목을 찾지 못했어요" });
  const raw = new URL(context.request.url).searchParams.get("q") || "";
  const syms = raw.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean).slice(0, 12);
  const quotes = {};
  for (const s of syms) if (d.quotes[s]) quotes[s] = d.quotes[s];
  return jsonResponse({ schema: d.schema || 2, at: d.at || null, quotes });
}

export async function onRequestGet(context) {
  try {
    const out = await handleQuote(context);
    if (out && out.quotes && Object.keys(out.quotes).length) return jsonResponse(out);
    if (out && out.error && rawEmpty(context)) return jsonResponse(out);
  } catch (e) {}
  return quoteFallback(context);
}

function rawEmpty(context) {
  return !(new URL(context.request.url).searchParams.get("q") || "").trim();
}
