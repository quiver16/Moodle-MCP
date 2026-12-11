import * as cheerio from 'cheerio';
import TurndownService from 'turndown';
import mammoth from 'mammoth';
import { extractText } from 'unpdf';

const turndown = new TurndownService({
  headingStyle: 'atx',
  codeBlockStyle: 'fenced',
  bulletListMarker: '-',
});

/**
 * Convierte HTML proveniente de Moodle (descripciones, enunciados, foros, mensajes)
 * en Markdown limpio y compacto para reducir consumo de tokens.
 */
export function htmlToMarkdown(html?: string | null): string {
  if (!html || !html.trim()) return '';

  const $ = cheerio.load(html);
  $('script, style, noscript').remove();

  const cleanedHtml = $.root().html() || '';
  const md = turndown.turndown(cleanedHtml);

  return md
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const TEXT_EXTENSIONS = new Set([
  '.txt',
  '.md',
  '.markdown',
  '.csv',
  '.tsv',
  '.json',
  '.xml',
  '.yaml',
  '.yml',
  '.js',
  '.ts',
  '.jsx',
  '.tsx',
  '.py',
  '.java',
  '.c',
  '.cpp',
  '.h',
  '.cs',
  '.go',
  '.rs',
  '.sql',
  '.sh',
  '.ps1',
  '.css',
  '.r',
  '.tex',
]);

export interface ExtractedDocument {
  filename: string;
  mimeType: string;
  format: 'pdf' | 'docx' | 'html' | 'text' | 'binary';
  text: string;
  truncated: boolean;
  totalChars: number;
}

export async function extractDocumentText(
  buffer: Buffer,
  filename: string,
  mimeType = 'application/octet-stream',
  maxChars = 30_000
): Promise<ExtractedDocument> {
  const lowerName = filename.toLowerCase();
  const extMatch = lowerName.match(/(\.[a-z0-9]+)$/);
  const ext = extMatch ? extMatch[1] : '';
  const lowerMime = mimeType.toLowerCase();

  let format: ExtractedDocument['format'] = 'binary';
  let rawText = '';

  if (ext === '.pdf' || lowerMime.includes('application/pdf')) {
    format = 'pdf';
    const result = await extractText(new Uint8Array(buffer), { mergePages: true });
    rawText = Array.isArray(result.text) ? result.text.join('\n\n') : result.text;
  } else if (
    ext === '.docx' ||
    lowerMime.includes('wordprocessingml.document')
  ) {
    format = 'docx';
    const result = await mammoth.extractRawText({ buffer });
    rawText = result.value;
  } else if (ext === '.html' || ext === '.htm' || lowerMime.includes('text/html')) {
    format = 'html';
    rawText = htmlToMarkdown(buffer.toString('utf-8'));
  } else if (TEXT_EXTENSIONS.has(ext) || lowerMime.startsWith('text/')) {
    format = 'text';
    rawText = buffer.toString('utf-8');
  } else {
    format = 'binary';
    rawText = `[Archivo binario no textual: ${filename} (${mimeType}, ${buffer.byteLength} bytes). No se pudo extraer texto automáticamente.]`;
  }

  const normalized = rawText.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  const totalChars = normalized.length;
  const truncated = totalChars > maxChars;
  const text = truncated
    ? `${normalized.slice(0, maxChars)}\n\n...[Contenido truncado: mostrando ${maxChars} de ${totalChars} caracteres]`
    : normalized;

  return {
    filename,
    mimeType,
    format,
    text,
    truncated,
    totalChars,
  };
}
