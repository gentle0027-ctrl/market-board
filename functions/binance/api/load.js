import { serve } from "../../_lib/common.js";
import { handleLoad } from "../../_lib/binance.js";

export async function onRequestGet(context) {
  return serve(context, () => handleLoad());
}
