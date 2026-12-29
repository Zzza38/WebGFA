import type { FastifyRequest } from "fastify";
import sharp from "sharp";

const maxBytes = 10_000_000;
const maxFiles = 4;
const limits = { files: maxFiles, fileSize: maxBytes, fields: 3, fieldSize: 8192, parts: maxFiles + 4 };

export type Attachment = { data: Buffer; image: boolean; extension: string };

export class UploadError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

async function prepare(data: Buffer, filename: string): Promise<Attachment> {
  if (!data.length) throw new UploadError("Choose a file that isn't empty.");
  if (data.length >= maxBytes) throw new UploadError("Each file must be under 10 MB.", 413);

  // Detect images from their contents. Only our own WebP output may be served inline.
  const source = sharp(data, { animated: true, limitInputPixels: 48_000_000 });
  try {
    const info = await source.metadata();
    if (["jpeg", "png", "gif", "webp", "tiff", "heif", "svg"].includes(info.format)) {
      const output = await source.autoOrient()
        .resize({ width: 2560, height: 2560, fit: "inside", withoutEnlargement: true })
        .webp({ quality: 82, effort: 3 }).timeout({ seconds: 15 }).toBuffer();
      if (output.length >= maxBytes) throw new UploadError("Try a smaller image or a shorter animation.", 413);
      return { data: output, image: true, extension: "webp" };
    }
  } catch (error) {
    if (error instanceof UploadError) throw error;
    if (!(error instanceof Error && error.message.includes("unsupported image format"))) {
      throw new UploadError("Couldn't compress that image. Try a smaller image or a different format.");
    }
  }
  // Discard the original name, which may identify the author. Never trust a supplied MIME type.
  const extension = filename.match(/\.([a-z0-9]{1,16})$/i)?.[1].toLowerCase() || "bin";
  return { data, image: false, extension };
}

// Bound simultaneous buffered requests and image conversions, including during slow uploads.
let uploads = 0;
export async function readUpload(request: FastifyRequest) {
  if (uploads >= 3) throw new UploadError("The board is busy. Try posting again shortly.", 503);
  uploads++;
  try {
    const fields: Record<string, unknown> = { action: "post" };
    const attachments: Attachment[] = [];
    for await (const part of request.parts({ limits })) {
      if (part.type === "file") {
        attachments.push(await prepare(await part.toBuffer(), part.filename));
      } else {
        if (part.valueTruncated || typeof part.value !== "string" ||
            !["showAs", "message", "alias", "account"].includes(part.fieldname) || part.fieldname in fields) {
          throw new UploadError("Invalid post details.");
        }
        fields[part.fieldname] = part.value;
      }
    }
    if (!attachments.length) throw new UploadError("Choose a file to attach.");
    return { fields, attachments };
  } catch (error) {
    if (error instanceof UploadError) throw error;
    const { multipartErrors } = request.server;
    if (error instanceof multipartErrors.RequestFileTooLargeError) {
      throw new UploadError("Each file must be under 10 MB.", 413);
    }
    if (error instanceof multipartErrors.FilesLimitError || error instanceof multipartErrors.PartsLimitError) {
      throw new UploadError("Attach up to four files per post.", 413);
    }
    throw new UploadError("Couldn't read the upload. Try again.");
  } finally {
    uploads--;
  }
}
