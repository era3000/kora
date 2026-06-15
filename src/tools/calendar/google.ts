import { google, calendar_v3 } from 'googleapis';
import type { CalendarConnectionConfig, CalendarEvent, CalendarEventInput, CalendarRef } from './types.js';

function asIso(dt: calendar_v3.Schema$EventDateTime | undefined): string {
  if (!dt) return '';
  if (dt.dateTime) return dt.dateTime;
  if (dt.date) return new Date(dt.date).toISOString();
  return '';
}

export function buildGoogleCalendarClient(
  global: { clientId: string; clientSecret: string },
  refreshToken: string,
): calendar_v3.Calendar {
  const oauth2 = new google.auth.OAuth2(global.clientId, global.clientSecret);
  oauth2.setCredentials({ refresh_token: refreshToken });
  return google.calendar({ version: 'v3', auth: oauth2 });
}

export async function googleListCalendars(
  conn: CalendarConnectionConfig,
  client: calendar_v3.Calendar,
): Promise<CalendarRef[]> {
  const res = await client.calendarList.list({ maxResults: 250 });
  const items = res.data.items ?? [];
  return items
    .filter(i => !!i.id)
    .map(i => ({
      id: i.id!,
      name: i.summary || i.id!,
      primary: i.primary ?? false,
      provider: 'google' as const,
      connectionId: conn.id,
    }));
}

export async function googleListEvents(
  conn: CalendarConnectionConfig,
  client: calendar_v3.Calendar,
  calendarId: string,
  timeMinIso: string,
  timeMaxIso: string,
  limit = 50,
): Promise<CalendarEvent[]> {
  const res = await client.events.list({
    calendarId,
    timeMin: timeMinIso,
    timeMax: timeMaxIso,
    maxResults: Math.min(limit, 250),
    singleEvents: true,
    orderBy: 'startTime',
  });
  const items = res.data.items ?? [];
  return items
    .filter(e => !!e.id)
    .map(e => ({
      id: e.id!,
      calendarId,
      title: e.summary || '(no title)',
      description: e.description || undefined,
      location: e.location || undefined,
      startIso: asIso(e.start) || '',
      endIso: asIso(e.end) || '',
      attendees: (e.attendees ?? []).map(a => ({ email: a.email || '', responseStatus: a.responseStatus || undefined })).filter(a => !!a.email),
      provider: 'google' as const,
      connectionId: conn.id,
      raw: e as unknown as Record<string, unknown>,
    }));
}

export async function googleGetEvent(
  conn: CalendarConnectionConfig,
  client: calendar_v3.Calendar,
  calendarId: string,
  eventId: string,
): Promise<CalendarEvent> {
  const res = await client.events.get({ calendarId, eventId });
  const e = res.data;
  if (!e.id) throw new Error('Event not found');
  return {
    id: e.id,
    calendarId,
    title: e.summary || '(no title)',
    description: e.description || undefined,
    location: e.location || undefined,
    startIso: asIso(e.start) || '',
    endIso: asIso(e.end) || '',
    attendees: (e.attendees ?? []).map(a => ({ email: a.email || '', responseStatus: a.responseStatus || undefined })).filter(a => !!a.email),
    provider: 'google' as const,
    connectionId: conn.id,
    raw: e as unknown as Record<string, unknown>,
  };
}

export async function googleCreateEvent(
  _conn: CalendarConnectionConfig,
  client: calendar_v3.Calendar,
  input: CalendarEventInput,
): Promise<{ calendarId: string; eventId: string }> {
  const calendarId = input.calendarId || 'primary';
  const res = await client.events.insert({
    calendarId,
    requestBody: {
      summary: input.title,
      description: input.description,
      location: input.location,
      start: { dateTime: input.startIso },
      end: { dateTime: input.endIso },
      attendees: (input.attendees ?? []).map(email => ({ email })),
    },
  });
  const id = res.data.id;
  if (!id) throw new Error('Failed to create event');
  return { calendarId, eventId: id };
}

export async function googleUpdateEvent(
  _conn: CalendarConnectionConfig,
  client: calendar_v3.Calendar,
  calendarId: string,
  eventId: string,
  patch: Partial<CalendarEventInput>,
): Promise<void> {
  await client.events.patch({
    calendarId,
    eventId,
    requestBody: {
      summary: patch.title,
      description: patch.description,
      location: patch.location,
      ...(patch.startIso ? { start: { dateTime: patch.startIso } } : {}),
      ...(patch.endIso ? { end: { dateTime: patch.endIso } } : {}),
      ...(patch.attendees ? { attendees: patch.attendees.map(email => ({ email })) } : {}),
    },
  });
}

export async function googleDeleteEvent(
  _conn: CalendarConnectionConfig,
  client: calendar_v3.Calendar,
  calendarId: string,
  eventId: string,
): Promise<void> {
  await client.events.delete({ calendarId, eventId });
}

export async function googleRespondToEvent(
  _conn: CalendarConnectionConfig,
  client: calendar_v3.Calendar,
  calendarId: string,
  eventId: string,
  response: 'accepted' | 'declined' | 'tentative',
): Promise<void> {
  const e = await client.events.get({ calendarId, eventId });
  const attendees = e.data.attendees ?? [];
  // Best-effort: set "self" attendee response if present
  const updated = attendees.map(a => (a.self ? { ...a, responseStatus: response } : a));
  await client.events.patch({ calendarId, eventId, requestBody: { attendees: updated } });
}

