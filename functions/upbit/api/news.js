import { jsonResponse } from "../../_lib/common.js";
import { handleNews } from "../../_lib/upbit.js";

export async function onRequestGet(context) {
  try {
    return jsonResponse(await handleNews(context));
  } catch (e) {
    return jsonResponse({ schema: 1, items: [], error: "뉴스를 불러오지 못했어요" });
  }
}
