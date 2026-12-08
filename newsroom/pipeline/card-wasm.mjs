import { initWasm, Resvg } from "@resvg/resvg-wasm";
import wasm from "@resvg/resvg-wasm/index_bg.wasm";
import font from "./card-assets/inter-dispatch.bin";
import lockup from "./card-assets/lockup-white.bin";
import { renderDispatchCard } from "./card-template.mjs";

const ready = initWasm(wasm);

export async function rasterize(article, artwork) {
  await ready;
  return renderDispatchCard(article, { font, lockup, Resvg, artwork });
}
