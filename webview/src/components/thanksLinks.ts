/**
 * The addresses behind the heart - the menu carries only ids, the shell opens the address (see
 * App.openThanks). The feedback screen's card leads to the issue tracker (see Feedback).
 *
 * A module of their own, with nothing imported, on purpose. Thanks.tsx borrows from StatusBar, StatusBar
 * draws the feedback bubble from Feedback.tsx, and Feedback.tsx needs these addresses when it loads: kept
 * in Thanks.tsx they closed a circle of imports, and whichever file the bundle happened to evaluate first
 * decided whether the panel started or died on "THANKS_LINKS before initialization".
 *
 * Codeside: the star leads to Codeside's own GitHub; the original author's review and tip pages were removed.
 */
export const THANKS_LINKS: Readonly<Record<string, string>> = {
  github: 'https://github.com/GuillaumePiers/codeside-claude-code',
}

/** Where bugs and requests about Codeside go. */
export const ISSUES_URL = 'https://github.com/GuillaumePiers/codeside-claude-code/issues'
