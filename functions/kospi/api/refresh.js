import { serve } from "../../_lib/common.js";
import { handlePrices } from "../../_lib/kospi.js";

export async function onRequestGet(context) {
  return serve(context, () => handlePrices(context, true));
}
export async function onRequestPost(context) {
  return serve(context, () => handlePrices(context, true));
}
