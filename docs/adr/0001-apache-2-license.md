# 0001. Apache 2.0 license

- **Status:** Accepted
- **Date:** 2026-10-27

## Context

The platform will be published as open source. The commercial model is a
managed hosting service and an engineering team that customizes and maintains
the software. The software itself is not the moat; the ongoing work is. The
license needs to maximize adoption and trust with technical founders and with
enterprise legal teams, while protecting the project name.

## Options considered

1. **MIT.** Shortest permissive license. No patent grant, no trademark clause.
   Enterprise legal teams accept it but often ask about patents.
2. **Apache 2.0.** Permissive, with an explicit patent grant from every
   contributor, a patent-retaliation clause, a trademark reservation, and a
   requirement to note modified files. Longer, but the default for
   infrastructure projects that want enterprise adoption.
3. **AGPL 3.0.** Copyleft that also covers network use. Protects against hosted
   competitors, but complicates per-customer private customizations and makes
   permissive-licensed ecosystems hesitant to depend on us.
4. **Source-available (BSL and similar).** Not open source. Conflicts with the
   ownership promise.

## Decision

Apache License 2.0 for all code in this repository. Contributions are accepted
under the Developer Certificate of Origin (sign-off), not a CLA.

## Consequences

- Anyone, including competitors, may host or sell the software. We accept this
  because the business is the service, not the code.
- Contributors grant a patent license for their contributions, which protects
  every user of the platform.
- The project name and marks are not licensed. Forks must rebrand.
- We cannot copy code from AGPL projects (several open-source CRMs and project
  tools) into this repository. We may study their behaviour and build our own.
- A `NOTICE` file must be maintained and modified third-party files must carry
  a change notice.
