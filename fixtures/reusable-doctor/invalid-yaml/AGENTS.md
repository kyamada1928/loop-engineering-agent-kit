# Agent Instructions

## Project profile

- Project type: Node.js
- Package manager: npm

## Required commands

Use only the commands that exist for this repository:

- `install`: `npm ci`
- `lint`: `npm run lint`
- `test`: `npm test`
- `build`: `npm run build`

Do not invent missing scripts, test commands, or Simulator destinations. Prefer commands from `.agent-kit.yml`.

## Repository rules

- Do not push directly to `main`.
- Do not perform unrelated refactors.
- Stay within the issue or task scope.
- Do not modify `.env` files or secret values.
- Prefer small, reviewable changes.
- Prefer existing project conventions over introducing new patterns.

## Protected files

The following path patterns are protected. Do not modify them unless the task explicitly requires it and human review is expected:

- `.env*`
- `.github/workflows/**`
- `node_modules/**`
- `dist/**`
- `build/**`
- `coverage/**`


Writable path hints (still subject to protected paths, approval-required paths, and task scope):

- `src/**`
- `tests/**`
- `docs/**`
- `scripts/**`

## Definition of done

- Required commands that apply to the change pass locally when feasible.
- Changes stay within task scope.
- Protected paths and secrets remain untouched.
- Approval-required paths are unchanged unless a human explicitly approved the change.
- Numerical limits (repair attempts, changed files/lines, timeouts) are defined in `.agent-kit.yml` and must not be duplicated here.

## Configuration source

- Canonical machine-readable settings: `.agent-kit.yml`
- This file describes project-specific guidance for agents.
- When this file and `.agent-kit.yml` disagree on limits or paths, prefer `.agent-kit.yml`.
