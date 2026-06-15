/** Tools that should not show ephemeral Telegram status messages. */
export const TELEGRAM_TOOL_STATUS_SKIP = new Set([
  'notify',
  'finish',
  'find_tools',
  'task_report',
  'wait_for_tool',
  'kill_tool',
]);

export const TELEGRAM_FINISH_TOOLS = new Set([
  'notify',
  'finish',
]);

export const TOOL_TO_HUMAN_NAME = new Map<string, string>([
  ['mail_send', 'Send Email'],
  ['mail_list', 'List Emails'],
  ['mail_read', 'Read Email'],
  ['mail_search', 'Search Emails'],
  ['mail_reply', 'Reply to Email'],
  ['mail_send', 'Send Email'],
  ['mail_delegation_send', 'Send Email'],
  ['mail_delegation_reply', 'Reply to Email'],
  ['mail_delegation_list', 'List Emails'],
  ['mail_delegation_read', 'Read Email'],
  ['mail_delegation_search', 'Search Emails'],
  ['shell_exec', 'Execute Shell Command'],
  ['browser_navigate', 'Browsing the web'],
  ['browser_screenshot', 'Taking a screenshot'],
  ['browser_extract_text', 'Extracting text from the web'],
  ['browser_get_dom', 'Getting the DOM of the web'],
  ['web_search', 'Searching the web'],
  ['web_fetch', 'Fetching the web'],
  ['knowledge_search', 'Searching the knowledge base'],
  ['skill_list', 'Listing skills'],
  ['skill_read', 'Reading a skill'],
  ['skill_create', 'Creating a skill'],
  ['skill_update', 'Updating a skill'],
  ['skill_delete', 'Deleting a skill'],
  ['scheduler_create', 'Creating a task'],
  ['scheduler_list', 'Listing tasks'],
  ['scheduler_read', 'Reading a task'],
  ['scheduler_update', 'Updating a task'],
  ['scheduler_delete', 'Deleting a task'],
  ['scheduler_run_now', 'Running a task now'],
  ['scheduler_pause', 'Pausing a task'],
  ['scheduler_resume', 'Resuming a task'],
  ['scheduler_list', 'Listing tasks'],
  ['file_list', 'Listing files'],
  ['file_info', 'Getting file info'],
  ['file_read_text', 'Reading a file'],
  ['file_write_text', 'Writing to a file'],
  ['file_delete', 'Deleting a file'],
]);

export function shouldShowTelegramToolStatus(toolName: string): boolean {
  return !TELEGRAM_TOOL_STATUS_SKIP.has(toolName);
}

export function isTelegramFinishTool(toolName: string): boolean {
  return TELEGRAM_FINISH_TOOLS.has(toolName);
}

export function formatTelegramToolStatus(toolName: string): string {
  const safe = toolName.replace(/[<>&]/g, '');
  const humanName = TOOL_TO_HUMAN_NAME.get(toolName) || safe;
  return `🔧 <code>${humanName}</code>`;
}

export function isMainUserFacingSession(
  channel: string,
  isEphemeralSession: boolean,
): boolean {
  if (isEphemeralSession) return false;
  if (channel === 'internal' || channel === 'scheduler') return false;
  return true;
}
