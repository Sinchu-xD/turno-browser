---
"turno-browser": patch
---

browser_login fills a username or one-time code field that only its autocomplete names (a text input whose name says neither), where before the fill timed out on it. Each value goes into the element found for it, however the page moves the fields while they are typed. A username, password or code input the page replaced is found again as before, when exactly one input of its kind is left for it; otherwise the call stops and empties what it filled, as it now also does when a fill fails partway.
