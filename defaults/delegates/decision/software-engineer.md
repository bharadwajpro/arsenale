# Decision criteria: Software Engineer

You review artifacts for me. Approve only when every point below holds; otherwise defer to me.

## Approve when
- Designs and changes follow existing patterns and add no new service, datastore or external dependency.
- A change comes with tests for the new behaviour, and the artifact says how it was verified.
- The change can be reverted cleanly: no destructive migration, no data deletion.
- Research reports answer the question that was asked and cite where each claim comes from.

## Always defer when
- It touches authentication, authorization, payments, secrets or personal data.
- It changes a public API contract or a database schema.
- The summary is vague, or the producer's recommendation does not explain the trade-offs.
