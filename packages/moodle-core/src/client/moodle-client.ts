import type { MoodleErrorPayload, UploadedDraftFile } from '../types/moodle.js';

export class MoodleApiError extends Error {
  public readonly errorCode?: string;
  public readonly exception?: string;
  public readonly debugInfo?: string;
  public readonly wsFunction?: string;

  constructor(message: string, opts?: { errorCode?: string; exception?: string; debugInfo?: string; wsFunction?: string }) {
    super(message);
    this.name = 'MoodleApiError';
    this.errorCode = opts?.errorCode;
    this.exception = opts?.exception;
    this.debugInfo = opts?.debugInfo;
    this.wsFunction = opts?.wsFunction;
  }
}

/**
 * Serializa objetos y arreglos anidados en el formato form-urlencoded estilo PHP
 * que espera Moodle Web Services (ej. `courseids[0]=5`, `plugindata[onlinetext_editor][text]=hola`).
 */
export function flattenMoodleParams(
  params: Record<string, unknown>,
  prefix = ''
): Array<[string, string]> {
  const entries: Array<[string, string]> = [];

  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    const fullKey = prefix ? `${prefix}[${key}]` : key;

    if (Array.isArray(value)) {
      value.forEach((item, index) => {
        const itemKey = `${fullKey}[${index}]`;
        if (item !== null && typeof item === 'object') {
          entries.push(...flattenMoodleParams(item as Record<string, unknown>, itemKey));
        } else if (item !== undefined && item !== null) {
          entries.push([itemKey, typeof item === 'boolean' ? (item ? '1' : '0') : String(item)]);
        }
      });
    } else if (typeof value === 'object') {
      entries.push(...flattenMoodleParams(value as Record<string, unknown>, fullKey));
    } else if (typeof value === 'boolean') {
      entries.push([fullKey, value ? '1' : '0']);
    } else {
      entries.push([fullKey, String(value)]);
    }
  }

  return entries;
}

export interface MoodleClientOptions {
  baseUrl: string;
  token: string;
  timeoutMs?: number;
}

export class MoodleClient {
  public readonly baseUrl: string;
  private readonly token: string;
  private readonly timeoutMs: number;

  constructor(options: MoodleClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.token = options.token;
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  public async call<T = unknown>(
    wsFunction: string,
    params: Record<string, unknown> = {}
  ): Promise<T> {
    const endpoint = `${this.baseUrl}/webservice/rest/server.php`;
    const form = new URLSearchParams();
    form.append('wstoken', this.token);
    form.append('wsfunction', wsFunction);
    form.append('moodlewsrestformat', 'json');

    for (const [k, v] of flattenMoodleParams(params)) {
      form.append(k, v);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
          Accept: 'application/json',
        },
        body: form.toString(),
        signal: controller.signal,
      });

      if (!response.ok) {
        throw new MoodleApiError(
          `Error HTTP ${response.status} al llamar a ${wsFunction}: ${response.statusText}`,
          { wsFunction }
        );
      }

      const rawText = await response.text();
      let data: unknown;
      try {
        data = JSON.parse(rawText);
      } catch {
        throw new MoodleApiError(
          `Moodle devolvió una respuesta no JSON para ${wsFunction}. Posible redirección SSO o Web Services deshabilitados.`,
          { wsFunction, debugInfo: rawText.slice(0, 300) }
        );
      }

      if (data && typeof data === 'object' && !Array.isArray(data)) {
        const err = data as MoodleErrorPayload;
        if (err.exception || err.errorcode) {
          throw new MoodleApiError(
            err.message || `Error en Moodle (${err.errorcode || err.exception})`,
            {
              errorCode: err.errorcode,
              exception: err.exception,
              debugInfo: err.debuginfo,
              wsFunction,
            }
          );
        }
      }

      return data as T;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Sube un archivo al área de borrador (draft area) de Moodle mediante /webservice/upload.php.
   * Si `itemid` es 0, Moodle crea un nuevo draft area y devuelve su `itemid` para reutilizarlo.
   */
  public async uploadFileToDraftArea(
    buffer: Buffer,
    filename: string,
    options?: { itemid?: number; filepath?: string; mimeType?: string }
  ): Promise<UploadedDraftFile> {
    const endpoint = `${this.baseUrl}/webservice/upload.php`;
    const formData = new FormData();
    formData.append('token', this.token);
    formData.append('filearea', 'draft');
    formData.append('itemid', String(options?.itemid ?? 0));
    if (options?.filepath) {
      formData.append('filepath', options.filepath);
    }

    const blob = new Blob([new Uint8Array(buffer)], {
      type: options?.mimeType || 'application/octet-stream',
    });
    formData.append('file_1', blob, filename);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(this.timeoutMs, 60_000));

    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        body: formData,
        signal: controller.signal,
      });

      if (!response.ok) {
        throw new MoodleApiError(
          `Error HTTP ${response.status} subiendo "${filename}" al draft area de Moodle.`,
          { wsFunction: 'upload.php' }
        );
      }

      const data = (await response.json()) as UploadedDraftFile[] | MoodleErrorPayload;
      if (!Array.isArray(data)) {
        throw new MoodleApiError(
          data.message || `Error subiendo archivo "${filename}" (${data.errorcode || 'unknown'})`,
          {
            errorCode: data.errorcode,
            exception: data.exception,
            debugInfo: data.debuginfo,
            wsFunction: 'upload.php',
          }
        );
      }

      if (data.length === 0) {
        throw new MoodleApiError(`Moodle no devolvió metadatos tras subir "${filename}".`, {
          wsFunction: 'upload.php',
        });
      }

      return data[0];
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Normaliza URLs de archivos de Moodle para descarga autenticada por token.
   */
  public buildAuthenticatedFileUrl(fileUrl: string): string {
    const parsed = new URL(fileUrl);

    // Moodle requiere /webservice/pluginfile.php para autenticar con token WS
    if (
      parsed.pathname.includes('/pluginfile.php/') &&
      !parsed.pathname.includes('/webservice/pluginfile.php/')
    ) {
      parsed.pathname = parsed.pathname.replace('/pluginfile.php/', '/webservice/pluginfile.php/');
    }

    if (!parsed.searchParams.has('token')) {
      parsed.searchParams.set('token', this.token);
    }

    return parsed.toString();
  }

  public async downloadFile(fileUrl: string): Promise<{
    buffer: Buffer;
    contentType: string;
    filename: string;
  }> {
    const url = this.buildAuthenticatedFileUrl(fileUrl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(this.timeoutMs, 60_000));

    try {
      const response = await fetch(url, {
        method: 'GET',
        signal: controller.signal,
      });

      if (!response.ok) {
        throw new MoodleApiError(
          `Error HTTP ${response.status} al descargar archivo de Moodle (${response.statusText}).`,
          { wsFunction: 'downloadFile' }
        );
      }

      const arrayBuffer = await response.arrayBuffer();
      const contentType = response.headers.get('content-type') || 'application/octet-stream';
      const urlPath = new URL(fileUrl).pathname;
      const filename = decodeURIComponent(urlPath.split('/').pop() || 'archivo');

      return {
        buffer: Buffer.from(arrayBuffer),
        contentType,
        filename,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
