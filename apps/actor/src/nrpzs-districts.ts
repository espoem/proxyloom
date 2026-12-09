/**
 * The name and the region (kraj) of each district (okres) the NRPZS search offers, by the district's code (CZ-LAU1, five-digit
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
export interface District {
	readonly region: string;
	readonly district: string;
}

/** Each district's name and region, by the district's code. */
export const DISTRICT_BY_CODE: ReadonlyMap<string, District> = new Map([
	['CZ0100', { region: 'Hlavní město Praha', district: 'Hlavní město Praha' }],
	['CZ0201', { region: 'Středočeský kraj', district: 'Benešov' }],
	['CZ0202', { region: 'Středočeský kraj', district: 'Beroun' }],
	['CZ0203', { region: 'Středočeský kraj', district: 'Kladno' }],
	['CZ0204', { region: 'Středočeský kraj', district: 'Kolín' }],
	['CZ0205', { region: 'Středočeský kraj', district: 'Kutná Hora' }],
	['CZ0206', { region: 'Středočeský kraj', district: 'Mělník' }],
	['CZ0207', { region: 'Středočeský kraj', district: 'Mladá Boleslav' }],
	['CZ0208', { region: 'Středočeský kraj', district: 'Nymburk' }],
	['CZ0209', { region: 'Středočeský kraj', district: 'Praha-východ' }],
	['CZ020A', { region: 'Středočeský kraj', district: 'Praha-západ' }],
	['CZ020B', { region: 'Středočeský kraj', district: 'Příbram' }],
	['CZ020C', { region: 'Středočeský kraj', district: 'Rakovník' }],
	['CZ0311', { region: 'Jihočeský kraj', district: 'České Budějovice' }],
	['CZ0312', { region: 'Jihočeský kraj', district: 'Český Krumlov' }],
	['CZ0313', { region: 'Jihočeský kraj', district: 'Jindřichův Hradec' }],
	['CZ0314', { region: 'Jihočeský kraj', district: 'Písek' }],
	['CZ0315', { region: 'Jihočeský kraj', district: 'Prachatice' }],
	['CZ0316', { region: 'Jihočeský kraj', district: 'Strakonice' }],
	['CZ0317', { region: 'Jihočeský kraj', district: 'Tábor' }],
	['CZ0321', { region: 'Plzeňský kraj', district: 'Domažlice' }],
	['CZ0322', { region: 'Plzeňský kraj', district: 'Klatovy' }],
	['CZ0323', { region: 'Plzeňský kraj', district: 'Plzeň-město' }],
	['CZ0324', { region: 'Plzeňský kraj', district: 'Plzeň-jih' }],
	['CZ0325', { region: 'Plzeňský kraj', district: 'Plzeň-sever' }],
	['CZ0326', { region: 'Plzeňský kraj', district: 'Rokycany' }],
	['CZ0327', { region: 'Plzeňský kraj', district: 'Tachov' }],
	['CZ0411', { region: 'Karlovarský kraj', district: 'Cheb' }],
	['CZ0412', { region: 'Karlovarský kraj', district: 'Karlovy Vary' }],
	['CZ0413', { region: 'Karlovarský kraj', district: 'Sokolov' }],
	['CZ0421', { region: 'Ústecký kraj', district: 'Děčín' }],
	['CZ0422', { region: 'Ústecký kraj', district: 'Chomutov' }],
	['CZ0423', { region: 'Ústecký kraj', district: 'Litoměřice' }],
	['CZ0424', { region: 'Ústecký kraj', district: 'Louny' }],
	['CZ0425', { region: 'Ústecký kraj', district: 'Most' }],
	['CZ0426', { region: 'Ústecký kraj', district: 'Teplice' }],
	['CZ0427', { region: 'Ústecký kraj', district: 'Ústí nad Labem' }],
	['CZ0511', { region: 'Liberecký kraj', district: 'Česká Lípa' }],
	['CZ0512', { region: 'Liberecký kraj', district: 'Jablonec nad Nisou' }],
	['CZ0513', { region: 'Liberecký kraj', district: 'Liberec' }],
	['CZ0514', { region: 'Liberecký kraj', district: 'Semily' }],
	['CZ0521', { region: 'Královéhradecký kraj', district: 'Hradec Králové' }],
	['CZ0522', { region: 'Královéhradecký kraj', district: 'Jičín' }],
	['CZ0523', { region: 'Královéhradecký kraj', district: 'Náchod' }],
	['CZ0524', { region: 'Královéhradecký kraj', district: 'Rychnov nad Kněžnou' }],
	['CZ0525', { region: 'Královéhradecký kraj', district: 'Trutnov' }],
	['CZ0531', { region: 'Pardubický kraj', district: 'Chrudim' }],
	['CZ0532', { region: 'Pardubický kraj', district: 'Pardubice' }],
	['CZ0533', { region: 'Pardubický kraj', district: 'Svitavy' }],
	['CZ0534', { region: 'Pardubický kraj', district: 'Ústí nad Orlicí' }],
	['CZ0631', { region: 'Kraj Vysočina', district: 'Havlíčkův Brod' }],
	['CZ0632', { region: 'Kraj Vysočina', district: 'Jihlava' }],
	['CZ0633', { region: 'Kraj Vysočina', district: 'Pelhřimov' }],
	['CZ0634', { region: 'Kraj Vysočina', district: 'Třebíč' }],
	['CZ0635', { region: 'Kraj Vysočina', district: 'Žďár nad Sázavou' }],
	['CZ0641', { region: 'Jihomoravský kraj', district: 'Blansko' }],
	['CZ0642', { region: 'Jihomoravský kraj', district: 'Brno-město' }],
	['CZ0643', { region: 'Jihomoravský kraj', district: 'Brno-venkov' }],
	['CZ0644', { region: 'Jihomoravský kraj', district: 'Břeclav' }],
	['CZ0645', { region: 'Jihomoravský kraj', district: 'Hodonín' }],
	['CZ0646', { region: 'Jihomoravský kraj', district: 'Vyškov' }],
	['CZ0647', { region: 'Jihomoravský kraj', district: 'Znojmo' }],
	['CZ0711', { region: 'Olomoucký kraj', district: 'Jeseník' }],
	['CZ0712', { region: 'Olomoucký kraj', district: 'Olomouc' }],
	['CZ0713', { region: 'Olomoucký kraj', district: 'Prostějov' }],
	['CZ0714', { region: 'Olomoucký kraj', district: 'Přerov' }],
	['CZ0715', { region: 'Olomoucký kraj', district: 'Šumperk' }],
	['CZ0721', { region: 'Zlínský kraj', district: 'Kroměříž' }],
	['CZ0722', { region: 'Zlínský kraj', district: 'Uherské Hradiště' }],
	['CZ0723', { region: 'Zlínský kraj', district: 'Vsetín' }],
	['CZ0724', { region: 'Zlínský kraj', district: 'Zlín' }],
	['CZ0801', { region: 'Moravskoslezský kraj', district: 'Bruntál' }],
	['CZ0802', { region: 'Moravskoslezský kraj', district: 'Frýdek-Místek' }],
	['CZ0803', { region: 'Moravskoslezský kraj', district: 'Karviná' }],
	['CZ0804', { region: 'Moravskoslezský kraj', district: 'Nový Jičín' }],
	['CZ0805', { region: 'Moravskoslezský kraj', district: 'Opava' }],
	['CZ0806', { region: 'Moravskoslezský kraj', district: 'Ostrava-město' }],
]);
