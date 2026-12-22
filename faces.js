/*
 * Finds faces in a photo, entirely in the browser. Model: YuNet (OpenCV Zoo),
 * run with ONNX Runtime Web. Both live in vendor/ and load on first use.
 */
(function () {
  'use strict';

  const SIZE = 640; // the model's fixed input size
  const MIN_SCORE = 0.6;
  const MAX_OVERLAP = 0.3;
  const PADDING = 0.15; // YuNet boxes are tight; include hair and chin
  const VENDOR = new URL('vendor/', document.currentScript.src).href;

  let session;
  function start() {
    session ||= (async () => {
      await new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = VENDOR + 'ort.wasm.min.js';
        script.onload = resolve;
        script.onerror = () => reject(new Error('Could not load the face detector'));
        document.head.append(script);
      });
      ort.env.wasm.wasmPaths = VENDOR;
      ort.env.wasm.numThreads = 1; // threads need headers GitHub Pages cannot send
      return ort.InferenceSession.create(VENDOR + 'face_detection_yunet_2023mar.onnx');
    })();
    session.catch(() => { session = null; }); // allow a retry
    return session;
  }

  function overlap(a, b) {
    const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
    const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
    if (w <= 0 || h <= 0) return 0;
    return w * h / (a.w * a.h + b.w * b.h - w * h);
  }

  // The model scores one candidate per cell, on grids of 8, 16 and 32 pixels.
  function decode(out) {
    const found = [];
    for (const stride of [8, 16, 32]) {
      const cls = out['cls_' + stride].data, obj = out['obj_' + stride].data, box = out['bbox_' + stride].data;
      const cols = SIZE / stride;
      for (let i = 0; i < cls.length; i++) {
        const score = Math.sqrt(Math.max(0, cls[i]) * Math.max(0, obj[i]));
        if (score < MIN_SCORE) continue;
        const w = Math.exp(box[i * 4 + 2]) * stride, h = Math.exp(box[i * 4 + 3]) * stride;
        found.push({
          score, w, h,
          x: (i % cols + box[i * 4]) * stride - w / 2,
          y: (Math.floor(i / cols) + box[i * 4 + 1]) * stride - h / 2,
        });
      }
    }
    found.sort((a, b) => b.score - a.score);
    const kept = [];
    for (const f of found) if (kept.every(k => overlap(k, f) < MAX_OVERLAP)) kept.push(f);
    return kept;
  }

  /** @returns {Promise<{x,y,w,h}[]>} face boxes as fractions of the photo's width and height */
  async function findFaces(blob) {
    const model = await start();
    const bitmap = await createImageBitmap(blob);
    const scale = SIZE / Math.max(bitmap.width, bitmap.height);
    const width = bitmap.width * scale, height = bitmap.height * scale;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = SIZE;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    context.imageSmoothingQuality = 'high';
    context.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();

    const { data } = context.getImageData(0, 0, SIZE, SIZE);
    const cells = SIZE * SIZE, input = new Float32Array(3 * cells); // planar BGR, 0-255
    for (let i = 0; i < cells; i++) {
      input[i] = data[i * 4 + 2];
      input[i + cells] = data[i * 4 + 1];
      input[i + 2 * cells] = data[i * 4];
    }
    const out = await model.run({ input: new ort.Tensor('float32', input, [1, 3, SIZE, SIZE]) });
    return decode(out).map(f => {
      const x0 = Math.max(0, f.x - f.w * PADDING), x1 = Math.min(width, f.x + f.w * (1 + PADDING));
      const y0 = Math.max(0, f.y - f.h * PADDING), y1 = Math.min(height, f.y + f.h * (1 + PADDING));
      return { x: x0 / width, y: y0 / height, w: (x1 - x0) / width, h: (y1 - y0) / height };
    });
  }

  window.findFaces = findFaces;
})();
