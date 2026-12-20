# Documented list of assumptions

These assumptions underlie the leading hypothesis. None has been tested with real customers. Each must be checked in interviews.

## Market assumptions

1. AI automation agencies are a reachable and distinct buyer segment, separate from individual developers and large enterprises.
2. Agencies run agents across multiple client accounts today, not just internally.
3. Client budget separation is a real and recurring pain, not a solved problem.
4. Agencies have enough margin to pay for a control tool, either per project or as a monthly subscription.
5. The agency owner or operations lead is the decision maker, not a developer alone.

## Product assumptions

6. Agencies will adopt a provider-neutral authority layer even though their money moves through PayPal, Stripe, or other rails they already use.
7. A pre-execution budget check and a signed delegation chain are valuable enough to an agency that they will change how they run agents.
8. Agencies can integrate Envelope without a dedicated engineering team, using the SDK and MCP server.
9. The existing signed authority and aggregate budget enforcement can be presented as a simple product, not just as infrastructure.
10. A concierge pilot with one agency can be delivered by the founder alone.

## Technical assumptions

11. The existing PayPal rail and mock rail are sufficient to demonstrate value to an agency before a second real rail is added.
12. The browser-demo mode is useful for a sales conversation, not just for development.
13. Real PostgreSQL concurrency guarantees hold on the customer's infrastructure, not just in the test harness.
14. Key management in the browser (local storage) is acceptable for a pilot, with a documented upgrade path to passkeys or KMS.

## Commercial assumptions

15. There is no need to hold customer funds, issue cards, or obtain a licence for the first product.
16. Pricing can start as a flat monthly fee or a per-project fee, not a transaction percentage.
17. The first revenue can come from a single agency pilot, not from a large customer base.

## What would change if an assumption fails

If assumption 3 fails (client budget separation is already solved), the lead segment changes. If assumption 8 fails (integration too hard), the product must be simplified or delivered as a service. If assumption 15 fails (a licence is needed), the product scope must shrink to pure authorization and evidence with no balance holding. See [rejection-conditions.md](rejection-conditions.md).