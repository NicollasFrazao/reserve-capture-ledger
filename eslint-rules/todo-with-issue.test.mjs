import { ruleTester } from './rule-tester.mjs';
import rule from './todo-with-issue.mjs';

/** Builds a line comment above a declaration. */
function lineComment(text) {
  return `// ${text}\nexport const value = 1;\n`;
}

/** Builds a block comment above a declaration. */
function blockComment(text) {
  return `/*\n * ${text}\n */\nexport const value = 1;\n`;
}

ruleTester.run('todo-with-issue', rule, {
  valid: [
    { name: 'a TODO that names its issue', code: lineComment('TODO(#12): flush on exit.') },
    { name: 'a FIXME that names its issue', code: lineComment('FIXME(#3): drop the retry.') },
    { name: 'a block comment that names its issue', code: blockComment('TODO(#7): bound the queue.') },
    { name: 'two markers, each with its issue', code: lineComment('TODO(#1): one. FIXME(#2): two.') },
    { name: 'lower-case prose is not a marker', code: lineComment('the todo list of the caller') },
    { name: 'a word that contains the marker is not one', code: lineComment('TODOS and FIXMES are words') },
    { name: 'a marker in a string is not a comment', code: "export const text = 'TODO: later';\n" },
  ],
  invalid: [
    {
      name: 'a TODO without its issue',
      code: lineComment('TODO: flush on exit.'),
      errors: [{ messageId: 'missingIssue', data: { marker: 'TODO' } }],
    },
    {
      name: 'an issue number without the hash',
      code: lineComment('TODO(12): flush on exit.'),
      errors: [{ messageId: 'missingIssue', data: { marker: 'TODO' } }],
    },
    {
      name: 'a FIXME with no issue at all',
      code: lineComment('FIXME later'),
      errors: [{ messageId: 'missingIssue', data: { marker: 'FIXME' } }],
    },
    {
      name: 'an issue without the colon',
      code: lineComment('TODO(#12) flush on exit.'),
      errors: [{ messageId: 'missingIssue', data: { marker: 'TODO' } }],
    },
    {
      name: 'a block comment without its issue',
      code: blockComment('FIXME: drop the retry.'),
      errors: [{ messageId: 'missingIssue', data: { marker: 'FIXME' } }],
    },
    {
      name: 'every marker without its issue is reported',
      code: lineComment('TODO(#1): one. TODO: two.'),
      errors: [{ messageId: 'missingIssue', data: { marker: 'TODO' } }],
    },
  ],
});
