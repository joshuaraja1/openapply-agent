# Private Greenhouse POST boundary

This draft adds a private API adapter for the trusted one-send service. It has
no Lambda handler, route, permission, or deployment. The live launcher still
rejects real submission. Tests feed a synthetic Greenhouse response and never
contact an employer.

The adapter accepts a POST only from the reviewed ECS task's IAM session through
the exact private VPC endpoint. It resolves that task from AWS request context
and a strongly consistent task row, then requires the authorized binding to
name the same task instance. The durable one-send transaction fences that task
ARN along with the exact approved form, current provider materials, lease,
consent, paid access, permit, and reserved receipt. Provider materials need
more than 30 seconds of validity at claim time. A redelivery after a successful
claim returns reconciliation without another upstream POST.

Activation still requires a consented first-party Greenhouse response fixture
and reviewed exact-job parser, a private deployment with task and owner IAM
separation, a real employer application with explicit job-seeker consent, and
receipt reconciliation after crash and timeout. A synthetic 204 response from
this adapter is not evidence that a real employer received an application.
