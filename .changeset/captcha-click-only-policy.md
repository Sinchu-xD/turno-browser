---
"turno-browser": patch
---

browser_solve_captcha never clicks a checkbox whose kind the identity's policy disables, even when the click is the only path this browser has, and it says which `captcha:<kind>` entry did it. Its answer for a solved checkbox now names the widget by its place among every checkbox on the page, which a policy no longer moves: "the second of 2 on the page", not "the first of 1".
