---
description: Guided send: checks fees, then prepares a proposal for review
argument-hint: "<address> <amount-sats>"
---
I want to send bitcoin. Details: $ARGUMENTS (destination address and amount; figure out which is which). Check current fee rates with btc_fees, state the network, destination, amount and estimated fee, then call wallet_send to prepare the proposal. It sends nothing: give me the proposal ID and remind me to review and pay it with `bitcode finance execute <id>`.
