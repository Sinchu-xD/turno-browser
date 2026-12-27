---
"turno-browser": minor
---

At `presence: balanced` the line of light that runs down to the target shows on the first action after each page load whose element is in view and that is not a step, for 320 ms just after the action's input (after typing, for a field), and only if that page is still there (a route change inside a single-page app is not a page load); a first action that fails leaves it to the next. Later actions show only Chrome's box. At every level the steps of `browser_batch`, of a replayed flow and of an act run draw no line, only the box.
