export type CalendarProvider = 'google' | 'caldav';

export interface CalendarConnectionPermissions {
  read: boolean;
  write: boolean;
}

export interface GoogleCalendarCredentials {
  refreshToken: string;
  email?: string;
}

export interface CalDavCredentials {
  baseUrl: string;
  username: string;
  password: string;
  /**
   * CalDAV calendar collection URL (ends with a trailing slash typically).
   * We keep it explicit to avoid implementing full discovery.
   */
  calendarUrl: string;
}

export type CalendarConnectionCredentials =
  | ({ provider: 'google' } & GoogleCalendarCredentials)
  | ({ provider: 'caldav' } & CalDavCredentials);

export interface CalendarConnectionConfig {
  id: string;
  workspaceId: string;
  provider: CalendarProvider;
  displayName: string;
  credentials: CalendarConnectionCredentials;
  permissions: CalendarConnectionPermissions;
  createdAt: string;
}

export interface CalendarRef {
  id: string;
  name: string;
  primary?: boolean;
  provider: CalendarProvider;
  connectionId: string;
}

export interface CalendarEventInput {
  calendarId?: string;
  title: string;
  description?: string;
  location?: string;
  startIso: string;
  endIso: string;
  attendees?: string[];
}

export interface CalendarEvent {
  id: string;
  calendarId: string;
  title: string;
  description?: string;
  location?: string;
  startIso: string;
  endIso: string;
  attendees?: Array<{ email: string; responseStatus?: string }>;
  provider: CalendarProvider;
  connectionId: string;
  raw?: Record<string, unknown>;
}

