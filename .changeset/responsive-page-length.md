---
"turno-browser": patch
---

The challenge detector reads an element's class from its own opening tag, so an earlier attribute containing text like ` class="` no longer takes its place. It also reads the widths at the edges of custom (`min-[Npx]`, `max-[Npx]`) and container breakpoints, so text shown only in a narrow range of widths counts toward a page's length. When there are more than 512 distinct class lists that depend on the width, it uses only the width at which the page was read; when the breakpoint edges add up to more than 32 widths, or past 100,000 elements whose class can hide at some width, it reads only the common widths.
