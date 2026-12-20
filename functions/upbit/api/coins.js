import { serve } from "../../_lib/common.js";
import { handleCoins } from "../../_lib/upbit.js";

export async function onRequestGet(context) {
  return serve(context, () => handleCoins(context));
}
