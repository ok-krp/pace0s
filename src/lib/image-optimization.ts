export const MAX_SOURCE_IMAGE_BYTES = 100 * 1024 * 1024;
export const MAX_WALLPAPER_IMAGE_BYTES = 15 * 1024 * 1024;

export type ImageOptimizationOptions = {
  maxBytes: number;
  maxDimension: number;
  format?: "image/jpeg" | "image/webp";
  quality?: number;
  minQuality?: number;
  fileName?: string;
};

type DecodedImage = {
  source: CanvasImageSource;
  width: number;
  height: number;
  dispose: () => void;
};

async function decodeImage(file: File): Promise<DecodedImage> {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file);
      if (bitmap.width > 0 && bitmap.height > 0) {
        return {
          source: bitmap,
          width: bitmap.width,
          height: bitmap.height,
          dispose: () => bitmap.close(),
        };
      }
      bitmap.close();
    } catch {
      // Safari/older mobile browsers may not decode every camera format through ImageBitmap.
    }
  }

  const url = URL.createObjectURL(file);
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new Image();
      element.onload = () => {
        if (element.naturalWidth <= 0 || element.naturalHeight <= 0) {
          reject(new Error("L’image est vide ou illisible."));
          return;
        }
        resolve(element);
      };
      element.onerror = () => reject(new Error(
        "Ce format d’image n’est pas décodable par ce navigateur. Essaie de l’exporter en JPEG, PNG ou WebP.",
      ));
      element.src = url;
    });
    return {
      source: image,
      width: image.naturalWidth,
      height: image.naturalHeight,
      dispose: () => URL.revokeObjectURL(url),
    };
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

function canvasToBlob(canvas: HTMLCanvasElement, type: string, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => blob ? resolve(blob) : reject(new Error("Le navigateur n’a pas pu encoder l’image.")),
      type,
      quality,
    );
  });
}

function extensionForMime(type: string): string {
  return type === "image/webp" ? "webp" : type === "image/png" ? "png" : "jpg";
}

/**
 * Normalise les images décodables par le navigateur en JPEG/WebP, en réduisant
 * progressivement les dimensions puis la qualité jusqu'au plafond demandé.
 * L'orientation EXIF est appliquée par le décodeur du navigateur.
 */
export async function optimizeImageFile(
  file: File,
  options: ImageOptimizationOptions,
): Promise<File> {
  const {
    maxBytes,
    maxDimension,
    format = "image/webp",
    quality = 0.95,
    minQuality = 0.82,
    fileName = "pace-image",
  } = options;

  if (!(file instanceof File) || file.size <= 0) {
    throw new Error("Le fichier image est vide ou invalide.");
  }
  if (file.size > MAX_SOURCE_IMAGE_BYTES) {
    throw new Error("Image source trop lourde (maximum 100 Mo avant optimisation).");
  }
  if (!Number.isFinite(maxBytes) || maxBytes <= 0 || !Number.isFinite(maxDimension) || maxDimension < 320) {
    throw new Error("Paramètres d’optimisation d’image invalides.");
  }
  if (format !== "image/jpeg" && format !== "image/webp") {
    throw new Error("Format de sortie image non pris en charge.");
  }

  const decoded = await decodeImage(file);
  try {
    const initialScale = Math.min(1, maxDimension / Math.max(decoded.width, decoded.height));
    let scale = initialScale;
    const qualitySteps = [quality, quality - 0.035, quality - 0.07, minQuality]
      .filter((value, index, values) => value >= minQuality && values.indexOf(value) === index)
      .sort((a, b) => b - a);
    if (!qualitySteps.includes(minQuality)) qualitySteps.push(minQuality);

    // Continue downscaling even when the source already starts below 1280px.
    // The old early-exit rejected dense PNG/JFIF/SVG exports that could safely
    // fit the target byte budget after a modest additional resize.
    const minimumLongEdge = Math.min(320, maxDimension);
    for (let resizeAttempt = 0; resizeAttempt < 12; resizeAttempt += 1) {
      const width = Math.max(1, Math.round(decoded.width * scale));
      const height = Math.max(1, Math.round(decoded.height * scale));
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext("2d", { alpha: format === "image/webp" });
      if (!context) throw new Error("Préparation de l’image impossible sur cet appareil.");

      if (format === "image/jpeg") {
        context.fillStyle = "#fff";
        context.fillRect(0, 0, width, height);
      }
      context.imageSmoothingEnabled = true;
      context.imageSmoothingQuality = "high";
      context.drawImage(decoded.source, 0, 0, width, height);

      for (const candidateQuality of qualitySteps) {
        let blob = await canvasToBlob(canvas, format, candidateQuality);
        // Some browsers silently ignore WebP and return PNG. JPEG is the compact,
        // universally accepted fallback for the private Supabase image buckets.
        if (format === "image/webp" && blob.type !== "image/webp") {
          // A WebP encoder may be unavailable and return PNG. JPEG cannot
          // preserve alpha, so composite transparencies on white before retrying.
          context.save();
          context.globalCompositeOperation = "destination-over";
          context.fillStyle = "#fff";
          context.fillRect(0, 0, width, height);
          context.restore();
          blob = await canvasToBlob(canvas, "image/jpeg", candidateQuality);
        }
        if (blob.size <= maxBytes) {
          const extension = extensionForMime(blob.type);
          const base = fileName.replace(/\.[a-z0-9]+$/i, "").replace(/[^a-z0-9_-]/gi, "-") || "pace-image";
          return new File([blob], base + "." + extension, {
            type: blob.type || "image/jpeg",
            lastModified: file.lastModified || Date.now(),
          });
        }
      }

      // Reduce pixel dimensions only after trying high-quality encoding at the
      // current size; this avoids unnecessary loss on ordinary photographs.
      scale *= 0.88;
      if (Math.max(decoded.width, decoded.height) * scale < minimumLongEdge) break;
    }
  } finally {
    decoded.dispose();
  }

  throw new Error("Cette image ne peut pas être optimisée sous la limite demandée sans perte excessive. Choisis une image moins grande.");
}
