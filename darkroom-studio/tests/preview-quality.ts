import { ImageEngine } from '../src/lib/imageEngine';
import { createDefaultEditState } from '../src/defaults';
import type { ExportSettings } from '../src/types';

const checks: { name: string; passed: boolean; detail?: unknown }[] = [];
const check = (name: string, passed: boolean, detail?: unknown) => {
  checks.push({ name, passed, detail });
  const item = document.createElement('li');
  item.className = passed ? 'pass' : 'fail';
  item.textContent = `${passed ? 'PASS' : 'FAIL'} ${name}${detail === undefined ? '' : `: ${JSON.stringify(detail)}`}`;
  document.querySelector('#results')!.append(item);
  if (!passed) throw new Error(name);
};
const toBlob = (canvas: HTMLCanvasElement) => new Promise<Blob>((resolve, reject) =>
  canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('PNG encoding failed')), 'image/png'));
const pixels = (canvas: HTMLCanvasElement) => {
  const copy = document.createElement('canvas'); copy.width = canvas.width; copy.height = canvas.height;
  const context = copy.getContext('2d')!; context.drawImage(canvas, 0, 0);
  return context.getImageData(0, 0, copy.width, copy.height).data;
};
const distribution = (canvas: HTMLCanvasElement) => {
  const data = pixels(canvas); let sum = 0, squares = 0, count = 0;
  for (let y = Math.floor(canvas.height * 0.25); y < canvas.height * 0.75; y++) {
    for (let x = Math.floor(canvas.width * 0.25); x < canvas.width * 0.75; x++) {
      const index = (y * canvas.width + x) * 4;
      if (data[index + 3] !== 255) continue;
      sum += data[index]; squares += data[index] ** 2; count++;
    }
  }
  return { mean: sum / count, deviation: Math.sqrt(Math.max(0, squares / count - (sum / count) ** 2)), count };
};
const checker = (width: number, height: number) => {
  const source = document.createElement('canvas'); source.width = width; source.height = height;
  const context = source.getContext('2d')!; const data = context.createImageData(width, height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const index = (y * width + x) * 4;
    data.data[index] = data.data[index + 1] = data.data[index + 2] = (x + y) % 2 ? 255 : 0;
    data.data[index + 3] = 255;
  }
  context.putImageData(data, 0, 0); return source;
};
const state = createDefaultEditState(); state.global.sharpening = 0; state.global.colorNoiseReduction = 0;
const canvas = document.querySelector<HTMLCanvasElement>('#preview')!;
const engine = new ImageEngine(canvas);
const gl = canvas.getContext('webgl2')!;
const filter = (value: number) => {
  gl.activeTexture(gl.TEXTURE0);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, value);
};
const decodedPixels = async (blob: Blob) => {
  const bitmap = await createImageBitmap(blob); const result = document.createElement('canvas');
  result.width = bitmap.width; result.height = bitmap.height; result.getContext('2d')!.drawImage(bitmap, 0, 0); bitmap.close();
  return { width: result.width, height: result.height, data: pixels(result) };
};
try {
  check('WebGL2 renderer available', Boolean(gl));
  const blob = await toBlob(checker(3000, 2000));
  await engine.load(blob, Infinity); engine.resize(600, 400, 1); engine.render(state, { showOriginal: true });
  const smooth = distribution(canvas);
  check('Fit preview averages detail above the display resolution', smooth.deviation < 1 && Math.abs(smooth.mean - 128) < 1, smooth);
  filter(gl.LINEAR); engine.render(state, { showOriginal: true }); const old = distribution(canvas);
  check('Regression fixture exposes the previous bilinear aliasing', old.deviation > 100, old);
  filter(gl.LINEAR_MIPMAP_LINEAR);
  engine.resize(599, 399, 1); engine.render(state, { showOriginal: true });
  const fractional = distribution(canvas);
  check('Fractional fit sizes remain smooth', fractional.deviation < 1, fractional);

  const crop = structuredClone(state); crop.crop = { ...crop.crop, x: 0.2, y: 0.2, width: 0.2, height: 0.2 };
  engine.resize(600, 400, 1); engine.render(crop, { showOriginal: true });
  const atOne = pixels(canvas); const detail = distribution(canvas);
  filter(gl.LINEAR); engine.render(crop, { showOriginal: true }); const oldAtOne = pixels(canvas);
  check('A 1:1 cropped view retains individual source pixels and the previous output', detail.deviation > 120 && atOne.every((value, index) => value === oldAtOne[index]), detail);
  filter(gl.LINEAR_MIPMAP_LINEAR);
  const zoomed = structuredClone(state); zoomed.crop = { ...zoomed.crop, x: 0.2, y: 0.2, width: 0.4, height: 0.4 };
  engine.resize(600, 400, 2); engine.render(zoomed, { showOriginal: true }); const zoomDetail = distribution(canvas);
  check('Retina/zoom backing pixels retain 1:1 source detail', canvas.width === 1200 && canvas.height === 800 && zoomDetail.deviation > 120, zoomDetail);
  const rotated = structuredClone(state); rotated.crop = { ...rotated.crop, x: 0.1, y: 0.1, width: 0.7, height: 0.7, angle: 8 };
  engine.resize(650, 450, 1); engine.render(rotated, { showOriginal: true }); const transformed = distribution(canvas);
  check('Rotated crop uses the transformed source footprint', transformed.deviation < 2, transformed);
  for (const mode of ['clone', 'heal'] as const) {
    const repair = structuredClone(state);
    repair.healSpots = [{ id: mode, mode, destination: { x: 0.5, y: 0.5 }, source: { x: 0.3, y: 0.3 }, size: 30, feather: 0, opacity: 100 }];
    engine.resize(600, 400, 1); engine.render(repair); const sampled = distribution(canvas);
    check(`${mode} boundaries retain stable sampling inside divergent shader branches`, sampled.deviation < 2, sampled);
  }

  const exportBlob = await toBlob(checker(320, 240));
  const edited = structuredClone(state); edited.global.exposure = 0.35;
  const settings: ExportSettings = { format: 'image/png', quality: 1, resizeMode: 'original', longEdge: 2400, width: 2400, height: 1600, fileName: 'test', includeMetadata: false, watermarkEnabled: false, watermarkText: '', watermarkOpacity: 1, watermarkPosition: 'bottom-right' };
  const full = await decodedPixels(await engine.export(exportBlob, edited, settings));
  // Recreate the old source sampler in the isolated export engine for comparison.
  const originalParameter = WebGL2RenderingContext.prototype.texParameteri;
  WebGL2RenderingContext.prototype.texParameteri = function(target, parameter, value) {
    return originalParameter.call(this, target, parameter,
      parameter === this.TEXTURE_MIN_FILTER && value === this.LINEAR_MIPMAP_LINEAR ? this.LINEAR : value);
  };
  let previous;
  try { previous = await decodedPixels(await engine.export(exportBlob, edited, settings)); }
  finally { WebGL2RenderingContext.prototype.texParameteri = originalParameter; }
  check('Full-size PNG dimensions and every edited pixel stay unchanged', full.width === 320 && full.height === 240 && full.data.every((value, index) => value === previous.data[index]), { width: full.width, height: full.height });

  const failureCanvas = document.createElement('canvas'); const failureEngine = new ImageEngine(failureCanvas); const failureGl = failureCanvas.getContext('webgl2')!;
  // Simulate an allocation failure without exhausting real GPU memory.
  const originalGetError = failureGl.getError.bind(failureGl); let injected = false;
  failureGl.generateMipmap = () => { injected = true; };
  failureGl.getError = () => injected ? (injected = false, failureGl.OUT_OF_MEMORY) : originalGetError();
  let error = '';
  try { await failureEngine.load(exportBlob, Infinity); } catch (failure) { error = String(failure); }
  finally { failureEngine.destroy(); }
  check('Mipmap allocation failure reports an error instead of displaying an incomplete texture', /full-quality photo preview/.test(error), error);
  engine.resize(600, 400, 1); engine.render(state, { showOriginal: true });
  document.querySelector('#status')!.textContent = 'Complete';
} catch (error) {
  document.querySelector('#status')!.textContent = String(error);
} finally {
  (window as unknown as { previewQualityResults: unknown }).previewQualityResults = { checks, passed: document.querySelector('#status')!.textContent === 'Complete' && checks.length === 11 && checks.every(check => check.passed), status: document.querySelector('#status')!.textContent };
}
