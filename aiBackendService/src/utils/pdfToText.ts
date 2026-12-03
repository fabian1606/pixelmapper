import { extractTextWithMistralOcr } from "./mistralOcr.js";
import { extractTextWithGemini } from "./geminiPdfOcr.js";

/** Receives human-readable progress messages (forwarded as SSE status). */
export type StatusCallback = (message: string) => void;

/**
 * Converts a manual PDF into Markdown text (chain of responsibility):
 * Mistral OCR first when a key is configured, Gemini's native PDF reading
 * as fallback. Only throws when every provider failed; the error then names
 * both causes so the UI can show something actionable.
 */
export async function extractManualText(
  fileName: string,
  fileBuffer: Buffer,
  onStatus: StatusCallback = () => {},
): Promise<string> {
  let mistralError: unknown = null;

  if (process.env.MISTRAL_API_KEY) {
    try {
      onStatus("Converting PDF to text via Mistral OCR...");
      return await extractTextWithMistralOcr(fileName, fileBuffer);
    } catch (err) {
      // Rate limits / outages are common on Mistral's free tier: fall back.
      mistralError = err;
      console.warn("[pdfToText] Mistral OCR failed, falling back to Gemini:", err instanceof Error ? err.message : err);
    }
  }

  try {
    onStatus("Reading PDF with Gemini...");
    return await extractTextWithGemini(fileBuffer);
  } catch (geminiError) {
    const reasons = [
      mistralError ? `Mistral OCR: ${errorMessage(mistralError)}` : "Mistral OCR: no MISTRAL_API_KEY",
      `Gemini: ${errorMessage(geminiError)}`,
    ];
    throw new Error(`Could not read the PDF. ${reasons.join(" | ")}`);
  }
}

/** Short message of an unknown error value. */
function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
