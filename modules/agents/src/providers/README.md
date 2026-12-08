# Managed agent providers

Import the factories from `@owneverything/mod-agents/providers`. Install
`anthropicManagedAgentProviderPlugin()` and/or
`openAIManagedAgentProviderPlugin()` through ordinary server composition. Each
provides a separate typed port; duplicate adapters for the same port fail
composition. Credentials and the selected model are passed to each call by the
worker. Adapters never read environment variables or retain configuration.

`validate({apiKey, model})` calls only the vendor's authenticated model retrieval
endpoint. This checks credentials and model visibility without running paid
inference. It does **not** prove inference permission, credit balance, support for
the text API, or future availability. A restricted key without model-read access
cannot pass validation even if it has inference permission. Anthropic requires a
workspace-scoped API key for this adapter; organization-wide keys that require a
workspace header are unsupported. There is no inference probe or fallback.

Requests have a 15-second deadline for model validation. Redirects are refused.
Interrupted calls are not retried by an adapter. HTTP or network errors produce
a fixed error without provider messages, headers, input, or credentials.

Reference API documentation:

- [Anthropic model retrieval](https://platform.claude.com/docs/en/api/models/retrieve)
- [Anthropic API versions](https://platform.claude.com/docs/en/api/versioning)
- [OpenAI model retrieval](https://developers.openai.com/api/reference/resources/models/methods/retrieve)

Tests inject `fetch` into factories and plugins and never call paid services.
Run `pnpm --filter @owneverything/mod-agents test`.
