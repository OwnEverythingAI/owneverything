# Agent instructions

Read and follow `CLAUDE.md` for this repository's working rules.

## Engineering approach

- Build for public, open-source contributors and agents: explicit code, clear
  names, small modules, and documented commands and extension points.
- Choose the simplest implementation that satisfies the current requirement.
  Add abstractions and dependencies only for a concrete need, not hypothetical
  future flexibility.
- Preserve module boundaries and validate inputs at system boundaries. Cover
  meaningful behavior with tests and keep setup and verification reproducible.
- Keep changes scoped and update nearby documentation when behavior changes.

## Attribution preference

Never add OpenAI, ChatGPT, Codex, or other AI-provider attribution to pull
request titles, descriptions, or commit messages. Do not add AI co-author
trailers, "Generated with" footers, badges, or similar credits. This applies
unless the user explicitly changes this preference.
