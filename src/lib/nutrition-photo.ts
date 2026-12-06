export const MAX_NUTRITION_PHOTO_BYTES = 25 * 1024 * 1024;
const MAX_NUTRITION_UPLOAD_BYTES = 6.5 * 1024 * 1024;
const MAX_IMAGE_SIDE = 1600;

const MIME_BY_EXTENSION: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  heic: "image/heic",
  heif: "image/heif",
};

/** Resolve camera formats even when mobile browsers report an empty MIME type. */
function getSourcePhotoType(file: File): string {
  const declared = file.type.trim().toLowerCase().split(";")[0];
  const extension = file.name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
  const inferred = declared.startsWith("image/") ? declared : MIME_BY_EXTENSION[extension ?? ""];

  if (!inferred) {
    throw new Error("Format photo non reconnu. Sélectionne une image JPEG, PNG ou WebP.");
  }
  return inferred;
}

/** Decode camera formats to a storage-safe JPEG when they are not accepted by the private bucket. */
async function encodePhotoAsJpeg(file: File): Promise<File> {
  const url = URL.createObjectURL(file);
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new Image();
      element.onload = () => {
        if (element.naturalWidth <= 0 || element.naturalHeight <= 0) {
          reject(new Error("Photo illisible."));
          return;
        }
        resolve(element);
      };
      element.onerror = () => reject(new Error("Ce format photo ne peut pas être décodé par ce navigateur. Exporte la photo en JPEG puis réessaie."));
      element.src = url;
    });

    const encode = async (maxSide: number, quality: number) => {
      const scale = Math.min(1, maxSide / Math.max(image.naturalWidth, image.naturalHeight));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
      const context = canvas.getContext("2d");
      if (!context) throw new Error("Préparation de la photo impossible.");
      context.fillStyle = "#fff";
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      return new Promise<Blob>((resolve, reject) => {
        canvas.toBlob(
          (blob) => blob
            ? resolve(blob)
            : reject(new Error("Compression de la photo impossible.")),
          "image/jpeg",
          quality,
        );
      });
    };

    let blob = await encode(MAX_IMAGE_SIDE, 0.82);
    if (blob.size > MAX_NUTRITION_UPLOAD_BYTES) {
      blob = await encode(1280, 0.7);
    }
    if (blob.size > MAX_NUTRITION_UPLOAD_BYTES) {
      throw new Error("Cette photo reste trop volumineuse après compression. Choisis une image plus petite.");
    }

    return new File([blob], "pace-nutrition.jpg", {
      type: "image/jpeg",
      lastModified: file.lastModified,
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Keep uploads small and normalize HEIC/HEIF or other browser-readable formats to JPEG. */
export async function preparePhotoForAi(file: File): Promise<File> {
  if (file.size <= 0 || file.size > MAX_NUTRITION_PHOTO_BYTES) {
    throw new Error("Image vide ou trop lourde (max 25 Mo).");
  }

  const sourceType = getSourcePhotoType(file);
  const storageSafeType = ["image/jpeg", "image/png", "image/webp"].includes(sourceType);
  if (storageSafeType && file.size <= MAX_NUTRITION_UPLOAD_BYTES) {
    if (file.type === sourceType) return file;
    return new File([file], file.name || "pace-nutrition-image", {
      type: sourceType,
      lastModified: file.lastModified,
    });
  }

  // Safari/iOS can decode HEIC natively; canvas converts it before Storage upload.
  // Large JPEG/PNG/WebP photos are also downscaled to reduce upload and vision latency.
  return encodePhotoAsJpeg(file);
}
