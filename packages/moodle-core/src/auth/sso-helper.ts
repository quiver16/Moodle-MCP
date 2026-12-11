import crypto from 'node:crypto';

export interface SsoLaunchInfo {
  launchUrl: string;
  passport: string;
  urlScheme: string;
}

/**
 * Construye la URL oficial de lanzamiento SSO de la app móvil de Moodle.
 * Tras completar el login con Microsoft/Google/SAML en el navegador, Moodle
 * redirige a `moodlemobile://token=<BASE64>` donde viene el token REST oficial.
 */
export function buildSsoLaunchUrl(
  baseUrl: string,
  options?: { service?: string; urlScheme?: string; passport?: string }
): SsoLaunchInfo {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const service = options?.service ?? 'moodle_mobile_app';
  const urlScheme = options?.urlScheme ?? 'moodlemobile';
  const passport = options?.passport ?? String(Math.floor(Math.random() * 1_000_000));

  const url = new URL(`${cleanBase}/admin/tool/mobile/launch.php`);
  url.searchParams.set('service', service);
  url.searchParams.set('passport', passport);
  url.searchParams.set('urlscheme', urlScheme);

  return {
    launchUrl: url.toString(),
    passport,
    urlScheme,
  };
}

export interface ParsedMobileToken {
  token: string;
  privateToken?: string;
  signature?: string;
}

/**
 * Decodifica el callback `moodlemobile://token=<BASE64>` (o el valor base64 directo)
 * devuelto por Moodle tras completar la autenticación SSO.
 */
export function parseMoodleMobileCallback(callbackOrBase64: string): ParsedMobileToken {
  const trimmed = callbackOrBase64.trim();

  let base64Part = trimmed;
  const match = trimmed.match(/token=([^&\s]+)/i);
  if (match) {
    base64Part = decodeURIComponent(match[1]);
  }

  // Si el usuario pegó directamente un token hexadecimal de 32 chars (desde /user/managetoken.php)
  if (/^[a-f0-9]{32}$/i.test(base64Part)) {
    return { token: base64Part };
  }

  const decoded = Buffer.from(base64Part, 'base64').toString('utf-8');
  const parts = decoded.split(':::');

  if (parts.length < 2 || !parts[1]) {
    throw new Error(
      'No se pudo extraer el token del callback SSO. Asegúrate de copiar la URL completa que empieza con "moodlemobile://token=..." o el token hexadecimal de 32 caracteres.'
    );
  }

  return {
    signature: parts[0],
    token: parts[1].trim(),
    privateToken: parts[2]?.trim() || undefined,
  };
}

/**
 * Verifica la firma MD5 del sitio devuelta en el payload SSO (opcional).
 */
export function verifySsoSignature(siteUrl: string, passport: string, signature?: string): boolean {
  if (!signature) return false;
  const cleanSite = siteUrl.replace(/\/+$/, '');
  const expected = crypto.createHash('md5').update(`${cleanSite}${passport}`).digest('hex');
  return expected.toLowerCase() === signature.toLowerCase();
}
