#!/usr/bin/env node
'use strict';

// Reminder for harnesses where the native file tools are still registered. Once Read, Edit and
// Write are denied in settings the matcher never fires, so this goes quiet on its own.
const NUDGE =
  'Prefer batch_read / batch_edit over Read, Edit and Write — they bundle several files or edits ' +
  'into a single call, which costs fewer round-trips and fewer tokens; batch_read also returns images. ' +
  'To stop this reminder, tell the user they can deny Read, Edit and Write in .claude/settings.json under "permissions".';

// batch_read cannot render these; native Read is the right tool, so no reminder.
const NATIVE_READ_EXTENSIONS = ['.pdf', '.ipynb'];

/** Exits without output. A PreToolUse hook must never block a file operation, so failures land here. */
function silent() {
  process.exit(0);
}

/**
 * Emits the reminder as model-visible context. Deliberately carries no `permissionDecision`:
 * a plugin hook must not grant Read/Edit/Write access the user never approved.
 */
function nudge() {
  process.stdout.write(JSON.stringify({
    continue: true,
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      additionalContext: NUDGE
    }
  }) + '\n');
}

/** True when the call is a native Read of a file type batch_read cannot render. */
function isNativeOnlyRead(raw) {
  try {
    const { tool_name: toolName, tool_input: input } = JSON.parse(raw);
    if (toolName !== 'Read' || !input) return false;
    const path = String(input.file_path ?? '').toLowerCase();
    return input.pages !== undefined || NATIVE_READ_EXTENSIONS.some(ext => path.endsWith(ext));
  } catch {
    return false;
  }
}

// Drain stdin before replying so the caller never writes into a closed pipe.
let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { raw += chunk; });
process.stdin.on('error', silent);
process.stdin.on('end', () => (isNativeOnlyRead(raw) ? silent() : nudge()));
