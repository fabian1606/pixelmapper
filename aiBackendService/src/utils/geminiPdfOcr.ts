import { HumanMessage } from "@langchain/core/messages";
import { ChatGoogleGenerativeAI } from "@langchain/google-genai";
import dotenv from "dotenv";

dotenv.config();

// ── Constants ────────────────────────────────────────────────────────────────

/**
 * Gemini model used to transcribe PDFs. Flash-Lite reads PDFs natively
 * (text layer + page images), so no separate OCR service is needed.
 */
const GEMINI_PDF_MODEL = "gemini-flash-lite-latest";

/** Instruction for a faithful, Markdown-formatted transcription. */
const TRANSCRIBE_PROMPT = [
  "Transcribe this lighting fixture manual into Markdown.",
  "Keep every DMX channel table, channel number, DMX value range, mode name and",
  "technical specification exactly as written. Render tables as Markdown tables.",
  "Do not summarize, translate or add commentary. Output only the transcription.",
].join(" ");

// ── Transcription ────────────────────────────────────────────────────────────

/**
 * Converts a PDF into Markdown text with Gemini's native PDF input.
 * Used as fallback when Mistral OCR is unavailable (no key, rate limit,
 * outage), so the extraction pipeline keeps working with only GOOGLE_API_KEY.
 */
export async function extractTextWithGemini(fileBuffer: Buffer): Promise<string> {
  const apiKey = process.env.GOOGLE_API_KEY;
  if (!apiKey) {
    throw new Error("GOOGLE_API_KEY is not defined in the environment.");
  }

  const model = new ChatGoogleGenerativeAI({
    model: GEMINI_PDF_MODEL,
    temperature: 0,
    apiKey,
    maxRetries: 2,
  });

  // The PDF travels inline as base64 (manuals are a few MB at most).
  const message = new HumanMessage({
    content: [
      { type: "text", text: TRANSCRIBE_PROMPT },
      { type: "media", mimeType: "application/pdf", data: fileBuffer.toString("base64") },
    ],
  });

  console.log("[GeminiPdfOcr] Transcribing PDF with Gemini...");
  const response = await model.invoke([message]);
  const text = typeof response.content === "string"
    ? response.content
    : response.content.map((part: any) => (typeof part === "string" ? part : part.text ?? "")).join("");

  if (!text.trim()) throw new Error("Gemini returned an empty transcription.");
  console.log(`[GeminiPdfOcr] Transcription done (${text.length} chars).`);
  return text;
}
