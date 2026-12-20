import type { DetectedKind } from './mime.ts';
// Content-block construction. Produces engine-agnostic descriptors
// that the various adapters and tools translate to their own SDK
// shapes (Anthropic content blocks, OpenAI tool_result image_url,
// MCP image content, etc.).
//
// We keep this layer plain — it does NOT know about specific SDKs.
// Adapters import from here to get the right base64 + MIME, then
// build their own envelope.

import type { LoadedAttachment } from './load.ts';

export interface ImageBlock {
  type: 'image';
  /** Source variant. `base64` carries the full bytes inline; `url`
   *  references a remote URL (used for web URLs in attachments). */
  source: { kind: 'base64'; mediaType: string; data: string };
}

export interface DocumentBlock {
  type: 'document';
  source: { kind: 'base64'; mediaType: string; data: string };
}

export interface TextBlock {
  type: 'text';
  text: string;
}

export type ContentBlock = ImageBlock | DocumentBlock | TextBlock;

/** Produce an OpenAI-API-compatible message-content array for a
 *  vision-style chat-completion call (analyze_file). Used by the
 *  worker dispatcher to talk to openai-compatible/openrouter
 *  providers. */
export function toOpenAiContent(att: LoadedAttachment, prompt?: string) {
  const userText = prompt ?? defaultPromptFor(att.mime.kind);
  if (att.mime.kind === 'image') {
    return [
      { type: 'text' as const, text: userText },
      {
        type: 'image_url' as const,
        image_url: {
          url: `data:${att.mime.mimeType};base64,${att.bytes.toString('base64')}`,
        },
      },
    ];
  }
  if (att.mime.kind === 'pdf') {
    // OpenAI-compatible servers vary in how they accept PDFs. The
    // most-supported pattern (openrouter through to Anthropic) is
    // `file` with base64 data URL. omlx/ollama mostly do not support
    // this — caller validates capability before reaching here.
    return [
      { type: 'text' as const, text: userText },
      {
        type: 'file' as const,
        file: {
          file_data: `data:${att.mime.mimeType};base64,${att.bytes.toString('base64')}`,
        },
      },
    ];
  }
  // text or unknown — just include the prompt; caller should usually
  // not reach here for unknown types.
  return [{ type: 'text' as const, text: userText }];
}

/** A PDF for a worker that sees images but cannot read PDFs: its pages
 *  as images, the way file_read and chat attachments hand PDFs to such
 *  models. `note` says when only the first pages are included. */
export function pdfPagesToOpenAiContent(pagesBase64: string[], prompt: string | undefined, note?: string, mediaType = 'image/jpeg') {
  const userText = (prompt ?? defaultPromptFor('pdf')) + (note ? `\n\n${note}` : '');
  return [
    { type: 'text' as const, text: userText },
    ...pagesBase64.map((data) => ({
      type: 'image_url' as const,
      image_url: { url: `data:${mediaType};base64,${data}` },
    })),
  ];
}

function defaultPromptFor(kind: DetectedKind): string {
  if (kind === 'image') return 'Describe this image in detail.';
  if (kind === 'pdf') return 'Summarize this document in detail.';
  return 'Describe the attached content.';
}

/** What the session history keeps of a tool result made of content
 *  blocks: the kinds, and the text in full — the pictures stay where the
 *  tool put them. Without the text a later reader (a dream, training)
 *  sees only that there was a result. */
export function multimodalRecord(blocks: readonly ContentBlock[]): { multimodal: true; blocks: number; kinds: string[]; text?: string } {
  const text = blocks.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n');
  return { multimodal: true, blocks: blocks.length, kinds: blocks.map((b) => b.type), ...(text ? { text } : {}) };
}
