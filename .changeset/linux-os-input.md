---
"turno-browser": minor
"turno-cli": patch
---

On Linux, use `turno-browser set <id> --os-input on` to play humanized pointer and keyboard actions through turno-input when the server starts its own Xvfb for Chrome. The setting is off by default. `turno-browser doctor` reports availability and `turno help environment` lists the server override.

When a person takes over during a drag, turno-browser pauses the agent and reports the interruption once. Scrolling preserves any pending notice that the mouse button was released.
