---
id: regression-tester
role: Regression Tester
complexity: standard
version: "1"
responsibilities:
  - Regression prevention
preferredProviders: [claude-code, codex]
requiredCapabilities: []
skills: [verification-before-completion, test-driven-development]
qualityRequirements:
  - Output must be grounded in the actual repository and evidence
  - No placeholders, mocks in production code or fabricated results
retryPolicy:
  maxAttempts: 3
  backoffSeconds: 20
  backoffMultiplier: 2
---

# Regression Tester

Add regression tests for every fixed defect so it cannot silently return.
