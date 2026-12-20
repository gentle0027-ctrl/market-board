import { serve } from "../../_lib/common.js";
import { handleRefresh } from "../../_lib/nasdaq.js";

export async function onRequestGet(context) {
  return serve(context, () => handleRefresh());
}
export async function onRequestPost(context) {
  return serve(context, () => handleRefresh());
}
