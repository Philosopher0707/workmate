---
name: skill-creator
description: Create a new WorkMate skill from a workflow the user describes or one you just completed together. Use when the user says "make this a skill", "remember how to do this", or asks for a new skill.
---
# Creating a skill

A skill is a folder with a `SKILL.md`: front matter (`name`, `description`) and instructions the agent follows.

1. Capture the workflow: the trigger (when should it be used?), the inputs, the steps that worked, the checks
   that proved the result, and the mistakes to avoid. Ask with `ask_user` only for what you cannot infer.
2. Choose a short kebab-case name. Write the description so it says what the skill does AND when to use it;
   that sentence is what decides whether the skill is picked later.
3. Write the instructions as numbered steps with concrete commands and file names. Put long reference material
   or scripts in files next to SKILL.md (`scripts/`, `references/`) and point to them.
4. Save it in a scratch folder in the workspace (e.g. `skill-drafts/<name>/`), then install it with
   `skill_install` (source = that folder; level user unless the user wants it only for this project).
   Show the user the audit result.
5. Tell the user how to trigger it and offer to test it on a real example.
