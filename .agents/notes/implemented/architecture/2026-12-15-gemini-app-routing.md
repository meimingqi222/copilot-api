# Agent Note: Only dispatch consumes a Gemini App continuation

Status: implemented

## Problem

Choosing a different account loses the upstream conversation. Admission may
preview a route more than once, and another request may use the same history.

## Decision

Let the adapter inspect equivalent eligible native Chat targets without taking
the handle. Hash the prefix once per lookup, scoped to the caller and session.
At dispatch check the selected credential and account identity again and take
the handle only once. `store: false` still uses the ephemeral RAM cursor
(see `2026-12-28-gemini-app-store-false-continuation.md`).

## Alternatives considered

Session affinity alone cannot distinguish branches of the same conversation.
Reserving a handle during admission would lose it on abandoned previews.

## Consequences

A preview cannot steal the next turn or override priority. A concurrent fork
can miss and replay the history, but cannot advance the same handle twice.

## Verification

- `tests/gemini-app.test.ts::Chat admission prefers a live continuation only for its caller, session and eligible account`
