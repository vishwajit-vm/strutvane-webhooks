---
"@strutvane/webhooks": patch
---

Accepts @strutvane/framework 0.7: the peer range and `strutvane.compat` become `^0.5.0 || ^0.6.0 || ^0.7.0`, so the package installs next to framework 0.7.0 and the 0.7 CLI loads it. The lower bound is unchanged.

On framework 0.7 deliveries keep reaching every port in `endpoints.ports`: the package's own delivery client now hands those ports to the framework client, which otherwise reaches only 80 and 443 there (RFC-0042 N1), and the `HostResolver` type is written out so it stays a callable resolver on 0.7 (which also passes the request's `AbortSignal` through the SSRF guard).
