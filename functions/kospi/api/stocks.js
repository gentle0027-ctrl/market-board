import { serve } from "../../_lib/common.js";
import { handleStocks } from "../../_lib/kospi.js";

export async function onRequestGet(context) {
  return serve(context, () => handleStocks(context));
}
