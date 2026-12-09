# Live captures of 2026-12-09

Pages the Actor's extractors are tested against, captured on 2026-12-09 from the live Sources, then sanitized. Each file keeps the markup the extractors read and drops the rest: scripts and tracking, stylesheets, navigation, the contact persons and data-box id of a provider, and the document, news and assessment sections of an EPAR. The one script kept is the map marker line of an NRPZS page, because the record's coordinates are in it. A provider's phone number and e-mail are replaced by placeholders (`+420555000111`, `ordinace@example.test`); the pages are otherwise as served.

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

A second capture the same day (the per-district list `nrpzs-list-okres-brno-mesto.html`, `okres=CZ0642`) was 1 more NRPZS request, 200. That is 6 requests to NRPZS and 7 to EMA, 13 in all. The plan was one list page per Source: EMA has no list page a crawler can read, so three guesses were needed to learn that, 2 above the plan.

## What the captures show

- NRPZS list: a result is a `div.row.result`; its provider is linked by `a.button` ("Zobrazit detail"), the pager's next link is `ul.pagination li.arrow a`.
- NRPZS detail: values sit in `label` + `p` pairs ("IČO:", "Adresa poskytování:", "ID záznamu:"); the care table has "Forma péče" in `th` and "Obor péče" in `td`; the e-mail is written by a script (`Mailto("name", "domain")`). The page prints no `Kraj:` and no `Okres:`: the district comes from the list's selected `okres` option (`nrpzs-list-okres-brno-mesto.html`; `data-krajcode` of each option names its region).
- EMA EPAR: values sit in `dt` + `dd` pairs ("EMA product number", "Marketing authorisation holder"); the status is `data-medicine-status` in the banner; dates are `dd/mm/yyyy`.
- EMA list: none. `/en/medicines/human/EPAR` is a 404 and the medicines search is refused to crawlers, so the Actor takes the EPAR pages it should read as input (`emaEparUrls`).
