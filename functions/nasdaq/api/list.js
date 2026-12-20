import { serve, jsonResponse, assetFallbackJson } from "../../_lib/common.js";
import { handleList } from "../../_lib/nasdaq.js";

// 실패 시 정적 data.json 의 quotes 로 목록을 대신 만든다
async function listFallback(context) {
  const d = await assetFallbackJson(context);
  if (!d || !d.quotes) return jsonResponse({ schema: 2, error: "목록을 불러오지 못했어요", items: [] });
  const url = new URL(context.request.url);
  const offset = Math.max(0, parseInt(url.searchParams.get("offset") || "0", 10) || 0);
  const limit = Math.max(1, Math.min(300, parseInt(url.searchParams.get("limit") || "100", 10) || 100));
  const keys = d.keys || Object.keys(d.quotes);
  const q = (url.searchParams.get("q") || "").trim().toLowerCase();
  let items = keys.map((k) => ({ ...d.quotes[k], key: k, name: (d.quotes[k] || {}).name || k }));
  if (q) items = items.filter((it) => String(it.key).toLowerCase().includes(q) || String(it.name || "").toLowerCase().includes(q));
  const total = items.length;
  return jsonResponse({
    schema: d.schema || 2, at: d.at || null, total, all: keys.length,
    offset, limit, sort: "mcap", dir: "desc", cat: "all", cats: [], chgs: [], techs: [], q,
    items: items.slice(offset, offset + limit),
  });
}

export async function onRequestGet(context) {
  try {
    const out = await handleList(context);
    if (out) return jsonResponse(out);
  } catch (e) {}
  return listFallback(context);
}
