import { serve } from "../../_lib/common.js";
import { handleRefresh } from "../../_lib/binance.js";

export async function onRequestGet(context) {
  return serve(context, () => handleRefresh(context));
}
export async function onRequestPost(context) {
  return serve(context, () => handleRefresh(context));
}
