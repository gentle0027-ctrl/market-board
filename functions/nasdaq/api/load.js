import { serve } from "../../_lib/common.js";
import { handleLoad } from "../../_lib/nasdaq.js";

export async function onRequestGet(context) {
  return serve(context, () => handleLoad());
}
