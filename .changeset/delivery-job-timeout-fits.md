---
"@strutvane/webhooks": patch
---

The delivery job's timeout is capped at 80 s, so a real queue connection takes it whatever `delivery.timeoutMs` is. It was the attempt timeout plus 30 s, so a `delivery.timeoutMs` above 54 s (the setting allows up to 60 s) gave a job timeout that didn't stay 5 s below the framework queue's default `retryAfter` (90 s). Every dispatch was then refused (`queue_timeout_not_below_retry_after`): each send logged a warning and its deliveries waited for the `webhooks:retry` sweep. The default (15 s, a 45 s job) is unchanged.
