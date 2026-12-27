import {parentPort} from 'node:worker_threads';
import {getImageDimensions} from '@earendil-works/pi-tui';
import photon from '@silvia-odwyer/photon-node';
import type {Image} from './attachments.js';

function decode({data, mimeType}: Image, limit: number) {
  const size = getImageDimensions(data, mimeType);
  if (!size || !size.widthPx || !size.heightPx || size.widthPx * size.heightPx > 24_000_000) return;
  const original = photon.PhotonImage.new_from_byteslice(Buffer.from(data, 'base64'));
  let scaled = original;
  try {
    const width = original.get_width(),
      height = original.get_height();
    const ratio = Math.min(1, limit / Math.max(width, height));
    if (ratio < 1) {
      scaled = photon.resize(
        original,
        Math.max(1, Math.round(width * ratio)),
        Math.max(1, Math.round(height * ratio)),
        photon.SamplingFilter.Triangle,
      );
    }
    return {
      width: scaled.get_width(),
      height: scaled.get_height(),
      png: Buffer.from(scaled.get_bytes()).toString('base64'),
    };
  } finally {
    if (scaled !== original) scaled.free();
    original.free();
  }
}

parentPort?.on('message', ({image, large}: {image: Image; large: boolean}) => {
  try {
    parentPort?.postMessage(decode(image, large ? 1280 : 448) ?? null);
  } catch {
    parentPort?.postMessage(null);
  }
});
