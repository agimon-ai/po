---
name: help-how-to-federation
description: 'Maintain @agimon-ai/po-federation: the federation grant, replay, feed and home-access stores shared by the Po remote gateway and Cloud.'
---

# Maintain Federation

Read the package [README](../../../README.md) first.

## What lives here

- `services/federationAccess`: the durable stores (grants, replay nonces, the issuer feed, home access), the hub boundary that verifies a federated request, and the admission and partial-result helpers.

## Rules

- Cloud loads this package. Keep it portable: take storage from the host's `po/sqlite` service and never import a Node-only module or `@agimon-ai/po-remote`.
- The boundary reads the hub's trust through `HubFederationTrust`. The remote gateway's hub device trust implements it, and the integration test of both lives in po-remote.
- The federation wire schemas belong to `@agimon-ai/po-core`. Change them there, not here.
