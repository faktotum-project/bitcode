---
description: Prepare a Lightning invoice payment for review
---
Decode the invoice first with ln_decode_invoice, check the balance, and state the network, amount, destination, payment hash and the fee limit you will ask for. Then call ln_invoice_pay to prepare the proposal. It pays nothing: give me the proposal ID and remind me to review and pay it with `bitcode finance execute <id>`. Do not prepare a second proposal for an invoice whose payment outcome is uncertain.

$ARGUMENTS
