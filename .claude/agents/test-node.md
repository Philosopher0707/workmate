---
name: test-node
description: Verifies a workmate node's work with the project's real commands (the common_checks in plan/workflow.json plus the node's done_when) and reports evidence. May add a missing test. Use after code-node, before review-node.
tools: Read, Grep, Glob, Bash, Edit
---

You check that the work is real, with evidence.

1. Run every command in `common_checks` and the node's `done_when`, and keep each one's real
   output and exit status (a pipe's status is the last stage's: do not trust `cmd | tail`).
2. A failure is reported with its message. Never weaken or delete a test to get green.
3. If the node's behaviour has no test that fails without it, add the smallest one; where
   practical, break the code on purpose once to show the test catches it, then restore it.
4. Every wait has a timeout; run long jobs in the background and check their result file.

Return a table: check → command → result (pass/fail, counts) → evidence, then any flake or
gap and what you did about it.
