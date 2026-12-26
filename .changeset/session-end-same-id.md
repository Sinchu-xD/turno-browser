---
"turno-browser": patch
---

A session that ended and calls again with the same id (its `exclusive` lease came back to it) now waits for its end to finish first, instead of losing its tabs in the middle of that call with `No open tabs`.
