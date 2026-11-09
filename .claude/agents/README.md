# Agent graph for workmate

```
planner                  picks the next node of plan/workflow.json, returns a dispatch plan
  ├── research-node      evidence the repo does not hold → knowledge/
  ├── code-node          one change + the test that proves it
  ├── test-node          the project's real checks; evidence table
  └── review-node        read-only review of the node's diff; findings with file:line
```

Subagents cannot start other subagents, so the main session runs the loop:

1. `planner` → dispatch plan for the first ready node (or the one question for the owner).
2. For each step, the main session calls the named node with the step's inputs.
3. `test-node` after the code steps; `review-node` last. Findings go back to `code-node`
   until review has none (at most 3 rounds, then `workflow.py block <id> <reason>` and
   report to the owner).
4. `python3 scripts/workflow.py done <id>`, commit if gate `commit` is approved, update
   CONTEXT.md / AGENTS_LEARNING.md, regenerate plan/WORKFLOW.md, then back to 1.

Gates (the owner's decisions) are in `plan/workflow.json`; nothing runs past an unapproved one.
Created from ~/SKILLS/engineering-workflow/assets/project-graph.
