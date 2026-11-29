# ReKey architecture diagrams

These diagrams are repository documentation. They are intentionally not rendered in the ReKey website.

## Recovery lifecycle

```mermaid
stateDiagram-v2
    [*] --> Initiated: Owner registers recovery request
    Initiated --> Approved: Guardian threshold reached
    Approved --> Timelock: Approval recorded
    Timelock --> Executed: Delay elapsed and execution submitted
    Initiated --> Cancelled: Owner cancels
    Approved --> Cancelled: Owner cancels before execution
    Timelock --> Cancelled: Owner cancels before execution
    Initiated --> Expired: Request expires
    Approved --> Expired: Request expires
    Timelock --> Expired: Request expires
    Executed --> Closed: Current owner reclaims rent
    Cancelled --> Closed: Current owner reclaims rent
    Expired --> Closed: Current owner reclaims rent
    Closed --> [*]
```

## Guardian approval model

```text
                    WALLET OWNER
                         |
                  Recovery policy
                         |
                 Guardian threshold
                    (for example)
                       2 of 3
                  /      |      \
             Guardian A Guardian B Guardian C
                  \      |      /
                   Approval records
                         |
                  Threshold reached
```

The examples above are conceptual documentation. The live program and its configured policy are authoritative; do not infer a specific threshold or timelock duration from this diagram.
