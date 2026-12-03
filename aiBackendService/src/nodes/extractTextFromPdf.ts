import type { ExtractionState } from "../state.js";
import { extractManualText } from "../utils/pdfToText.js";
import type { LangGraphRunnableConfig } from "@langchain/langgraph";

/**
 * Node to extract text from a PDF file (Mistral OCR, Gemini fallback).
 */
export async function extractTextFromPdf(state: ExtractionState, config?: LangGraphRunnableConfig): Promise<Partial<ExtractionState>> {
  if (!state.pdfFile) {
    return {};
  }

  const { name, buffer } = state.pdfFile;
  // Progress messages of the OCR chain go to the SSE status stream.
  const manualText = await extractManualText(name, buffer, (message) => config?.writer?.({ message }));

  return {
    manualText,
  };
}
