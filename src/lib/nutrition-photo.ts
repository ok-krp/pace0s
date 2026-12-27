import { MAX_SOURCE_IMAGE_BYTES, optimizeImageFile } from "@/lib/image-optimization";

export const MAX_NUTRITION_PHOTO_BYTES = 50 * 1024 * 1024;
const MAX_NUTRITION_UPLOAD_BYTES = 6.5 * 1024 * 1024;

const KNOWN_IMAGE_EXTENSIONS = new Set([
  "jpg", "jpeg", "jpe", "jfif", "png", "webp", "heic", "heif", "avif", "gif", "bmp", "tif", "tiff", "svg", "ico",
]);

/** Accept browser-decodable image formats even when mobile camera MIME is missing. */
function assertImageCandidate(file: File) {
  const declaredType = file.type.trim().toLowerCase().split(";")[0];
  const extension = file.name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? "";
  if (declaredType.startsWith("image/") || KNOWN_IMAGE_EXTENSIONS.has(extension)) return;
  throw new Error("Format de fichier non reconnu comme image. Sélectionne une photo ou une image.");
}

/**
 * Convert every accepted source to a compact JPEG for the vision provider.
 * This handles HEIC/HEIF/AVIF and images whose MIME type is missing whenever
 * the current browser can decode them.
 */
export async function preparePhotoForAi(file: File): Promise<File> {
  if (file.size <= 0 || file.size > Math.min(MAX_NUTRITION_PHOTO_BYTES, MAX_SOURCE_IMAGE_BYTES)) {
    throw new Error("Image vide ou trop lourde (maximum 50 Mo avant optimisation).");
  }
  assertImageCandidate(file);
  return optimizeImageFile(file, {
    maxBytes: MAX_NUTRITION_UPLOAD_BYTES,
    maxDimension: 1920,
    format: "image/jpeg",
    quality: 0.94,
    minQuality: 0.82,
    fileName: "pace-nutrition.jpg",
  });
}
