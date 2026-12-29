---
"turno-browser": minor
"turno-cli": patch
---

On Linux, use `turno-browser set <id> --os-input on` to play humanized pointer and keyboard actions through turno-input when the server starts its own Xvfb for Chrome. The setting is off by default. `turno-browser doctor` reports availability and `turno help environment` lists the server override.

When a person takes over during a drag, turno-browser pauses the agent and reports the interruption once, including between tools. A late mouse up leaves the person's pointer and buttons alone. If turno-input exits during a drag, the next move or mouse up reports the lost drag. Scrolling preserves that notice.
