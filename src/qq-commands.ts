// Both the QQ handler and the composer distinguish commands from model turns.
export const scheduleCommands = ['/remind', '/schedule', '/reminders', '/cancel-reminder'];
export const qqCommands = new Set(['/new', '/reset', '/clear', '/stop', '/model', '/preset', '/effort', '/compact', '/unarchive', '/restore',
  '/bot-status', '/bot-queue', '/bot-cancel', '/bot-retry', '/bot-ping', '/bot-version', '/bot-me', '/bot-help', '/answer',
  ...scheduleCommands]);
