# Live captures of 2026-12-09

Pages the Actor's extractors are tested against, captured on 2026-12-09 from the live Sources, then sanitized. Each file keeps the markup the extractors read and drops the rest: scripts and tracking, stylesheets, navigation, the contact persons and data-box id of a provider, and the document, news and assessment sections of an EPAR. The one script kept is the map marker line of an NRPZS page, because the record's coordinates are in it. A provider's phone number and e-mail are replaced by placeholders (`+420555000111`, `ordinace@example.test`); the files are condensed rebuilds, not byte copies: each has its own short `<head>`, the content wrapped in a `#body-inner` block, and trimmed sections. The unit tests prove the selectors on this reduction; only a live run proves them on the full markup.

Sources and licences: NRPZS pages are the register of ÚZIS ČR under CC BY 4.0. EPAR pages are reproduced under the EMA legal notice (reproduction is allowed provided the source is acknowledged).

## How they were captured

Through the rotator (tinyproxy pool, per-host rates `nrpzs.uzis.cz=1/s` and `www.ema.europa.eu=10/m:burst=1`) with the Actor's user agent `proxyloom-actor/0.0 (+https://github.com/espoem/proxyloom)`, one request at a time.

| Host                | Request                                                                                                                                   | Status                               |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| nrpzs.uzis.cz       | `/robots.txt`                                                                                                                             | 200                                  |
| nrpzs.uzis.cz       | `/index.php?pg=vyhledavani-poskytovatele--pro-verejnost&q=ordinace&Submit=Hledat`                                                         | 200 (`nrpzs-list.html`)              |
| nrpzs.uzis.cz       | `/detail-33492-mudr-milan-stejfa-ordinace-orl.html`, `/detail-130941-ordinace-d-s-r-o.html`, `/detail-160713-dentiro-ordinace-s-r-o.html` | 200 (`nrpzs-detail-*.html`)          |
| `www.ema.europa.eu` | `/robots.txt`                                                                                                                             | 200                                  |
| `www.ema.europa.eu` | `/en/medicines/human/EPAR/ozempic`, `/keytruda`, `/humira`                                                                                | 200 (`ema-epar-*.html`)              |
| `www.ema.europa.eu` | `/en/medicines/human/EPAR` (the list the old fixture assumed)                                                                             | 404                                  |
| `www.ema.europa.eu` | `/en/search?f[0]=content:ema_medicines_and_related&...` (the EMA medicines search)                                                        | 403, body "Disallowed by robots.txt" |
| `www.ema.europa.eu` | `/en/medicines/field_ema_web_categories%3Aname_field/Human/ema_group_types/ema_medicine`                                                  | 404                                  |

A second capture the same day (round 2: the per-district list `nrpzs-list-okres-brno-mesto.html`, `okres=CZ0642`) was 1 more NRPZS request, 200. A third capture (fix round 1) was 1 more NRPZS request, 200, through the rotator with `ROTATOR_BACKOFF_MAX_ATTEMPTS=0` and `nrpzs.uzis.cz=1/s`: `/detail-68951-1-zidenicka-s-r-o.html` (`nrpzs-detail-68951-1-zidenicka-s-r-o.html`), a Brno-město provider whose website link is scheme-relative.

The request count, stated plainly: 7 requests to NRPZS and 7 to EMA, 14 in all, against a plan of 1 list and 3 details per Source (8). The overrun is in the EMA guesses: EMA has no list page a crawler can read, and learning that took 3 guesses (`/en/medicines/human/EPAR` 404, the search 403, a category path 404), where one would have done. The search answered 403 "Disallowed by robots.txt": the rotator, not the crawler, was the gate. No request was answered 429.

Requests to a third host, for the district table's second source (fix round 1, 2026-12-09), all without a result worth keeping, with the Actor's user agent: `apl.czso.cz` `/iSMS/cisexp.jsp?kodcis=108&...` GET 302 and HEAD 302 (redirect to `apl2.czso.cz`); `apl2.czso.cz` `/iSMS/cisexp.jsp?kodcis=108&...` 404, `/iSMS/cisexp.jsp?kodcis=109&...` 404, `/iSMS/en/cisdata.jsp?kodcis=109` 200 (the page of the code list, no data), `/iSMS/soubor?id=873` 200 (a Word description of the list, no data). That is 6 requests, not the 4 that the fix-round-1 report counted. They were outside the G-29 request budget, which names NRPZS and EMA only; no CZSO file was committed.

The `robots.txt` bodies of both hosts (line endings normalised to LF) are kept as `nrpzs-robots.txt` and `ema-robots.txt`. Neither sets a `Crawl-delay`, which Crawlee's `respectRobotsTxtFile` would not honour anyway; the crawler's own interval (`hostRates`) is what paces the hosts.

## What the captures show

- NRPZS website link: the register writes it three ways. `http://www.orl-praha4.cz` (a full URL), `//www.mudrjanuszova.cz` (scheme-relative, the page `nrpzs-detail-68951-...`) and no link at all. A full URL is kept as written; a scheme-relative one takes the scheme of the page, as a browser resolves it (`https://www.mudrjanuszova.cz`). `websiteOf` also gives a bare host name `http://` (seen in no capture, so it is a precaution); any other shape is kept as written and the validator rejects the record. The page of the rejected record in the live run was not recorded, so the link above is the one shape the capture shows that the contract refuses; it is not proven that it is the one the two rejected Brno-město pages carried.
- NRPZS list: a result is a `div.row.result`; its provider is linked by `a.button` ("Zobrazit detail"), the pager's next link is `ul.pagination li.arrow a`.
- NRPZS detail: values sit in `label` + `p` pairs ("IČO:", "Adresa poskytování:", "ID záznamu:"); the care table has "Forma péče" in `th` and "Obor péče" in `td`; the e-mail is written by a script (`Mailto("name", "domain")`). The page prints no `Kraj:` and no `Okres:`: the district comes from the list's selected `okres` option (`nrpzs-list-okres-brno-mesto.html`; `data-krajcode` of each option names its region).
- EMA EPAR: values sit in `dt` + `dd` pairs ("EMA product number", "Marketing authorisation holder"); the status is `data-medicine-status` in the banner; dates are `dd/mm/yyyy`.
- EMA list: none. `/en/medicines/human/EPAR` is a 404 and the medicines search is refused to crawlers, so the Actor takes the EPAR pages it should read as input (`emaEparUrls`).
