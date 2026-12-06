---
description: Prepare a Cashu melt proposal to pay an invoice
---
Decode the Lightning invoice, inspect the balance and mint, and state the network, amount, destination, payment hash and fee limit you will ask for. Then call cashu_melt to prepare the proposal. It pays nothing: give me the proposal ID and remind me to review and pay it with `bitcode finance execute <id>`. Do not retry an uncertain payment.

$ARGUMENTS
