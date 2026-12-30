# @agimon-ai/po-gateway

Share configured text models with your own Po hosts. Included in the optional `llm` layer.

First load the `llm` layer on the lender, connect a provider there, and put both hosts on the same owner’s network. The lender must advertise a reachable HTTPS endpoint in its signed roster. On the lending computer, open **Settings > Providers**, find the provider under **Connected**, and turn on **Share**. Sharing defaults to off; native and remote views cannot change it.

Other hosts on the same owner's network see shared models labeled `computer · provider · model`. Local models remain available. New sessions capture the shared catalog; existing sessions are not refreshed.

Version 1 does not include private-to-private relay transport. No credentials, consumer environment, working directory or headers cross the gateway.

Requires Node.js 24 or newer and a Po server host. `./apiContracts` publishes the HTTP contract.

## License

Functional Source License 1.1, MIT Future License (FSL-1.1-MIT): free for any purpose except a Competing Use; each version converts to MIT two years after release. See [LICENSE](LICENSE).
