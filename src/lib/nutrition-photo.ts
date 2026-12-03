export const MAX_NUTRITION_PHOTO_BYTES = 25 * 1024 * 1024;
const MAX_NUTRITION_UPLOAD_BYTES = 6.5 * 1024 * 1024;

/** Keep uploads below the private Storage bucket limit while accepting normal phone photos. */
export async function preparePhotoForAi(file: File): Promise<File> {
  if (file.size <= MAX_NUTRITION_UPLOAD_BYTES) return file;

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
      element.onerror = () => reject(new Error("Photo illisible."));
      element.src = url;
    });

    const maxSides = [1600, 1280, 1024, 800, 640];
    const qualities = [0.82, 0.68, 0.54, 0.4];
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Préparation de la photo impossible.");

    for (const maxSide of maxSides) {
      const scale = Math.min(
        1,
        maxSide / Math.max(image.naturalWidth, image.naturalHeight),
      );
      canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height);

      for (const quality of qualities) {
        const blob = await new Promise<Blob>((resolve, reject) => {
          canvas.toBlob(
            (value) => value
              ? resolve(value)
              : reject(new Error("Compression de la photo impossible.")),
            "image/jpeg",
            quality,
          );
        });

        if (blob.size <= MAX_NUTRITION_UPLOAD_BYTES) {
          return new File([blob], "pace-nutrition.jpg", {
            type: "image/jpeg",
            lastModified: file.lastModified,
          });
        }
      }
    }

    throw new Error(
      "Cette photo reste trop volumineuse après compression. Choisis une image moins détaillée ou plus petite.",
    );
  } finally {
    URL.revokeObjectURL(url);
  }
}