import { parentPort, workerData } from "node:worker_threads";
import { PNG } from "pngjs";
import pixelmatch from "pixelmatch";

interface WorkerInput {
  beforePng: Uint8Array;
  afterPng: Uint8Array;
}

const input = workerData as WorkerInput;
const imgA = PNG.sync.read(Buffer.from(input.beforePng));
const imgB = PNG.sync.read(Buffer.from(input.afterPng));

const width = Math.min(imgA.width, imgB.width);
const height = Math.min(imgA.height, imgB.height);

if (width === 0 || height === 0) {
  parentPort?.postMessage({ pixelDiffRatio: 0, diffPixels: 0, width: 0, height: 0, diffPng: null });
} else {
  const cropA = cropRgba(imgA, width, height);
  const cropB = cropRgba(imgB, width, height);
  const diffPngObj = new PNG({ width, height });
  const diffPixels = pixelmatch(cropA, cropB, diffPngObj.data, width, height, {
    threshold: 0.12,
    includeAA: true,
  });
  const diffBuf = PNG.sync.write(diffPngObj);
  parentPort?.postMessage({
    pixelDiffRatio: diffPixels / (width * height),
    diffPixels,
    width,
    height,
    diffPng: diffBuf,
  });
}

function cropRgba(img: PNG, w: number, h: number): Uint8Array {
  if (img.width === w && img.height === h) return img.data;
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const srcStart = y * img.width * 4;
    const dstStart = y * w * 4;
    out.set(img.data.subarray(srcStart, srcStart + w * 4), dstStart);
  }
  return out;
}
