# Calls a builtin that OPA leaves to the host: the SDK must refuse it.
package hexgate.policy

decision := {"allow": time.now_ns() > 0, "requires_approval": false, "violations": []}
