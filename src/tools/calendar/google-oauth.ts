import { google } from 'googleapis';

const CALENDAR_SCOPES = [
  'https://www.googleapis.com/auth/calendar.readonly',
  'https://www.googleapis.com/auth/calendar.events',
];

export function calendarRedirectUriFromBase(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/oauth/calendar/callback`;
}

export function getDefaultCalendarRedirectUri(): string {
  const base = process.env.KORA_BASE_URL;
  if (base) return calendarRedirectUriFromBase(base);
  const port = process.env.PORT || process.env.WEB_PORT || '3120';
  return calendarRedirectUriFromBase(`http://localhost:${port}`);
}

export function getCalendarAuthUrl(clientId: string, clientSecret: string, redirectUri?: string): string {
  const uri = redirectUri || getDefaultCalendarRedirectUri();
  const oauth2 = new google.auth.OAuth2(clientId, clientSecret, uri);
  return oauth2.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    scope: CALENDAR_SCOPES,
  });
}

export async function exchangeCalendarCode(
  clientId: string,
  clientSecret: string,
  code: string,
  redirectUri?: string,
): Promise<{ refreshToken: string; accessToken: string; grantedScopes: string[] }> {
  const uri = redirectUri || getDefaultCalendarRedirectUri();
  const oauth2 = new google.auth.OAuth2(clientId, clientSecret, uri);
  const { tokens } = await oauth2.getToken(code);
  if (!tokens.refresh_token) throw new Error('No refresh token received. Ensure prompt=consent and access_type=offline.');
  const grantedScopes = (tokens.scope ?? '').split(/\s+/).filter(Boolean);
  return {
    refreshToken: tokens.refresh_token,
    accessToken: tokens.access_token ?? '',
    grantedScopes,
  };
}

