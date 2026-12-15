# Security Policy

## Supported Versions

Security updates are provided for the latest minor release line of OwnEverything.

| Version | Supported |
| --- | --- |
| `0.6.x` | Yes |
| `< 0.6.0` | No — please upgrade to `0.6.x` |

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues, discussions, or pull requests.**

Instead, report vulnerabilities privately through one of these channels:

1. **GitHub Private Vulnerability Reporting (Preferred):** Use the **Security → Report a vulnerability** tab on [`OwnEverythingAI/owneverything`](https://github.com/OwnEverythingAI/owneverything/security/advisories/new).
2. **Email:** Send details to [`support@owneverything.ai`](mailto:support@owneverything.ai) with the subject line `[SECURITY] <short summary>`.

Please include:

- A clear description of the vulnerability and its potential impact.
- Step-by-step reproduction instructions or a minimal proof of concept.
- The affected OwnEverything version, deployment mode (local, Docker, Render, or OwnEverything Cloud), and relevant configuration.

## Response Timeline

- **Acknowledgement:** Within **48 hours** of receipt.
- **Initial Triage & Remediation Plan:** Within **7 days**.
- **Coordinated Disclosure:** We aim to resolve confirmed vulnerabilities promptly and coordinate public disclosure (typically within **90 days**, or earlier once a fix is released).

## Scope

This policy covers:

- The open-source OwnEverything codebase (`OwnEverythingAI/owneverything`), including built-in apps, the action runtime, the MCP server, authentication/RBAC, and the Desktop app.
- Managed OwnEverything Cloud infrastructure (`cloud.owneverything.ai` and `*.owneverything.cloud`).

The following are out of scope:

- Misconfigurations in third-party self-hosted environments outside OwnEverything's defaults.
- Denial-of-service (DoS/DDoS), volumetric resource exhaustion, or automated scanner noise.
- Social engineering, phishing, or physical attacks against personnel or infrastructure providers.

## Safe Harbor

We support good-faith security research. If you act in good faith, avoid accessing or modifying other users' data, avoid service disruption, and report findings privately under this policy, **YAGNI, Inc. d/b/a OwnEverything** will not pursue legal action against you for your research.
