// Synthetic secret-shaped fixtures, composed at run time from fragments so no
// committed line holds a full token shape. The composed values still match the
// product redactor; tests feed these to it and assert against these constants.
export const FAKE_SLACK_BOT_SHORT = ['xoxb', '-1234567890-abcdefghij'].join('');
export const FAKE_ANTHROPIC_KEY = ['sk-ant', '-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG'].join('');
// The prefix of FAKE_ANTHROPIC_KEY the leak assertion checks for (49 chars of it).
export const FAKE_ANTHROPIC_KEY_PREFIX = ['sk-ant', '-api03-abcdefghijklmnopqrstuvwxyz0123456789'].join('');
