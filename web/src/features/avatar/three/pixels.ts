// Turning a frame read back from WebGL into ImageData pixels (pure, no DOM).

/**
 * Shrinks a square picture read with gl.readPixels (rpx × rpx, rows bottom-up, premultiplied RGBA) by the whole
 * factor ss with a box filter, into top-down straight-alpha RGBA as ImageData wants.
 */
export function shrinkFrame(src: Uint8Array, rpx: number, ss: number): Uint8ClampedArray<ArrayBuffer> {
  const px = Math.floor(rpx / ss), out = new Uint8ClampedArray(px * px * 4), n = ss * ss;
  for (let y = 0; y < px; y++) {
    for (let x = 0; x < px; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < ss; sy++) {
        let i = ((y * ss + sy) * rpx + x * ss) * 4;
        for (let sx = 0; sx < ss; sx++, i += 4) {
          r += src[i];
          g += src[i + 1];
          b += src[i + 2];
          a += src[i + 3];
        }
      }
      const o = ((px - 1 - y) * px + x) * 4;
      if (a > 0) {
        const k = 255 / a; // back from premultiplied
        out[o] = r * k;
        out[o + 1] = g * k;
        out[o + 2] = b * k;
        out[o + 3] = a / n;
      }
    }
  }
  return out;
}
