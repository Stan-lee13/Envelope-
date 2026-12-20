# Three potential customer profiles

All findings below come from public, first-party sources. Where evidence is missing, it is stated. These are hypotheses, not validated segments.

## Profile A — AI automation agencies and multi-agent service operators (leading candidate)

**Who buys:** Agency owner or operations lead at a small-to-mid-size agency (roughly 5–50 people) running agents for multiple retained clients.

**Problem:** Agents do real work across client accounts. The agency needs client budgets kept separate, per-agent and per-project spend tracked, and proof that an agent stayed inside its scope. Current workarounds are separate API keys or projects per client with hard limits, client-owned accounts and infrastructure, and action logs.

**Urgency:** Lost staff capacity and throughput. Published operators report 11–19 hours per week recovered by agents. The pain is concrete and recurring.

**Integration burden:** Material but manageable. Implementations touch CRMs, project tools, email, calendars, document stores, and APIs. Operators need scoped access, clean records, approval paths, logging, and testing.

**Sales cycle:** Not verifiable from public evidence. Buying motions observed: free discovery call, fixed quote, two-week audit, one-week pilot. Delivery timelines of 1–6 weeks should not be read as sales cycles.

**Ability to pay:** Published price tiers exist: roughly $500–$4,000 for a pilot or small agent; $4,000–$25,000 for scoped multi-agent work; $5,000–$12,000 per month for a managed fleet. A published small-consultancy case reports £3,800 setup plus £85 per month running cost.

**Evidence strength:** Strongest of the three profiles. Buyer, urgency, price tiers, and integration patterns are all visible in public offers.

**Weakness:** Sales cycle and realized (not list) pricing are unverified. Case-study outcomes are self-reported.

## Profile B — Developers building multi-tenant agent platforms

**Who buys:** Engineering founder, CTO, or platform lead at a SaaS company where each customer's agents must have separate budgets.

**Problem:** Model charges accrue with use and customers have very different cost profiles. A launch or new pricing model can expose margin and billing gaps. The need is not just showing token usage but attributing spend to a customer and enforcing a limit before variable AI costs erode margin.

**Urgency:** Strongest around a production launch or enterprise monetization need. One published case: an internal ledger build was estimated at four months; the launch was just over two months away.

**Integration burden:** Can be light for request attribution (one application key, pass customer identifiers with requests). Robust billing is a larger project: attribution, usage records, pricing/credits, overages, invoices, historical data, customer-facing transparency.

**Sales cycle:** Not enough public evidence. One concrete example: vendor evaluation, go-live in two months, avoided a four-month internal build. This is implementation timing, not proof of sales-cycle length.

**Ability to pay:** Evidence of organizational spend exists for production and enterprise use cases (published case studies of adopted billing infrastructure, paid gateway plans at $49/month and up). No disclosed contract values. Willingness to pay for a standalone per-tenant budget tool is unverified for early-stage teams with low usage.

**Evidence strength:** Moderate. Trigger and integration pattern are visible; standalone willingness to pay is not.

## Profile C — Enterprises managing autonomous agents across departments

**Who buys:** IT/platform or AI leader, with finance, security, and business owners joining evaluation. Budget holders: IT management for 56% of agent initiatives in one survey of 350 North American AI stakeholders.

**Problem:** AI and agent use spreads faster than visibility and controls. 77% of finance leaders at companies over $1B revenue reported unexpected or unbudgeted agent costs. Only 8% were very confident they could see all agent use, including unapproved tools. Only 30% have established agent spending limits; 17% can automatically slow or stop agents at limits; 13% can track costs to teams or agents in real time.

**Urgency:** Spend and agent activity increasing without reliable attribution, forecasting, or intervention. 42% expect to allocate at least $1M to agent initiatives over the next 12 months.

**Integration burden:** High. Integrations with model and API providers, cloud billing, identity and access systems, agent registries and orchestration, and finance/FinOps reporting. Security and compliance are the most significant implementation challenge. 65% of organizations partner with vendors or service providers; data management and integration is the most commonly sought expertise.

**Sales cycle:** Long. 72% of AI purchases over $10,000 take at least 11 weeks. Security review, vendor evaluation, rescoping, and contract review are common delays. (This is an AI-software benchmark, not agent-control-specific.)

**Ability to pay:** Meaningful budgets for agent programs exist. No evidence that buyers will spend a particular amount on a separate spend-control tool. Pitch should tie price to avoided overages, labor saved in reconciliation, and audit evidence.

**Evidence strength:** Strong on urgency and budget size. Weak on willingness to pay for a standalone tool and on sales-cycle length for this specific product.

## Comparison summary

| Dimension | Profile A (agencies) | Profile B (dev platforms) | Profile C (enterprise) |
|---|---|---|---|
| Buyer clarity | High | Medium | Medium |
| Urgency | High, recurring | Medium-high around launches | High, but diffuse |
| Integration burden | Medium | Low to high | High |
| Sales cycle | Unknown, likely weeks | Unknown, likely weeks to months | Long (11+ weeks) |
| Ability to pay | Visible tiers | Unverified for standalone tool | Large budgets, unverified allocation |
| Founder reachability | High | Medium | Low |
| Fit with Envelope's strengths | High (delegation, budgets, evidence) | Medium (budgets, attribution) | Medium (governance, audit) |

## Leading candidate

Profile A — AI automation agencies and multi-agent service operators. See [customer-job-hypothesis.md](customer-job-hypothesis.md).