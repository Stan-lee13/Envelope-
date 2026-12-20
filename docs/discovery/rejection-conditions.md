# Conditions to change or reject this direction

This direction should be changed or rejected if any of the following become true.

## Change the leading segment (from agencies to another)

- Agencies say they already solve client budget separation with separate API keys, projects, or accounts, and will not pay for a tool.
- Agencies say the integration burden is too high for their team size.
- Agencies say the value is in model routing or cost dashboards, not in authority and evidence.
- Developers or enterprises show stronger willingness to pay in interviews than agencies do.

## Narrow the product

- If agencies only want budget caps and not delegation or evidence, drop delegation and evidence from the first version and ship caps only.
- If agencies only want reporting and not enforcement, ship reporting first and enforcement later.
- If agencies need a specific payment rail to adopt, add that rail before expanding features.

## Reject the provider-independent control plane thesis

- If customers only value Envelope as a PayPal-specific tool, the provider-independence work is over-investment. Focus on PayPal depth and distribution instead.
- If no customer will pay for authority and evidence as a standalone layer, the product must become a service or a feature inside another product, not a platform.

## Reject the no-custody stance

- Only if a regulated partner is contracted and the licence path is clear. Until then, custody, safeguarding, and card issuing remain out of scope. A customer asking for custody is not a reason to abandon this rule; it is a reason to find a partner or decline the customer.

## Reject the current technical base

- If real customer conversations show that the signed-authority model is too complex for the buyer to understand or trust, the product must be simplified. Complexity that the buyer cannot see is not a feature.
- If the first pilot shows that aggregate budget enforcement fails under real usage, fix it before any second pilot.

## When to stop and reassess

- After 15 interviews with no pilot request.
- After one pilot that does not produce a paying second project.
- After six months with no revenue.

In any of these cases, revisit [customer-job-hypothesis.md](customer-job-hypothesis.md) and [assumptions.md](assumptions.md) before writing more code.