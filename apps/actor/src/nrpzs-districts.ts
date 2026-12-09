/**
 * The region (kraj) of each district (okres) the NRPZS search offers, by the district's code (CZ-LAU1, five-digit
 * NUTS 3 region code plus one digit). The NRPZS detail page prints neither, so a crawl of a per-district list carries the
 * district from the list's filter and takes the region from here.
 *
 * Source: the Czech Statistical Office code lists of districts (CZ-LAU1) and regions (CZ-NUTS, level 3), as the NRPZS
 * search form lists them (captured 2026-12-09 in `fixtures/live-2026-12-09/nrpzs-list.html`: the `data-krajcode` of
 * each okres option names its kraj). `nrpzs.spec.ts` checks every row against that capture and against the code
 * rule that a district code starts with its region's NUTS 3 code.
 *
 * Limit: both checks use the search form, which is the table's own origin, so a change in the ČSÚ list that the form
 * does not follow is not caught. The ČSÚ code list (`OKRES_LAU`, code list 109) was not committed as a second fixture:
 * its machine-readable export could not be fetched (the export URL answered 404; only the description is public
 * there). A reviewer compared the 77 rows with the ČSÚ list by hand and found no difference.
 */
export const REGION_BY_DISTRICT_CODE: ReadonlyMap<string, string> = new Map([
	['CZ0100', 'Hlavní město Praha'], // Hlavní město Praha
	['CZ0201', 'Středočeský kraj'], // Benešov
	['CZ0202', 'Středočeský kraj'], // Beroun
	['CZ0203', 'Středočeský kraj'], // Kladno
	['CZ0204', 'Středočeský kraj'], // Kolín
	['CZ0205', 'Středočeský kraj'], // Kutná Hora
	['CZ0206', 'Středočeský kraj'], // Mělník
	['CZ0207', 'Středočeský kraj'], // Mladá Boleslav
	['CZ0208', 'Středočeský kraj'], // Nymburk
	['CZ0209', 'Středočeský kraj'], // Praha-východ
	['CZ020A', 'Středočeský kraj'], // Praha-západ
	['CZ020B', 'Středočeský kraj'], // Příbram
	['CZ020C', 'Středočeský kraj'], // Rakovník
	['CZ0311', 'Jihočeský kraj'], // České Budějovice
	['CZ0312', 'Jihočeský kraj'], // Český Krumlov
	['CZ0313', 'Jihočeský kraj'], // Jindřichův Hradec
	['CZ0314', 'Jihočeský kraj'], // Písek
	['CZ0315', 'Jihočeský kraj'], // Prachatice
	['CZ0316', 'Jihočeský kraj'], // Strakonice
	['CZ0317', 'Jihočeský kraj'], // Tábor
	['CZ0321', 'Plzeňský kraj'], // Domažlice
	['CZ0322', 'Plzeňský kraj'], // Klatovy
	['CZ0323', 'Plzeňský kraj'], // Plzeň-město
	['CZ0324', 'Plzeňský kraj'], // Plzeň-jih
	['CZ0325', 'Plzeňský kraj'], // Plzeň-sever
	['CZ0326', 'Plzeňský kraj'], // Rokycany
	['CZ0327', 'Plzeňský kraj'], // Tachov
	['CZ0411', 'Karlovarský kraj'], // Cheb
	['CZ0412', 'Karlovarský kraj'], // Karlovy Vary
	['CZ0413', 'Karlovarský kraj'], // Sokolov
	['CZ0421', 'Ústecký kraj'], // Děčín
	['CZ0422', 'Ústecký kraj'], // Chomutov
	['CZ0423', 'Ústecký kraj'], // Litoměřice
	['CZ0424', 'Ústecký kraj'], // Louny
	['CZ0425', 'Ústecký kraj'], // Most
	['CZ0426', 'Ústecký kraj'], // Teplice
	['CZ0427', 'Ústecký kraj'], // Ústí nad Labem
	['CZ0511', 'Liberecký kraj'], // Česká Lípa
	['CZ0512', 'Liberecký kraj'], // Jablonec nad Nisou
	['CZ0513', 'Liberecký kraj'], // Liberec
	['CZ0514', 'Liberecký kraj'], // Semily
	['CZ0521', 'Královéhradecký kraj'], // Hradec Králové
	['CZ0522', 'Královéhradecký kraj'], // Jičín
	['CZ0523', 'Královéhradecký kraj'], // Náchod
	['CZ0524', 'Královéhradecký kraj'], // Rychnov nad Kněžnou
	['CZ0525', 'Královéhradecký kraj'], // Trutnov
	['CZ0531', 'Pardubický kraj'], // Chrudim
	['CZ0532', 'Pardubický kraj'], // Pardubice
	['CZ0533', 'Pardubický kraj'], // Svitavy
	['CZ0534', 'Pardubický kraj'], // Ústí nad Orlicí
	['CZ0631', 'Kraj Vysočina'], // Havlíčkův Brod
	['CZ0632', 'Kraj Vysočina'], // Jihlava
	['CZ0633', 'Kraj Vysočina'], // Pelhřimov
	['CZ0634', 'Kraj Vysočina'], // Třebíč
	['CZ0635', 'Kraj Vysočina'], // Žďár nad Sázavou
	['CZ0641', 'Jihomoravský kraj'], // Blansko
	['CZ0642', 'Jihomoravský kraj'], // Brno-město
	['CZ0643', 'Jihomoravský kraj'], // Brno-venkov
	['CZ0644', 'Jihomoravský kraj'], // Břeclav
	['CZ0645', 'Jihomoravský kraj'], // Hodonín
	['CZ0646', 'Jihomoravský kraj'], // Vyškov
	['CZ0647', 'Jihomoravský kraj'], // Znojmo
	['CZ0711', 'Olomoucký kraj'], // Jeseník
	['CZ0712', 'Olomoucký kraj'], // Olomouc
	['CZ0713', 'Olomoucký kraj'], // Prostějov
	['CZ0714', 'Olomoucký kraj'], // Přerov
	['CZ0715', 'Olomoucký kraj'], // Šumperk
	['CZ0721', 'Zlínský kraj'], // Kroměříž
	['CZ0722', 'Zlínský kraj'], // Uherské Hradiště
	['CZ0723', 'Zlínský kraj'], // Vsetín
	['CZ0724', 'Zlínský kraj'], // Zlín
	['CZ0801', 'Moravskoslezský kraj'], // Bruntál
	['CZ0802', 'Moravskoslezský kraj'], // Frýdek-Místek
	['CZ0803', 'Moravskoslezský kraj'], // Karviná
	['CZ0804', 'Moravskoslezský kraj'], // Nový Jičín
	['CZ0805', 'Moravskoslezský kraj'], // Opava
	['CZ0806', 'Moravskoslezský kraj'], // Ostrava-město
]);
