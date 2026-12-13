/**
 * The addresses behind the heart - the menu carries only ids, the shell opens the address (see
 * App.openThanks). The feedback screen's card leads to the issue tracker (see Feedback).
 *
 * A module of their own, with nothing imported, on purpose. Thanks.tsx borrows from StatusBar, StatusBar
 * draws the feedback bubble from Feedback.tsx, and Feedback.tsx needs these addresses when it loads: kept
 * in Thanks.tsx they closed a circle of imports, and whichever file the bundle happened to evaluate first
 * decided whether the panel started or died on "THANKS_LINKS before initialization".
 *
 * Codeside: the original author's GitHub, review and tip pages were removed from this fork.
 */
export const THANKS_LINKS: Readonly<Record<string, string>> = {}

/** Where bugs and requests about Codeside go. */
export const ISSUES_URL = 'https://gitlab.gpierson.fr/vscode/codeside-claude-code/-/issues'
