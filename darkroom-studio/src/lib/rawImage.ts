import type {
  LibRawImageData,
  LibRawMetadata,
  LibRawThumbnailData,
} from "libraw-wasm";
import type { PhotoMetadata, PhotoRecord } from "../types";

const MAX_DECODED_PIXELS = 50_000_000;
const FULL_SIZE_PREVIEW_RATIO = 0.8;
const NIKON_HIGH_EFFICIENCY_COMPRESSION = new Set([13, 14]);

const RAW_MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  "3fr": "image/x-hasselblad-3fr",
  arw: "image/x-sony-arw",
  cr2: "image/x-canon-cr2",
  cr3: "image/x-canon-cr3",
  crw: "image/x-canon-crw",
  dcr: "image/x-kodak-dcr",
  dng: "image/x-adobe-dng",
  erf: "image/x-epson-erf",
  fff: "image/x-hasselblad-fff",
  iiq: "image/x-phaseone-iiq",
  kdc: "image/x-kodak-kdc",
  mef: "image/x-mamiya-mef",
  mos: "image/x-leaf-mos",
  mrw: "image/x-minolta-mrw",
  nef: "image/x-nikon-nef",
  nrw: "image/x-nikon-nrw",
  orf: "image/x-olympus-orf",
  pef: "image/x-pentax-pef",
  ptx: "image/x-pentax-ptx",
  raf: "image/x-fujifilm-raf",
  raw: "image/x-camera-raw",
  rw2: "image/x-panasonic-rw2",
  rwl: "image/x-leica-rwl",
  sr2: "image/x-sony-sr2",
  srf: "image/x-sony-srf",
  srw: "image/x-samsung-srw",
  x3f: "image/x-sigma-x3f",
};

export const CAMERA_RAW_EXTENSIONS = new Set(
  Object.keys(RAW_MIME_BY_EXTENSION),
);

export const CAMERA_RAW_MIME_TYPES = new Set([
  ...Object.values(RAW_MIME_BY_EXTENSION),
  "image/x-dcraw",
  "image/x-raw",
]);

export const CAMERA_RAW_ACCEPT = [
  ...Array.from(CAMERA_RAW_EXTENSIONS, (extension) => `.${extension}`),
  ...CAMERA_RAW_MIME_TYPES,
].join(",");

export interface CameraRawInfo {
  extension: string;
  mimeType: string;
}

export interface DecodedCameraRaw {
  blob: Blob;
  width: number;
  height: number;
  metadata: PhotoMetadata;
  /** PNGs are lossless 8-bit working images, not the original sensor samples. */
  renderKind: "full-resolution" | "camera-jpeg";
}

type RenderablePhoto = Pick<
  PhotoRecord,
  "name" | "type" | "blob" | "renderBlob" | "width" | "height" | "metadata"
> & { renderKind?: "full-resolution" | "camera-jpeg" | "embedded-preview" };

interface EmbeddedRawPreview {
  blob: Blob;
  width: number;
  height: number;
}

function extensionOf(name: string): string {
  const index = name.lastIndexOf(".");
  return index >= 0 ? name.slice(index + 1).toLowerCase() : "";
}

export function cameraRawInfo(
  file: Pick<File, "name" | "type">,
): CameraRawInfo | undefined {
  const extension = extensionOf(file.name);
  const mime = file.type.toLowerCase().split(";")[0].trim();
  const extensionMime = RAW_MIME_BY_EXTENSION[extension];

  if (extensionMime) {
    return { extension, mimeType: extensionMime };
  }
  if (CAMERA_RAW_MIME_TYPES.has(mime)) {
    return { extension: extension || "raw", mimeType: mime };
  }
  return undefined;
}

export function isCameraRawFile(
  file: Pick<File, "name" | "type">,
): boolean {
  return Boolean(cameraRawInfo(file));
}

/** The exact selected source stays in `blob`; renderers consume this proxy. */
export function renderBlobForPhoto(
  photo: Pick<PhotoRecord, "blob" | "renderBlob">,
): Blob {
  return photo.renderBlob instanceof Blob ? photo.renderBlob : photo.blob;
}

function validText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim();
  return normalized || undefined;
}

function finitePositive(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

function cameraLabel(metadata: LibRawMetadata): string | undefined {
  const make = validText(metadata.camera_make);
  const model = validText(metadata.camera_model);
  if (!make) return model;
  if (!model || model.toLowerCase().startsWith(make.toLowerCase())) {
    return model ?? make;
  }
  return `${make} ${model}`;
}

function exposureLabel(seconds: number | undefined): string | undefined {
  if (!seconds) return undefined;
  if (seconds < 1) return `1/${Math.max(1, Math.round(1 / seconds))}s`;
  return `${Number(seconds.toFixed(2))}s`;
}

function gpsCoordinate(
  parts: [number, number, number] | undefined,
  reference: string | null | undefined,
): number | undefined {
  if (!parts || parts.length !== 3 || parts.some((part) => !Number.isFinite(part))) {
    return undefined;
  }
  const decimal = Math.abs(parts[0]) + parts[1] / 60 + parts[2] / 3600;
  return reference === "S" || reference === "W" ? -decimal : decimal;
}

function metadataFromRaw(metadata: LibRawMetadata | undefined): PhotoMetadata {
  if (!metadata) return {};
  const capturedAt =
    metadata.timestamp instanceof Date &&
    Number.isFinite(metadata.timestamp.getTime()) &&
    metadata.timestamp.getUTCFullYear() > 1970
      ? metadata.timestamp.toISOString()
      : undefined;
  const gps = metadata.gps_data?.gpsparsed ? metadata.gps_data : undefined;

  return {
    camera: cameraLabel(metadata),
    lens: validText(metadata.lens?.Lens),
    iso: finitePositive(metadata.iso_speed),
    aperture: finitePositive(metadata.aperture),
    shutter: exposureLabel(finitePositive(metadata.shutter)),
    focalLength: finitePositive(metadata.focal_len),
    capturedAt,
    latitude: gpsCoordinate(gps?.latitude, gps?.latref),
    longitude: gpsCoordinate(gps?.longitude, gps?.longref),
    copyright: validText(metadata.artist),
    caption: validText(metadata.desc),
  };
}

/**
 * If a Nikon HE/HE* decode fails, retain its full-size camera JPEG for viewing.
 * This fallback is never accepted as a full-quality edited export source.
 */
export function highEfficiencyNefPreview(
  metadata: LibRawMetadata | undefined,
  thumbnail: LibRawThumbnailData | undefined,
): EmbeddedRawPreview | undefined {
  if (
    !metadata ||
    !validText(metadata.camera_make)?.toLowerCase().includes("nikon") ||
    !NIKON_HIGH_EFFICIENCY_COMPRESSION.has(
      metadata.nikon?.NEFCompression ?? -1,
    ) ||
    !thumbnail ||
    thumbnail.format !== "jpeg" ||
    thumbnail.data.length < 2 ||
    thumbnail.data[0] !== 0xff ||
    thumbnail.data[1] !== 0xd8
  ) {
    return undefined;
  }

  const rawPixels = metadata.width * metadata.height;
  const previewPixels = thumbnail.width * thumbnail.height;
  if (
    !Number.isSafeInteger(rawPixels) ||
    !Number.isSafeInteger(previewPixels) ||
    rawPixels <= 0 ||
    previewPixels < rawPixels * FULL_SIZE_PREVIEW_RATIO
  ) {
    return undefined;
  }

  const swapsAxes =
    metadata.flip === 5 || metadata.flip === 6 || metadata.flip === 7;
  const jpeg = new Uint8Array(new ArrayBuffer(thumbnail.data.byteLength));
  jpeg.set(thumbnail.data);
  return {
    blob: new Blob([jpeg], { type: "image/jpeg" }),
    width: swapsAxes ? thumbnail.height : thumbnail.width,
    height: swapsAxes ? thumbnail.width : thumbnail.height,
  };
}

function rawSampleToByte(
  sample: number,
  bits: number,
  sixteenBit: boolean,
): number {
  if (!sixteenBit) return sample;
  const maximum = Math.min(65_535, Math.max(255, 2 ** Math.min(16, bits) - 1));
  return Math.round((sample / maximum) * 255);
}

/** Converts LibRaw's packed RGB/RGBG output to browser ImageData pixels. */
export function rawPixelsToRgba(
  image: LibRawImageData,
): Uint8ClampedArray<ArrayBuffer> {
  const { width, height, colors, bits, data } = image;
  const pixelCount = width * height;
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    pixelCount > MAX_DECODED_PIXELS
  ) {
    throw new Error("The decoded RAW dimensions exceed the browser safety limit.");
  }
  if (!Number.isInteger(colors) || colors < 1 || colors > 4) {
    throw new Error("The RAW decoder returned an unsupported color layout.");
  }
  if (data.length < pixelCount * colors) {
    throw new Error("The RAW decoder returned incomplete pixel data.");
  }

  const output = new Uint8ClampedArray(new ArrayBuffer(pixelCount * 4));
  const sixteenBit = data instanceof Uint16Array || bits > 8;
  for (let pixel = 0; pixel < pixelCount; pixel += 1) {
    const source = pixel * colors;
    const target = pixel * 4;
    const red = rawSampleToByte(data[source], bits, sixteenBit);
    const green = rawSampleToByte(
      data[source + Math.min(1, colors - 1)],
      bits,
      sixteenBit,
    );
    const blue = rawSampleToByte(
      data[source + Math.min(2, colors - 1)],
      bits,
      sixteenBit,
    );
    output[target] = red;
    output[target + 1] = green;
    output[target + 2] = blue;
    output[target + 3] = 255;
  }
  return output;
}

function canvasToPng(
  width: number,
  height: number,
  pixels: Uint8ClampedArray<ArrayBuffer>,
): Promise<Blob> {
  if (typeof OffscreenCanvas !== "undefined") {
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext("2d", { alpha: false });
    if (!context) throw new Error("The browser could not create a RAW canvas.");
    const image = new ImageData(pixels, width, height);
    context.putImageData(image, 0, 0);
    return canvas.convertToBlob({ type: "image/png" });
  }

  if (typeof document === "undefined") {
    throw new Error("The browser has no canvas encoder for RAW images.");
  }
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d", { alpha: false });
  if (!context) throw new Error("The browser could not create a RAW canvas.");
  const image = new ImageData(pixels, width, height);
  context.putImageData(image, 0, 0);
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (blob) =>
        blob
          ? resolve(blob)
          : reject(new Error("The browser could not encode the decoded RAW image.")),
      "image/png",
    );
  });
}

function rawDecodeError(error: unknown): Error {
  const detail = error instanceof Error ? error.message : String(error);
  const isolationHint =
    typeof crossOriginIsolated === "boolean" && !crossOriginIsolated
      ? " This deployment must serve COOP/COEP headers for the local RAW worker."
      : "";
  return new Error(
    `This camera RAW could not be decoded locally${detail ? ` (${detail})` : ""}.${isolationHint}`,
  );
}

/**
 * Demosaics one camera RAW locally. The decoder and its 1.7 MB WASM runtime are
 * loaded only after a RAW file is selected, and the worker is always released.
 */
async function decodeRaw(file: Blob): Promise<DecodedCameraRaw> {
  let decoder: InstanceType<(typeof import("libraw-wasm"))["default"]> | undefined;
  try {
    const { default: LibRaw } = await import("libraw-wasm");
    decoder = new LibRaw();
    const bytes = new Uint8Array(await file.arrayBuffer());
    await decoder.open(bytes, {
      // File size is unrelated to requested output quality. Never reduce RAW
      // dimensions implicitly; reject unsupported sizes instead.
      halfSize: false,
      useCameraWb: true,
      useCameraMatrix: 3,
      outputColor: 1,
      outputBps: 8,
      userFlip: -1,
      userQual: 3,
    });

    const basicMetadata = await decoder.metadata(false).catch(() => undefined);
    const metadata = validText(basicMetadata?.camera_make)
      ?.toLowerCase()
      .includes("nikon")
      ? await decoder.metadata(true).catch(() => basicMetadata)
      : basicMetadata;
    // Check before demosaicing where possible, then validate the actual output
    // in rawPixelsToRgba. Metadata can include sensor borders, so this is only
    // a safety ceiling; we never infer an output scale from it.
    if (metadata && metadata.width * metadata.height > MAX_DECODED_PIXELS) {
      throw new Error(
        `This RAW exceeds the ${MAX_DECODED_PIXELS / 1_000_000}-megapixel browser decoding limit. Export the unchanged original to preserve all sensor data.`,
      );
    }

    let image: LibRawImageData | undefined;
    try {
      image = await decoder.imageData();
      if (!image) throw new Error("The RAW decoder returned no image pixels.");
    } catch (error) {
      // The bundled LibRaw snapshot decodes Nikon HE/HE* sensor data. Only use
      // the camera JPEG when decoding actually fails, never based on its tag.
      if (!NIKON_HIGH_EFFICIENCY_COMPRESSION.has(metadata?.nikon?.NEFCompression ?? -1)) {
        throw error;
      }
      const thumbnail = await decoder.thumbnailData().catch(() => undefined);
      const preview = highEfficiencyNefPreview(metadata, thumbnail);
      if (!preview) throw error;
      return { ...preview, metadata: metadataFromRaw(metadata), renderKind: "camera-jpeg" };
    }
    const pixels = rawPixelsToRgba(image);
    // The WASM runtime starts with a large shared heap. Release it before the
    // browser allocates its canvas backing store and PNG encoder buffers.
    decoder.dispose();
    decoder = undefined;
    const blob = await canvasToPng(image.width, image.height, pixels);
    if (blob.type !== "image/png") {
      throw new Error("The browser could not create a lossless PNG working image.");
    }
    return {
      blob,
      width: image.width,
      height: image.height,
      metadata: metadataFromRaw(metadata),
      renderKind: "full-resolution",
    };
  } catch (error) {
    throw rawDecodeError(error);
  } finally {
    decoder?.dispose();
  }
}

// Each LibRaw worker owns a large WASM heap. Serialize full-resolution jobs so
// multi-file import/export cannot allocate several heaps and image canvases.
let decodeTail: Promise<unknown> = Promise.resolve();
export function decodeCameraRaw(file: Blob): Promise<DecodedCameraRaw> {
  const task = decodeTail.then(() => decodeRaw(file));
  decodeTail = task.catch(() => undefined);
  return task;
}

let cachedSource: Blob | undefined;
let cachedDecoded: DecodedCameraRaw | undefined;
const pendingDecodes = new WeakMap<Blob, Promise<DecodedCameraRaw>>();

/** Previously imported camera JPEGs must be rebuilt after a decoder upgrade. */
export function needsRawRenderUpgrade(photo: RenderablePhoto): boolean {
  return isCameraRawFile(photo) &&
    !(photo.renderKind === "full-resolution" && photo.renderBlob?.type === "image/png");
}

/**
 * Resolve a verified full-resolution source for Develop and edited export.
 * Legacy JPEG/half-size working images are rebuilt from the preserved RAW.
 * At most one completed decode is cached, with concurrent requests coalesced.
 */
export async function fullRenderForPhoto(
  photo: RenderablePhoto,
  allowCameraJpeg = false,
): Promise<DecodedCameraRaw> {
  if (!isCameraRawFile(photo)) {
    return {
      blob: renderBlobForPhoto(photo),
      width: photo.width,
      height: photo.height,
      metadata: photo.metadata,
      renderKind: "full-resolution",
    };
  }
  if (photo.renderKind === "full-resolution" && photo.renderBlob?.type === "image/png") {
    return {
      blob: photo.renderBlob,
      width: photo.width,
      height: photo.height,
      metadata: photo.metadata,
      renderKind: "full-resolution",
    };
  }

  let decoded = cachedSource === photo.blob ? cachedDecoded : undefined;
  if (!decoded) {
    let pending = pendingDecodes.get(photo.blob);
    if (!pending) {
      pending = decodeCameraRaw(photo.blob);
      pendingDecodes.set(photo.blob, pending);
      void pending.finally(() => pendingDecodes.delete(photo.blob)).catch(() => {});
    }
    decoded = await pending;
    cachedSource = photo.blob;
    cachedDecoded = decoded;
  }
  if (decoded.renderKind === "camera-jpeg" && !allowCameraJpeg) {
    throw new Error(
      "This Nikon high-efficiency RAW cannot be fully decoded by the current decoder. Export the unchanged original to preserve all sensor data. Its camera JPEG is available for preview only, not full-quality edited export.",
    );
  }
  return decoded;
}

export async function fullRenderBlobForPhoto(
  photo: RenderablePhoto,
  allowCameraJpeg = false,
): Promise<Blob> {
  return (await fullRenderForPhoto(photo, allowCameraJpeg)).blob;
}
