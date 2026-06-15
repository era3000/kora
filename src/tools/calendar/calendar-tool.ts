import type { ToolDefinition } from '../../core/types.js';
import type { ToolExecutionContext } from '../index.js';
import { CalendarManager } from './manager.js';
import type { CalendarConnectionConfig, CalendarEventInput } from './types.js';
import { buildGoogleCalendarClient, googleCreateEvent, googleDeleteEvent, googleGetEvent, googleListCalendars, googleListEvents, googleRespondToEvent, googleUpdateEvent } from './google.js';
import { caldavCreateEvent, caldavDeleteEvent, caldavGetEvent, caldavListCalendars, caldavListEvents } from './caldav.js';

const SCOPE = 'calendar-tool';

export type CalendarToolContext = {
  calendarManager: CalendarManager;
};

function requireCalendar(ctx: ToolExecutionContext): CalendarToolContext {
  if (!ctx.calendarManager) throw new Error('Calendar tool not available');
  return { calendarManager: ctx.calendarManager };
}

function pickConnection(conns: CalendarConnectionConfig[], connectionId?: string): CalendarConnectionConfig {
  if (connectionId) {
    const c = conns.find(x => x.id === connectionId);
    if (!c) throw new Error(`Calendar connection not found: ${connectionId}`);
    return c;
  }
  if (conns.length === 0) throw new Error('No calendar connections configured for this workspace');
  return conns[0];
}

export const calendarToolDefinitions: ToolDefinition[] = [
  {
    name: 'calendar_list_calendars',
    description: 'List calendars available for the connected calendar provider.',
    parameters: { type: 'object', properties: { connection_id: { type: 'string' } } },
  },
  {
    name: 'calendar_list_events',
    description: 'List events in a calendar within a time range.',
    parameters: {
      type: 'object',
      required: ['time_min', 'time_max'],
      properties: {
        connection_id: { type: 'string' },
        calendar_id: { type: 'string' },
        time_min: { type: 'string', description: 'ISO timestamp' },
        time_max: { type: 'string', description: 'ISO timestamp' },
        limit: { type: 'number' },
      },
    },
  },
  {
    name: 'calendar_get_event',
    description: 'Get an event by id.',
    parameters: {
      type: 'object',
      required: ['event_id'],
      properties: {
        connection_id: { type: 'string' },
        calendar_id: { type: 'string' },
        event_id: { type: 'string' },
      },
    },
  },
  {
    name: 'calendar_create_event',
    description: 'Create a new calendar event.',
    parameters: {
      type: 'object',
      required: ['title', 'start_iso', 'end_iso'],
      properties: {
        connection_id: { type: 'string' },
        calendar_id: { type: 'string' },
        title: { type: 'string' },
        description: { type: 'string' },
        location: { type: 'string' },
        start_iso: { type: 'string' },
        end_iso: { type: 'string' },
        attendees: { type: 'array', items: { type: 'string' } },
      },
    },
  },
  {
    name: 'calendar_update_event',
    description: 'Update an existing event.',
    parameters: {
      type: 'object',
      required: ['calendar_id', 'event_id'],
      properties: {
        connection_id: { type: 'string' },
        calendar_id: { type: 'string' },
        event_id: { type: 'string' },
        title: { type: 'string' },
        description: { type: 'string' },
        location: { type: 'string' },
        start_iso: { type: 'string' },
        end_iso: { type: 'string' },
        attendees: { type: 'array', items: { type: 'string' } },
      },
    },
  },
  {
    name: 'calendar_delete_event',
    description: 'Delete an event.',
    parameters: {
      type: 'object',
      required: ['calendar_id', 'event_id'],
      properties: {
        connection_id: { type: 'string' },
        calendar_id: { type: 'string' },
        event_id: { type: 'string' },
      },
    },
  },
  {
    name: 'calendar_respond_to_event',
    description: 'Respond to an invitation (accept/decline/tentative).',
    parameters: {
      type: 'object',
      required: ['calendar_id', 'event_id', 'response'],
      properties: {
        connection_id: { type: 'string' },
        calendar_id: { type: 'string' },
        event_id: { type: 'string' },
        response: { type: 'string', enum: ['accepted', 'declined', 'tentative'] },
      },
    },
  },
  {
    name: 'calendar_suggest_time',
    description: 'Suggest a free time slot in a calendar in a range.',
    parameters: {
      type: 'object',
      required: ['time_min', 'time_max', 'duration_minutes'],
      properties: {
        connection_id: { type: 'string' },
        calendar_id: { type: 'string' },
        time_min: { type: 'string' },
        time_max: { type: 'string' },
        duration_minutes: { type: 'number' },
      },
    },
  },
];

export async function handleCalendarTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ToolExecutionContext,
): Promise<string> {
  const { calendarManager } = requireCalendar(ctx);
  const conns = await calendarManager.listForWorkspace(ctx.workspaceId);
  const conn = pickConnection(conns, args.connection_id as string | undefined);

  if (name === 'calendar_list_calendars') {
    if (!conn.permissions.read) return JSON.stringify({ ok: false, error: 'Calendar read permission not granted' });
    if (conn.provider === 'google') {
      const global = calendarManager.getGoogleOAuth();
      const refresh = (conn.credentials.provider === 'google') ? conn.credentials.refreshToken : '';
      const client = buildGoogleCalendarClient(global, refresh);
      const calendars = await googleListCalendars(conn, client);
      return JSON.stringify({ ok: true, connectionId: conn.id, calendars });
    }
    const calendars = await caldavListCalendars(conn);
    return JSON.stringify({ ok: true, connectionId: conn.id, calendars });
  }

  if (name === 'calendar_list_events') {
    if (!conn.permissions.read) return JSON.stringify({ ok: false, error: 'Calendar read permission not granted' });
    const timeMin = String(args.time_min);
    const timeMax = String(args.time_max);
    const limit = args.limit ? Number(args.limit) : 50;
    const calendarId = (args.calendar_id as string | undefined) || (conn.provider === 'google' ? 'primary' : (conn.credentials as any).calendarUrl);

    if (conn.provider === 'google') {
      const global = calendarManager.getGoogleOAuth();
      const refresh = (conn.credentials.provider === 'google') ? conn.credentials.refreshToken : '';
      const client = buildGoogleCalendarClient(global, refresh);
      const events = await googleListEvents(conn, client, calendarId, timeMin, timeMax, limit);
      return JSON.stringify({ ok: true, connectionId: conn.id, calendarId, events });
    }
    const events = await caldavListEvents(conn, calendarId, timeMin, timeMax, limit);
    return JSON.stringify({ ok: true, connectionId: conn.id, calendarId, events });
  }

  if (name === 'calendar_get_event') {
    if (!conn.permissions.read) return JSON.stringify({ ok: false, error: 'Calendar read permission not granted' });
    const calendarId = (args.calendar_id as string | undefined) || (conn.provider === 'google' ? 'primary' : (conn.credentials as any).calendarUrl);
    const eventId = String(args.event_id);
    if (conn.provider === 'google') {
      const global = calendarManager.getGoogleOAuth();
      const refresh = (conn.credentials.provider === 'google') ? conn.credentials.refreshToken : '';
      const client = buildGoogleCalendarClient(global, refresh);
      const event = await googleGetEvent(conn, client, calendarId, eventId);
      return JSON.stringify({ ok: true, connectionId: conn.id, calendarId, event });
    }
    // For CalDAV, calendar_id is treated as URL; event_id is expected to be the full event URL or UID. We support URL.
    const eventUrl = eventId.startsWith('http') ? eventId : `${String(calendarId).replace(/\/+$/, '')}/${eventId}.ics`;
    const ics = await caldavGetEvent(conn, eventUrl);
    return JSON.stringify({ ok: true, connectionId: conn.id, calendarId, event: { id: eventId, calendarId, provider: 'caldav', connectionId: conn.id, ics } });
  }

  if (name === 'calendar_create_event') {
    if (!conn.permissions.write) return JSON.stringify({ ok: false, error: 'Calendar write permission not granted' });
    const input: CalendarEventInput = {
      calendarId: (args.calendar_id as string | undefined),
      title: String(args.title),
      description: (args.description as string | undefined),
      location: (args.location as string | undefined),
      startIso: String(args.start_iso),
      endIso: String(args.end_iso),
      attendees: (args.attendees as string[] | undefined),
    };
    if (conn.provider === 'google') {
      const global = calendarManager.getGoogleOAuth();
      const refresh = (conn.credentials.provider === 'google') ? conn.credentials.refreshToken : '';
      const client = buildGoogleCalendarClient(global, refresh);
      const created = await googleCreateEvent(conn, client, input);
      return JSON.stringify({ ok: true, connectionId: conn.id, ...created });
    }
    const created = await caldavCreateEvent(conn, input);
    return JSON.stringify({ ok: true, connectionId: conn.id, calendarId: input.calendarId || (conn.credentials as any).calendarUrl, ...created });
  }

  if (name === 'calendar_update_event') {
    if (!conn.permissions.write) return JSON.stringify({ ok: false, error: 'Calendar write permission not granted' });
    const calendarId = String(args.calendar_id);
    const eventId = String(args.event_id);
    if (conn.provider === 'google') {
      const global = calendarManager.getGoogleOAuth();
      const refresh = (conn.credentials.provider === 'google') ? conn.credentials.refreshToken : '';
      const client = buildGoogleCalendarClient(global, refresh);
      await googleUpdateEvent(conn, client, calendarId, eventId, {
        calendarId,
        title: args.title as string | undefined,
        description: args.description as string | undefined,
        location: args.location as string | undefined,
        startIso: args.start_iso as string | undefined,
        endIso: args.end_iso as string | undefined,
        attendees: args.attendees as string[] | undefined,
      });
      return JSON.stringify({ ok: true, connectionId: conn.id });
    }
    return JSON.stringify({ ok: false, error: 'CalDAV update_event not implemented yet (use delete + create for now).' });
  }

  if (name === 'calendar_delete_event') {
    if (!conn.permissions.write) return JSON.stringify({ ok: false, error: 'Calendar write permission not granted' });
    const calendarId = String(args.calendar_id);
    const eventId = String(args.event_id);
    if (conn.provider === 'google') {
      const global = calendarManager.getGoogleOAuth();
      const refresh = (conn.credentials.provider === 'google') ? conn.credentials.refreshToken : '';
      const client = buildGoogleCalendarClient(global, refresh);
      await googleDeleteEvent(conn, client, calendarId, eventId);
      return JSON.stringify({ ok: true, connectionId: conn.id });
    }
    const eventUrl = eventId.startsWith('http') ? eventId : `${String(calendarId).replace(/\/+$/, '')}/${eventId}.ics`;
    await caldavDeleteEvent(conn, eventUrl);
    return JSON.stringify({ ok: true, connectionId: conn.id });
  }

  if (name === 'calendar_respond_to_event') {
    if (!conn.permissions.write) return JSON.stringify({ ok: false, error: 'Calendar write permission not granted' });
    const calendarId = String(args.calendar_id);
    const eventId = String(args.event_id);
    const response = args.response as 'accepted' | 'declined' | 'tentative';
    if (conn.provider === 'google') {
      const global = calendarManager.getGoogleOAuth();
      const refresh = (conn.credentials.provider === 'google') ? conn.credentials.refreshToken : '';
      const client = buildGoogleCalendarClient(global, refresh);
      await googleRespondToEvent(conn, client, calendarId, eventId, response);
      return JSON.stringify({ ok: true, connectionId: conn.id });
    }
    return JSON.stringify({ ok: false, error: 'CalDAV respond_to_event is not supported in this implementation.' });
  }

  if (name === 'calendar_suggest_time') {
    if (!conn.permissions.read) return JSON.stringify({ ok: false, error: 'Calendar read permission not granted' });
    const calendarId = (args.calendar_id as string | undefined) || (conn.provider === 'google' ? 'primary' : (conn.credentials as any).calendarUrl);
    const timeMin = new Date(String(args.time_min));
    const timeMax = new Date(String(args.time_max));
    const durationMin = Number(args.duration_minutes);
    if (isNaN(timeMin.getTime()) || isNaN(timeMax.getTime()) || durationMin <= 0) {
      return JSON.stringify({ ok: false, error: 'Invalid time range or duration' });
    }
    const events = conn.provider === 'google'
      ? await (async () => {
        const global = calendarManager.getGoogleOAuth();
        const refresh = (conn.credentials.provider === 'google') ? conn.credentials.refreshToken : '';
        const client = buildGoogleCalendarClient(global, refresh);
        return googleListEvents(conn, client, calendarId, timeMin.toISOString(), timeMax.toISOString(), 250);
      })()
      : await caldavListEvents(conn, calendarId, timeMin.toISOString(), timeMax.toISOString(), 250);

    const busy = events
      .map(e => ({ start: new Date(e.startIso).getTime(), end: new Date(e.endIso).getTime() }))
      .filter(b => !isNaN(b.start) && !isNaN(b.end) && b.end > b.start)
      .sort((a, b) => a.start - b.start);

    const durationMs = durationMin * 60 * 1000;
    let cursor = timeMin.getTime();
    for (const b of busy) {
      if (cursor + durationMs <= b.start) {
        return JSON.stringify({ ok: true, connectionId: conn.id, calendarId, suggested: { startIso: new Date(cursor).toISOString(), endIso: new Date(cursor + durationMs).toISOString() } });
      }
      if (b.end > cursor) cursor = b.end;
      if (cursor > timeMax.getTime()) break;
    }
    if (cursor + durationMs <= timeMax.getTime()) {
      return JSON.stringify({ ok: true, connectionId: conn.id, calendarId, suggested: { startIso: new Date(cursor).toISOString(), endIso: new Date(cursor + durationMs).toISOString() } });
    }
    return JSON.stringify({ ok: false, error: 'No free slot found in the requested range' });
  }

  return JSON.stringify({ ok: false, error: `Unknown calendar tool: ${name}` });
}

