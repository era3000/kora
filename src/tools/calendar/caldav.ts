import type { CalendarConnectionConfig, CalendarEvent, CalendarEventInput, CalendarRef } from './types.js';

function basicAuth(username: string, password: string): string {
  return `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`;
}

function stripTrailingSlash(u: string): string {
  return u.endsWith('/') ? u.slice(0, -1) : u;
}

function extractBetween(s: string, start: string, end: string): string | null {
  const i = s.indexOf(start);
  if (i === -1) return null;
  const j = s.indexOf(end, i + start.length);
  if (j === -1) return null;
  return s.slice(i + start.length, j);
}

function parseIcsField(ics: string, field: string): string | null {
  const re = new RegExp(`^${field}[^:]*:(.*)$`, 'mi');
  const m = ics.match(re);
  return m ? String(m[1]).trim() : null;
}

function toIsoFromIcs(dt: string | null): string {
  if (!dt) return '';
  // DTSTART:20260602T093000Z
  const m = dt.match(/^(\d{4})(\d{2})(\d{2})T?(\d{2})?(\d{2})?(\d{2})?Z?$/);
  if (!m) return dt;
  const [, y, mo, d, hh = '00', mm = '00', ss = '00'] = m;
  return new Date(`${y}-${mo}-${d}T${hh}:${mm}:${ss}Z`).toISOString();
}

export async function caldavListCalendars(conn: CalendarConnectionConfig): Promise<CalendarRef[]> {
  const c = conn.credentials;
  if (c.provider !== 'caldav') throw new Error('Invalid caldav credentials');
  return [{
    id: c.calendarUrl,
    name: conn.displayName || 'CalDAV',
    provider: 'caldav',
    connectionId: conn.id,
  }];
}

export async function caldavListEvents(
  conn: CalendarConnectionConfig,
  calendarUrl: string,
  timeMinIso: string,
  timeMaxIso: string,
  limit = 50,
): Promise<CalendarEvent[]> {
  const c = conn.credentials;
  if (c.provider !== 'caldav') throw new Error('Invalid caldav credentials');

  const body = `<?xml version="1.0" encoding="UTF-8"?>
<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop>
    <d:getetag/>
    <c:calendar-data/>
  </d:prop>
  <c:filter>
    <c:comp-filter name="VCALENDAR">
      <c:comp-filter name="VEVENT">
        <c:time-range start="${timeMinIso.replace(/[-:]/g, '').replace('.000Z', 'Z')}" end="${timeMaxIso.replace(/[-:]/g, '').replace('.000Z', 'Z')}"/>
      </c:comp-filter>
    </c:comp-filter>
  </c:filter>
</c:calendar-query>`;

  const res = await fetch(calendarUrl, {
    method: 'REPORT',
    headers: {
      Authorization: basicAuth(c.username, c.password),
      Depth: '1',
      'Content-Type': 'application/xml; charset=utf-8',
    },
    body,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`CalDAV REPORT failed: ${res.status} ${text.slice(0, 200)}`);

  // Minimal parsing: split responses by <d:response>
  const responses = text.split(/<d:response[\s>]/i).slice(1);
  const events: CalendarEvent[] = [];
  for (const r of responses) {
    if (events.length >= limit) break;
    const href = extractBetween(r, '<d:href>', '</d:href>') || '';
    const ics = extractBetween(r, '<c:calendar-data>', '</c:calendar-data>') || '';
    const uid = parseIcsField(ics, 'UID') || href || `event-${events.length}`;
    const summary = parseIcsField(ics, 'SUMMARY') || '(no title)';
    const dtStart = toIsoFromIcs(parseIcsField(ics, 'DTSTART'));
    const dtEnd = toIsoFromIcs(parseIcsField(ics, 'DTEND'));
    events.push({
      id: uid,
      calendarId: calendarUrl,
      title: summary,
      startIso: dtStart,
      endIso: dtEnd,
      provider: 'caldav',
      connectionId: conn.id,
      raw: { href },
    });
  }
  return events;
}

export async function caldavGetEvent(conn: CalendarConnectionConfig, eventUrl: string): Promise<string> {
  const c = conn.credentials;
  if (c.provider !== 'caldav') throw new Error('Invalid caldav credentials');
  const res = await fetch(eventUrl, {
    headers: { Authorization: basicAuth(c.username, c.password) },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`CalDAV GET failed: ${res.status} ${text.slice(0, 200)}`);
  return text;
}

function buildIcs(input: CalendarEventInput, uid: string): string {
  const dtStart = input.startIso.replace(/[-:]/g, '').replace('.000Z', 'Z');
  const dtEnd = input.endIso.replace(/[-:]/g, '').replace('.000Z', 'Z');
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Kora//Calendar//EN',
    'BEGIN:VEVENT',
    `UID:${uid}`,
    `DTSTAMP:${new Date().toISOString().replace(/[-:]/g, '').replace('.000Z', 'Z')}`,
    `DTSTART:${dtStart}`,
    `DTEND:${dtEnd}`,
    `SUMMARY:${(input.title || '').replace(/\n/g, ' ')}`,
  ];
  if (input.description) lines.push(`DESCRIPTION:${input.description.replace(/\n/g, '\\n')}`);
  if (input.location) lines.push(`LOCATION:${input.location.replace(/\n/g, ' ')}`);
  lines.push('END:VEVENT', 'END:VCALENDAR');
  return lines.join('\r\n') + '\r\n';
}

export async function caldavCreateEvent(conn: CalendarConnectionConfig, input: CalendarEventInput): Promise<{ eventUrl: string; uid: string }> {
  const c = conn.credentials;
  if (c.provider !== 'caldav') throw new Error('Invalid caldav credentials');
  const uid = crypto.randomUUID();
  const base = stripTrailingSlash(input.calendarId || c.calendarUrl);
  const eventUrl = `${base}/${uid}.ics`;
  const ics = buildIcs(input, uid);
  const res = await fetch(eventUrl, {
    method: 'PUT',
    headers: {
      Authorization: basicAuth(c.username, c.password),
      'Content-Type': 'text/calendar; charset=utf-8',
    },
    body: ics,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`CalDAV PUT failed: ${res.status} ${text.slice(0, 200)}`);
  return { eventUrl, uid };
}

export async function caldavDeleteEvent(conn: CalendarConnectionConfig, eventUrl: string): Promise<void> {
  const c = conn.credentials;
  if (c.provider !== 'caldav') throw new Error('Invalid caldav credentials');
  const res = await fetch(eventUrl, { method: 'DELETE', headers: { Authorization: basicAuth(c.username, c.password) } });
  const text = await res.text();
  if (!res.ok) throw new Error(`CalDAV DELETE failed: ${res.status} ${text.slice(0, 200)}`);
}

