# Optional life-schedule details: candidate only

The existing generator is a partner workspace script outside this repository. This candidate is based only on its previously saved `current-soul-v1` migration patch; it has not been applied to or checked against the live script. Do not treat it as installed or active.

For a later reviewed deployment, verify the actual script against the saved baseline and this patch, then place a byte-for-byte copy of `../scheduleOutput.mjs` at `scripts/companion-schedule-output.mjs` before applying `life-schedule.patch`. The pre-existing full-day validation, SOUL verification and atomic publication remain authoritative. The added step only retains optional `outfit` and `location` for the corresponding already validated slots; absent values remain absent, and malformed values reject the proposal.

A future generator prompt may request optional outfit and location only when supported by the active SOUL and approved fictional scene; leave either field out when unknown. They are imagined plan details, not observed or completed facts. Do not infer them from private history or default them from templates. Do not rewrite existing plans.

The fixture tests validate the output adapter and its reader, not the external script, production prompt, live generator or Pi request. A later deployment needs source/hash revalidation, an isolated script test and an approved application plan.
