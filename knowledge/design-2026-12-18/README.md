# UI upgrade 2 (2026-12-18)

Owner, 2026-12-18: "use UI/UX skill and upgrade the design of workmate". The design is delegated
(plan/workflow.json goal, 2026-11-12: "design the UI ... as you think it should be"). Nodes `ui2-s1-system` …
`ui2-s4-ship`. Checkpoint before it: tag `checkpoint/2026-12-18/main-before-ui-upgrade-2`.

## Where the decisions come from

The UI UX Pro Max skill (`~/.claude/skills/use-ui-ux-pro-max-skill/references/ui-ux-pro-max-skill`):

- `search.py "AI agent desktop productivity tool developer chat workspace calm professional" --design-system`:
  style **Micro-interactions** (hover 50-100 ms, loading and success/error states), Inter-like type, blue primary.
- `--domain product "AI chatbot assistant agent"`: AI/Chatbot Platform → **AI-Native UI + Minimalism**, palette
  **neutral + one AI accent (indigo)**.
- `--domain style "AI native chat conversational"`: minimal chrome, input always visible, context cards with an
  accent edge, AI answers distinct from user messages (user messages aligned right, tinted).
- `--domain ux`: active nav state highlighted, visible focus rings, empty states with an action, z-index scale,
  skeleton or spinner for waits.
- The skill's priority list (`.claude/skills/ui-ux-pro-max/SKILL.md`): AA contrast, focus states, 150-300 ms motion
  with reduced-motion respected, SVG icons (no emoji), semantic tokens instead of raw hex, one primary action per
  screen, tabular figures for numbers.

Our own adaptation: no web fonts (local-first app, nothing fetched; the system font is SF Pro on macOS, which Inter
imitates); warm neutrals replaced by neutral zinc greys that sit better with an indigo accent; every class and id the
browser checks use stays.

## Decisions

| Area | Before | After |
|---|---|---|
| Accent | blue `#2a66d0` | indigo `#4f46e5` (dark `#8b93ff`); owner picked it over blue and teal on 2026-12-18 (review.html) |
| Surfaces | one warm grey for page and sidebar | canvas, a darker sidebar surface, white panels; 3 shadow levels |
| Shape | radii 6-14 mixed | radius scale 6 / 10 / 14 / 18 |
| Type | 14 px everywhere, many 10.5-11 px labels | answers 15 px / 1.6; chrome 13-14 px; nothing under 11 px; tabular figures for numbers |
| Motion | none on controls | 120-200 ms hover/press/sheet transitions; off under reduced motion |
| Focus | browser default, removed on some controls | one accent focus ring on every control |
| Sidebar | title with two links, filled New task | brand mark; Accounts and Settings as labelled lines in the foot; quiet New task; active task raised |
| Top bar | folder · model | task title, then folder · model |
| Empty state | heading and four text chips | greeting and four suggestion cards with icons |
| Conversation | user message in a bordered box | user bubble aligned right, tinted; steps as a timeline; one card style |
| Composer | flat box with run bar and task list stacked above | raised composer with a focus ring; run bar and task list join it |
| Workspace sheet | enable/disable links | switches |
| Bug | composer `.who` style drew a pill around each account in the Accounts sheet | scoped to the composer |

## Checks

`npm test` (contrast of every state colour, both themes, `test/ui-tokens-icons.test.js`), every
`scripts/ui-check-*.mjs`, `npm run audit:security`, and the pictures from `scripts/ui-shots.mjs` (before: tag above).
