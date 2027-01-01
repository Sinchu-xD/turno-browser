---
"turno-browser": patch
---

The answer browser_solve_captcha gives for a solved checkbox now says where the widget sits among the checkboxes the browser found, as "widget 2 of 3 on the page". 0.32.0 answered "the first of 2" for a widget the identity's policy had moved to second place, and printed no count at all when one checkbox was left.
