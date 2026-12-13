import { fetchPack } from "./transport";

self.onmessage = async ({ data }: MessageEvent<string>) => {
  self.onmessage = null;
  self.postMessage(await fetchPack(data));
};
