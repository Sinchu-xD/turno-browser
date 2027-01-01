---
"turno-browser": patch
---

browser_solve_captcha says two refusals more plainly. A solver that cannot be built, because its key is not in the store, now reads "the captcha was not handed to a solver: `<reason>`. Hand it to the person with browser_request_human." A local check held back by the identity's policy names the entry that did it, `captcha:<kind>`, instead of only the switch whose name sits beside it.
