# proxyloom Actor

Crawls the NRPZS provider list and detail pages and, when the input gives an `emaStartUrl`, the EMA EPAR pages,
through the proxyloom rotator. Each Source is its own host with its own rate limit. See `docs/runbooks/actor.md`,
`docs/adr/0004-rotator-placement.md` and `docs/adr/0006-ema-second-source.md` in the repository.
