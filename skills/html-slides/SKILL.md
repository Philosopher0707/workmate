---
name: html-slides
description: Build a presentation as a single self-contained HTML file with keyboard navigation. Use when the user asks for slides, a deck, or a presentation.
---
# HTML slides

1. Agree the outline first: title, audience, 5–12 slides with one idea each. If the user gave material,
   build the outline from it; otherwise ask once with `ask_user` for the audience and length.
2. Write `slides/<name>.html` as ONE file (inline CSS and JS, no external requests except optional Google Fonts):
   - each slide is a `<section>` filling the viewport (16:9 area centred, letterboxed),
   - arrow keys / space / click move between slides; `#n` in the URL opens slide n; a small counter shows n/N,
   - large type (titles ≥ 44px, body ≥ 24px), at most ~30 words per slide, speaker notes in `<aside class="notes">` hidden by default (press N to toggle),
   - a print stylesheet that puts one slide per page so the user can save it as PDF.
3. Images: use ones the user supplied, or generate them with `image_gen` into `slides/img/`, or use simple
   inline SVG diagrams. Never hotlink random images.
4. Open the file with `read_file` to check it is complete, then `present_files` it.
