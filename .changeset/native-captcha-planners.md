---
"turno-browser": patch
---

turno-browser now carries `turno-captcha-core`, a Rust library of the planner functions its captcha solvers need (the move, the drag, the press and hold, the path along a polyline), exposed through an optional native addon. Each function has a TypeScript twin with the same result for the same seed, `TURNO_BROWSER_NATIVE=off` keeps the twins, a failure anywhere falls back to them for the session, and `turno browser doctor` says which is in use. No solver uses them yet, so nothing changes for anyone.
