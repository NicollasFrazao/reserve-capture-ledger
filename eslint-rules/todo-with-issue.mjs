/**
 * Local ESLint rule: deferred work names its issue.
 *
 * Every to-do or fix-me marker in a comment reads as the marker, the issue
 * number in parentheses and a colon, as in the conventions: `TODO(#12): ...`.
 * Deferred work without an issue is invisible to planning.
 *
 * It replaces `sonarjs/todo-tag` and `sonarjs/fixme-tag`, which reject the
 * marker even when it names its issue. Only the upper-case words are markers:
 * "todo" in prose is a word.
 */

/** A marker word, wherever it appears in a comment. */
const MARKER = /\b(TODO|FIXME)\b/g;

/** What must follow a marker: the issue number in parentheses, then a colon. */
const ISSUE_REFERENCE = /^\(#\d+\):/;

/** @type {import('eslint').Rule.RuleModule} */
export default {
  meta: {
    type: 'suggestion',
    docs: { description: 'Require every TODO and FIXME comment to name its issue, as `TODO(#N): ...`' },
    schema: [],
    messages: {
      missingIssue: '{{marker}} names its issue: write `{{marker}}(#N): ...`.',
    },
  },

  create(context) {
    const sourceCode = context.sourceCode;

    return {
      Program() {
        for (const comment of sourceCode.getAllComments()) {
          for (const match of comment.value.matchAll(MARKER)) {
            const rest = comment.value.slice(match.index + match[0].length);

            if (!ISSUE_REFERENCE.test(rest)) {
              context.report({ loc: comment.loc, messageId: 'missingIssue', data: { marker: match[0] } });
            }
          }
        }
      },
    };
  },
};
